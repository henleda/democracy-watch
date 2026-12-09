import {
  backoffMs,
  HttpError,
  penalizeBucket,
  retryAfterMs,
  takeTokens,
  type Queryable,
} from '@democracy-watch/shared/ledger';
import type { Deps } from './lanes';
import { describeError } from './log';

/** Every upstream request identifies the project, and nothing about the person running it. */
export const USER_AGENT = 'democracy-watch-ingest/1.0 (+https://democracy.watch)';

/**
 * Per attempt, never shorter: the 4 MB govinfo `hr` listing took 7.6–10.4 s to its first byte (Spike S1). The body
 * is read under the same timeout.
 */
export const ATTEMPT_TIMEOUT_MS = 30_000;

/** fetchWithRetry's statuses: 408 request timeout, 425 too early, 429, and upstream trouble. */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
/** These block the whole bucket (every lane), honouring Retry-After. */
const PENALIZE_STATUS = new Set([429, 503]);

/** What a source's content rule says about one response. */
export type CheckVerdict = 'ok' | 'missing' | 'retry';

export interface CheckedResponse {
  status: number;
  headers: Headers;
  bytes: Uint8Array;
}

/**
 * A per-source content rule, asked about every response that isn't a 304 or a retryable status. 'missing' means
 * the resource doesn't exist (a Senate 301). For a 2xx, 'ok' accepts the body and 'retry' marks a transient error
 * dressed as success (the House's 65-byte body), which fetchSource retries and never returns. Any other non-2xx
 * the check doesn't call 'missing' is final.
 */
export type ContentCheck = (res: CheckedResponse) => CheckVerdict;

export interface FetchSourceRequest {
  url: string;
  /** ops.rate_limit_buckets key for the host; null takes no token (never for a real upstream). */
  bucket: string | null;
  kind: string;
  naturalKey: string;
  /** The run the item belongs to, for ops.fetch_log. */
  runId?: string | null;
  conditional?: { etag?: string | null; lastModified?: string | null };
  /** Default 'follow'. The Senate needs 'manual' to see its 301. */
  redirect?: 'follow' | 'manual';
  /** Inclusive byte range: `Range: bytes=start-end`. */
  range?: { start: number; end: number };
  check: ContentCheck;
  /** Retry tuning; the defaults are fetchWithRetry's. */
  retry?: {
    maxAttempts?: number;
    baseBackoffMs?: number;
    maxBackoffMs?: number;
    /** Ceiling on the whole call, inside the item's lease. Default 240 s. */
    maxTotalMs?: number;
    timeoutMs?: number;
    sleep?: (ms: number) => Promise<void>;
  };
}

export interface FetchSourceResult {
  status: 'ok' | 'not-modified' | 'missing';
  /** The body, for 'ok'. */
  bytes?: Uint8Array;
  headers: Headers;
  httpStatus: number;
}

/** The body failed its content check on every attempt. Transient: the item is retried later. */
export class ContentCheckError extends Error {
  constructor(
    public readonly url: string,
    public readonly httpStatus: number,
    public readonly bytes: number,
    public readonly attempts: number
  ) {
    super(`content check rejected ${url} (HTTP ${httpStatus}, ${bytes} B) after ${attempts} attempt(s)`);
    this.name = 'ContentCheckError';
  }
}

