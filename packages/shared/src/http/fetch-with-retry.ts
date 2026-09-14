/**
 * The one HTTP client for every external API call.
 *
 * Three defects in the previous code this exists to fix:
 *
 *   1. NO TIMEOUTS ANYWHERE. A repo-wide grep found zero `AbortSignal` and zero
 *      fetch timeouts across 13,405 lines, so a hung upstream socket stalled
 *      the worker indefinitely -- holding a lease, blocking the queue, and
 *      raising nothing.
 *
 *   2. NO RETRY, BACKOFF OR 429 HANDLING, against three rate-limited APIs.
 *      Both clients threw on any non-2xx, so a single transient 502 aborted a
 *      multi-hour backfill.
 *
 *   3. NO DISTINCTION BETWEEN TRANSIENT AND PERMANENT. Retrying a 404 forever
 *      is as wrong as giving up on a 503 immediately.
 */

import { createLogger } from '../utils/logger';
import { consumeToken, penalizeBucket } from '../queue/rate-limit';

const logger = createLogger('fetch-with-retry');

export interface FetchRetryOptions {
  /** Per-attempt timeout. Default 30s. Applies to EVERY attempt, not the total. */
  timeoutMs?: number;
  /** Attempts including the first. Default 4. */
  maxAttempts?: number;
  /** Backoff base. Default 500ms. */
  baseBackoffMs?: number;
  /** Backoff ceiling. Default 60s. */
  maxBackoffMs?: number;
  /**
   * Hard ceiling on TOTAL wall-clock across all attempts. Default 240s.
   *
   * This exists to stay inside the work-item lease (default 300s). A request
   * that honours three Retry-After headers of 120s each would otherwise run
   * 6 minutes, outlive its lease, and let the reaper hand the item to another
   * worker while this one is still going -- double-processing the same work.
   * Callers holding a longer lease should raise both together, or heartbeat
   * with extendLease().
   */
  maxTotalMs?: number;
  /**
   * Take a token from this bucket before each attempt. This is what makes rate
   * limiting apply to RETRIES too -- a retry storm that bypasses the budget is
   * how you turn one 429 into a ban.
   */
  bucketKey?: string;
  /** Extra status codes to treat as retryable. */
  retryOn?: number[];
  /** Standard fetch init. */
  init?: RequestInit;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Transient by default. Everything else (400, 401, 403, 404, 422...) is a bug
 * or a genuinely absent resource -- retrying wastes the rate-limit budget and
 * delays the real error.
 *
 * 408 request timeout, 425 too early, 429 too many requests,
 * 500/502/503/504 upstream trouble.
 */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly url: string,
    public readonly body: string,
    public readonly attempts: number
  ) {
    super(`HTTP ${status} for ${redactUrl(url)} after ${attempts} attempt(s): ${body.slice(0, 300)}`);
    this.name = 'HttpError';
  }
  /** True when the failure is worth retrying at a higher level (a later tick). */
  get transient(): boolean {
    return RETRYABLE_STATUS.has(this.status);
  }
}

/**
 * GET with timeout, retry, backoff and rate limiting.
 *
 * Throws HttpError on a non-2xx that survives retries, or the underlying
 * network error. Callers should let that propagate to `fail()` on the work
 * item rather than swallowing it -- a swallowed error here is how the old
 * pipeline reported success while dropping data.
 */
