import {
  backoffMs,
  errorClass,
  HttpError,
  penalizeBucket,
  redactUrl,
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

/** Default ceiling on a buffered body. Bigger sources (FEC bulk files) are fetched in ranges. */
export const MAX_BODY_BYTES = 64 * 1024 * 1024;

/** A token wait never exceeds this, nor what is left of the call's retry budget. */
const MAX_TOKEN_WAIT_MS = 60_000;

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
 *
 * A check that can only see its signal with `redirect: 'manual'` (the Senate's 301) says so in `redirect`:
 * fetchSource then uses 'manual' by default and refuses an explicit 'follow'.
 */
export type ContentCheck = ((res: CheckedResponse) => CheckVerdict) & { readonly redirect?: 'manual' };

export interface FetchSourceRequest {
  /** Sent as is. Stored (ops.fetch_log) and quoted in errors only through redactUrl, so an api_key never is. */
  url: string;
  /** Extra request headers (OpenFEC's X-Api-Key). Never stored or logged; can't replace the User-Agent. */
  headers?: Record<string, string>;
  /** ops.rate_limit_buckets key for the host; null takes no token (never for a real upstream). */
  bucket: string | null;
  kind: string;
  naturalKey: string;
  /** The run the item belongs to, for ops.fetch_log. */
  runId?: string | null;
  conditional?: { etag?: string | null; lastModified?: string | null };
  /** Default 'follow', or the check's own `redirect` (checks.senate: 'manual', to see its 301). */
  redirect?: 'follow' | 'manual';
  /** Inclusive byte range: `Range: bytes=start-end`. A 200 to it (the whole file) is refused: it must be a 206. */
  range?: { start: number; end: number };
  /**
   * The most of a body ever read (default MAX_BODY_BYTES). A 2xx larger than this is refused (ResponseTooLargeError,
   * not retried): a Content-Length above it before reading, and the stream as soon as it passes it. Any other
   * status's body is only classified by the check and quoted in an HttpError, so it is truncated to this instead.
   */
  maxBytes?: number;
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
  /** The request URL, redacted: fail() copies the message into work_items.last_error. */
  public readonly url: string;

  constructor(
    url: string,
    public readonly httpStatus: number,
    public readonly bytes: number,
    public readonly attempts: number
  ) {
    const redacted = redactUrl(url);
    super(`content check rejected ${redacted} (HTTP ${httpStatus}, ${bytes} B) after ${attempts} attempt(s)`);
    this.name = 'ContentCheckError';
    this.url = redacted;
  }
}

/**
 * Every attempt failed in the network (or timed out). The raw error's message can name hosts or quote the URL with
 * its key, and fail() copies a message into work_items.last_error, so this carries only the class and the redacted
 * URL.
 */
export class FetchNetworkError extends Error {
  constructor(
    url: string,
    public readonly errorClass: string,
    public readonly attempts: number
  ) {
    super(`network failure fetching ${redactUrl(url)} after ${attempts} attempt(s) (${errorClass})`);
    this.name = 'FetchNetworkError';
  }
}

/** The body is larger than the request's maxBytes. Final: retrying would fetch the same bytes. */
export class ResponseTooLargeError extends Error {
  constructor(url: string, public readonly maxBytes: number) {
    super(`response from ${redactUrl(url)} is larger than ${maxBytes} B`);
    this.name = 'ResponseTooLargeError';
  }
}

/** A Range request was answered 200 (the whole file) rather than 206. Final: the body is never buffered. */
export class RangeNotHonouredError extends Error {
  constructor(url: string, public readonly range: string) {
    super(`${redactUrl(url)} answered 200 to Range: ${range}, not 206`);
    this.name = 'RangeNotHonouredError';
  }
}

/** INGEST_OFFLINE is set: the rebuild drill makes no upstream request. */
export class OfflineError extends Error {
  constructor(url: string) {
    super(`INGEST_OFFLINE is set: refusing to fetch ${redactUrl(url)}`);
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
 * retryable, throws HttpError. Exhausted network failures throw FetchNetworkError; a 2xx body over `maxBytes` or a
 * 200 to a Range request throws at once (ResponseTooLargeError, RangeNotHonouredError). A non-2xx body is read only
 * up to `maxBytes` (the Clerk's 91,945-byte 404 page to a 256-byte probe is a miss, not a refusal). Token waits come
 * out of `maxTotalMs` too. Run it outside any transaction.
 */
export async function fetchSource(deps: Deps, c: Queryable, req: FetchSourceRequest): Promise<FetchSourceResult> {
  if (deps.env.INGEST_OFFLINE) throw new OfflineError(req.url);
  const redirect = req.redirect ?? req.check.redirect ?? 'follow';
  if (req.check.redirect === 'manual' && redirect !== 'manual') {
    throw new TypeError(`fetchSource: this content check needs redirect 'manual' (got '${redirect}')`);
  }

  const maxAttempts = req.retry?.maxAttempts ?? 4;
  const baseBackoffMs = req.retry?.baseBackoffMs ?? 500;
  const maxBackoffMs = req.retry?.maxBackoffMs ?? 60_000;
  const maxTotalMs = req.retry?.maxTotalMs ?? 240_000;
  const timeoutMs = Math.max(ATTEMPT_TIMEOUT_MS, req.retry?.timeoutMs ?? ATTEMPT_TIMEOUT_MS);
  const sleep = req.retry?.sleep ?? defaultSleep;
  const maxBytes = req.maxBytes ?? MAX_BODY_BYTES;

  const headers = new Headers(req.headers);
  headers.set('user-agent', USER_AGENT);
  if (req.conditional?.etag) headers.set('if-none-match', req.conditional.etag);
  if (req.conditional?.lastModified) headers.set('if-modified-since', req.conditional.lastModified);
  if (req.range) headers.set('range', `bytes=${req.range.start}-${req.range.end}`);
  const conditional = headers.has('if-none-match') || headers.has('if-modified-since');

  const startedAt = Date.now();
  const remainingMs = () => maxTotalMs - (Date.now() - startedAt);
  let lastError: unknown;
  let attempts = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // The token wait counts against the same budget as the retries, so maxTotalMs is a real ceiling.
    if (req.bucket) {
      await takeTokens(c, req.bucket, 1, { maxWaitMs: Math.max(0, Math.min(MAX_TOKEN_WAIT_MS, remainingMs())), sleep });
    }

    attempts = attempt;
    const attemptStart = Date.now();
    let response: Response | undefined;
    let bytes: Uint8Array;
    try {
      response = await deps.fetch(req.url, {
        method: 'GET',
        headers,
        redirect,
        cache: 'no-store',
        signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, remainingMs()))),
      });
      bytes = response.status === 304 ? new Uint8Array() : await readBody(response, req, maxBytes);
    } catch (error) {
      if (error instanceof ResponseTooLargeError || error instanceof RangeNotHonouredError) {
        await logAttempt(c, req, response?.status ?? null, null, Date.now() - attemptStart);
        throw error;
      }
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
  if (lastError === undefined) throw new Error(`fetchSource: no attempt made for ${redactUrl(req.url)}`);
  throw new FetchNetworkError(req.url, errorClass(lastError), attempts);
}

/**
 * The body, never more than `maxBytes` of it. A 2xx larger than that is refused: a Content-Length above it before
 * reading, and the stream once it passes it (cancelled, so the rest is never downloaded). Any other status is
 * truncated to its first `maxBytes` (the stream cancelled the same way): the check classifies it and an HttpError
 * quotes its head, so its size is no reason to refuse it. A 200 to a Range request is refused before reading.
 */
async function readBody(response: Response, req: FetchSourceRequest, maxBytes: number): Promise<Uint8Array> {
  if (req.range && response.status === 200) {
    await response.body?.cancel().catch(() => {});
    throw new RangeNotHonouredError(req.url, `bytes=${req.range.start}-${req.range.end}`);
  }
  const success = response.status >= 200 && response.status < 300;
  const declared = Number(response.headers.get('content-length'));
  if (success && Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ResponseTooLargeError(req.url, maxBytes);
  }
  if (!response.body) return new Uint8Array();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > maxBytes) {
      await reader.cancel().catch(() => {});
      if (success) throw new ResponseTooLargeError(req.url, maxBytes);
      chunks.push(value.subarray(0, maxBytes - total));
      total = maxBytes;
      break;
    }
    total += value.byteLength;
    chunks.push(value);
  }
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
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
    [req.runId ?? null, req.kind, req.naturalKey, redactUrl(req.url), status, sha256, bytes?.byteLength ?? null, ms]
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
  // TextDecoder strips a leading UTF-8 BOM by default.
  return new TextDecoder().decode(bytes.subarray(0, max)).trimStart();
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
  /**
   * The House planner's existence probe (a `Range: bytes=0-255` GET). As measured 2026-12-11: a roll is 206 and its
   * first 256 bytes ('ok'); a missing roll numbered 1–999 is 206 and the 65-byte `<xml>Error sanitizing file …`
   * body; one numbered 1000 or above is a 404 with a 91,945-byte HTML page, the Range ignored (fetchSource truncates
   * it to the probe's maxBytes). Both are 'missing'; anything else (a challenge, a truncated body) is retried. A
   * 'missing' may be transient, so the probe confirms an end twice. Sessions can pass 999 rolls (the 110th's first had
   * 1,186): such a roll is an ordinary 206.
   */
  houseProbe: ({ status, bytes }) => {
    if (status === 404) return 'missing';
    const text = head(bytes);
    if (text.startsWith('<?xml') && text.includes('<rollcall-vote')) return 'ok';
    return text.startsWith('<xml>Error sanitizing file') ? 'missing' : 'retry';
  },
  /**
   * A missing Senate vote (or menu) is a 301 to an HTML page. Anything else must be XML. Carries
   * `redirect: 'manual'`: followed, the 301 would be a 200 HTML page, retried as a challenge instead of 'missing'.
   */
  senate: Object.assign(
    ({ status, bytes }: CheckedResponse): CheckVerdict => {
      if (status === 301) return 'missing';
      return head(bytes).startsWith('<?xml') ? 'ok' : 'retry';
    },
    { redirect: 'manual' as const }
  ),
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