/** INGEST_OFFLINE is set: the rebuild drill makes no upstream request. */
export class OfflineError extends Error {
  constructor(url: string) {
    super(`INGEST_OFFLINE is set: refusing to fetch ${url}`);
    this.name = 'OfflineError';
  }
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * GET one source document: a token before every attempt, a timeout per attempt, retries on 408/425/429/5xx and on
 * a body the content check rejects, Retry-After honoured, and the bucket penalized on 429 and 503 so every lane
 * backs off. Writes one ops.fetch_log row per attempt. Always through `deps.fetch`, with `cache: 'no-store'`
 * (otherwise Cloudflare's subrequest cache answers repeat fetches, Spike S1).
 *
 * A 304 to a conditional request is 'not-modified'. A non-2xx the check doesn't call 'missing', and isn't
 * retryable, throws HttpError. Run it outside any transaction.
 */
export async function fetchSource(deps: Deps, c: Queryable, req: FetchSourceRequest): Promise<FetchSourceResult> {
  if (deps.env.INGEST_OFFLINE) throw new OfflineError(req.url);

  const maxAttempts = req.retry?.maxAttempts ?? 4;
  const baseBackoffMs = req.retry?.baseBackoffMs ?? 500;
  const maxBackoffMs = req.retry?.maxBackoffMs ?? 60_000;
  const maxTotalMs = req.retry?.maxTotalMs ?? 240_000;
  const timeoutMs = Math.max(ATTEMPT_TIMEOUT_MS, req.retry?.timeoutMs ?? ATTEMPT_TIMEOUT_MS);
  const sleep = req.retry?.sleep ?? defaultSleep;

  const headers = new Headers({ 'user-agent': USER_AGENT });
  if (req.conditional?.etag) headers.set('if-none-match', req.conditional.etag);
  if (req.conditional?.lastModified) headers.set('if-modified-since', req.conditional.lastModified);
  if (req.range) headers.set('range', `bytes=${req.range.start}-${req.range.end}`);
  const conditional = headers.has('if-none-match') || headers.has('if-modified-since');

  const startedAt = Date.now();
  const remainingMs = () => maxTotalMs - (Date.now() - startedAt);
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (req.bucket) await takeTokens(c, req.bucket, 1);

    const attemptStart = Date.now();
    let response: Response;
    let bytes: Uint8Array;
    try {
      response = await deps.fetch(req.url, {
        method: 'GET',
        headers,
        redirect: req.redirect ?? 'follow',
        cache: 'no-store',
        signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, remainingMs()))),
      });
      bytes = response.status === 304 ? new Uint8Array() : new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      // Timeouts (TimeoutError) and network failures (TypeError) are transient.
      lastError = error;
      await logAttempt(c, req, null, null, Date.now() - attemptStart);
      const waitMs = backoffMs(attempt, baseBackoffMs, maxBackoffMs);
      if (attempt === maxAttempts || waitMs >= remainingMs()) break;
      deps.log.warn('fetch_network_error', { kind: req.kind, naturalKey: req.naturalKey, attempt, ...describeError(error) });
      await sleep(waitMs);
      continue;
    }
    await logAttempt(c, req, response.status, bytes, Date.now() - attemptStart);

    const status = response.status;
    if (status === 304 && conditional) return { status: 'not-modified', headers: response.headers, httpStatus: status };

    let waitMs: number;
    let failure: Error;
    if (RETRYABLE_STATUS.has(status)) {
      const retryAfter = retryAfterMs(response);
      waitMs = retryAfter ?? backoffMs(attempt, baseBackoffMs, maxBackoffMs);
      if (PENALIZE_STATUS.has(status) && req.bucket) {
        await penalizeBucket(c, req.bucket, waitMs, { log: deps.log });
      }
      failure = new HttpError(status, req.url, decodeHead(bytes), attempt);
    } else {
      const verdict = req.check({ status, headers: response.headers, bytes });
      if (verdict === 'missing') return { status: 'missing', headers: response.headers, httpStatus: status };
      // Only a 2xx can be 'ok', or a body worth retrying; any other status is final (a 404 isn't retried).
      if (status < 200 || status >= 300) throw new HttpError(status, req.url, decodeHead(bytes), attempt);
      if (verdict === 'ok') return { status: 'ok', bytes, headers: response.headers, httpStatus: status };
      waitMs = backoffMs(attempt, baseBackoffMs, maxBackoffMs);
      failure = new ContentCheckError(req.url, status, bytes.byteLength, attempt);
      deps.log.warn('fetch_content_rejected', {
        kind: req.kind, naturalKey: req.naturalKey, status, bytes: bytes.byteLength, attempt,
      });
    }
    // Never start a wait that can't finish inside the total budget (the item's lease).
    if (attempt === maxAttempts || waitMs >= remainingMs()) throw failure;
    deps.log.warn('fetch_retryable_status', { kind: req.kind, naturalKey: req.naturalKey, status, attempt, waitMs });
    await sleep(waitMs);
  }
  throw lastError ?? new Error(`fetchSource: no attempt made for ${req.url}`);
}

async function logAttempt(
  c: Queryable,
  req: FetchSourceRequest,
  status: number | null,
  bytes: Uint8Array | null,
  ms: number
): Promise<void> {
  const sha256 = bytes && bytes.byteLength > 0 ? await sha256Hex(bytes) : null;
  await c.query(
    `INSERT INTO ops.fetch_log (run_id, kind, natural_key, url, status, sha256, bytes, ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [req.runId ?? null, req.kind, req.naturalKey, req.url, status, sha256, bytes?.byteLength ?? null, ms]
  );
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

function decodeHead(bytes: Uint8Array, max = 300): string {
  return new TextDecoder().decode(bytes.subarray(0, max));
}

/** The first bytes as text, for prefix checks without decoding a whole file. */
function head(bytes: Uint8Array, max = 4096): string {
  return new TextDecoder().decode(bytes.subarray(0, max)).replace(/^﻿/, '').trimStart();
}

/** Above this, JSON is checked for a matching outer pair instead of parsed: 128 MB isolates (a 13.5 MB file). */
export const JSON_PARSE_MAX_BYTES = 8 * 1024 * 1024;

/** The content rules of each source. */
export const checks = {
  /**
   * A House roll is XML with a `<rollcall-vote>`. A missing roll is HTTP 200 with a 65-byte
   * `<xml>Error sanitizing file …</xml>` body, which can also be a transient error: retry, never parse.
   * Works on a `Range: bytes=0-255` probe too.
   */
  house: ({ bytes }) => {
    const text = head(bytes);
    return text.startsWith('<?xml') && text.includes('<rollcall-vote') ? 'ok' : 'retry';
  },
  /** A missing Senate vote (or menu) is a 301 to an HTML page. Anything else must be XML. */
  senate: ({ status, bytes }) => {
    if (status === 301) return 'missing';
    return head(bytes).startsWith('<?xml') ? 'ok' : 'retry';
  },
  /** A JSON source must parse; a truncated or HTML body is transient. */
  json: ({ bytes }) => {
    if (bytes.byteLength > JSON_PARSE_MAX_BYTES) {
      const first = head(bytes, 16)[0];
      const last = new TextDecoder().decode(bytes.subarray(-16)).trimEnd().slice(-1);
      return (first === '[' && last === ']') || (first === '{' && last === '}') ? 'ok' : 'retry';
    }
    try {
      JSON.parse(new TextDecoder().decode(bytes));
      return 'ok';
    } catch {
      return 'retry';
    }
  },
  /** A zip (or its first range) starts with the local file header's `PK`. */
  zip: ({ bytes }) => (bytes[0] === 0x50 && bytes[1] === 0x4b ? 'ok' : 'retry'),
} satisfies Record<string, ContentCheck>;