export async function fetchWithRetry(
  url: string,
  options: FetchRetryOptions = {}
): Promise<Response> {
  const {
    timeoutMs = 30_000,
    maxAttempts = 4,
    baseBackoffMs = 500,
    maxBackoffMs = 60_000,
    maxTotalMs = 240_000,
    bucketKey,
    retryOn = [],
    init,
    sleep = defaultSleep,
    fetchImpl = fetch,
  } = options;

  const retryable = new Set([...RETRYABLE_STATUS, ...retryOn]);
  const startedAt = Date.now();
  const remainingMs = () => maxTotalMs - (Date.now() - startedAt);
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Budget is consumed per ATTEMPT, so retries cannot outrun the rate limit.
    if (bucketKey) {
      await consumeToken(bucketKey);
    }

    try {
      // Bound this attempt, but never DISCARD a caller-supplied signal --
      // silently dropping it means a caller's cancellation does nothing.
      // Also clamp to whatever remains of the total budget.
      const attemptTimeout = Math.max(1, Math.min(timeoutMs, remainingMs()));
      const timeoutSignal = AbortSignal.timeout(attemptTimeout);
      const signal = init?.signal
        ? AbortSignal.any([init.signal, timeoutSignal])
        : timeoutSignal;

      const response = await fetchImpl(url, { ...init, signal });

      if (response.ok) {
        if (attempt > 1) {
          logger.info({ url: redactUrl(url), attempt }, 'Request succeeded after retry');
        }
        return response;
      }

      const body = await safeText(response);

      if (!retryable.has(response.status) || attempt === maxAttempts) {
        throw new HttpError(response.status, url, body, attempt);
      }

      const retryAfter = retryAfterMs(response);
      const waitMs = retryAfter ?? backoffMs(attempt, baseBackoffMs, maxBackoffMs);

      // A 429 must slow EVERY worker, not just this one. Without this the other
      // workers keep drawing tokens and hammering the API through the exact
      // window in which it asked us to stop.
      if (response.status === 429 && bucketKey) {
        await penalizeBucket(bucketKey, retryAfter ?? waitMs);
      }

      // Do not start a wait we cannot finish inside the total budget -- that
      // is what pushes a request past its work-item lease.
      if (waitMs >= remainingMs()) {
        throw new HttpError(response.status, url, body, attempt);
      }

      logger.warn(
        { url: redactUrl(url), status: response.status, attempt, maxAttempts, waitMs },
        'Retryable HTTP error, backing off'
      );
      await sleep(waitMs);
      continue;
    } catch (error) {
      // A non-2xx we already decided not to retry.
      if (error instanceof HttpError) throw error;

      lastError = error as Error;

      // AbortSignal.timeout raises TimeoutError; network failures raise
      // TypeError. Both are transient.
      if (attempt === maxAttempts) break;

      const waitMs = backoffMs(attempt, baseBackoffMs, maxBackoffMs);
      if (waitMs >= remainingMs()) break;
      logger.warn(
        { url: redactUrl(url), attempt, maxAttempts, waitMs, error: lastError.message },
        'Network error, backing off'
      );
      await sleep(waitMs);
    }
  }

  throw lastError ?? new Error(`Request to ${redactUrl(url)} failed after ${maxAttempts} attempts`);
}

/** fetchWithRetry + JSON parse. */
export async function fetchJson<T>(url: string, options: FetchRetryOptions = {}): Promise<T> {
  const response = await fetchWithRetry(url, options);
  return (await response.json()) as T;
}

/** fetchWithRetry + text, for the Clerk/Senate XML endpoints. */
export async function fetchText(url: string, options: FetchRetryOptions = {}): Promise<string> {
  const response = await fetchWithRetry(url, options);
  return response.text();
}

/**
 * Honour `Retry-After`, which both api.data.gov and the Clerk sites send.
 * Accepts the delta-seconds and the HTTP-date forms (RFC 9110 sec 10.2.3).
 *
 * Capped at 5 minutes: a pathological or malformed value should not park a
 * worker for an hour holding a lease.
 */
export function retryAfterMs(response: Response): number | null {
  const header = response.headers?.get?.('retry-after');
  if (!header) return null;

  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 120_000);
  }

  const date = Date.parse(header);
  if (!Number.isNaN(date)) {
    return Math.min(Math.max(0, date - Date.now()), 120_000);
  }
  return null;
}

/**
 * Exponential backoff with FULL jitter.
 *
 * Full jitter (random over the whole window) rather than a fixed delay,
 * because a rate-limit outage fails many requests simultaneously; without
 * jitter they all retry in the same instant and reproduce the outage.
 */
export function backoffMs(attempt: number, baseMs: number, maxMs: number): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  return Math.floor(Math.random() * ceiling);
}

/** Never log an API key. Query strings on these APIs carry them. */
function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const key of ['api_key', 'apikey', 'key', 'token']) {
      if (u.searchParams.has(key)) u.searchParams.set(key, 'REDACTED');
    }
    return u.toString();
  } catch {
    return url;
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '<unreadable body>';
  }
}
