/**
 * Distributed token-bucket rate limiting backed by Postgres.
 *
 * Replaces the per-process `setTimeout` spacing in the API clients, which
 * coordinated nothing: two concurrent workers each waiting 720ms between
 * requests still issued 10,000 req/hr against a 5,000/hr budget. The bucket
 * row is shared state, so N workers share one budget.
 *
 * Refill is lazy -- computed from `updated_at` on each consume -- so there is
 * no background process to run and nothing to break when the forge restarts.
 */

import { rowsOf, silentLogger, type LogOptions, type Queryable } from './types';

/** A row of ops.rate_limit_buckets, seeded by migrations 014 and 015: one per upstream host. */
export type BucketKey = string;

export interface TakeOptions {
  /**
   * Give up after this long rather than waiting indefinitely. Default 60s.
   * A caller that cannot get a token in a minute should fail its work item and
   * let the retry backoff reschedule it, not hold a lease open.
   */
  maxWaitMs?: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export interface ConsumeOptions extends TakeOptions {
  /** Tokens to take. Default 1. */
  tokens?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Refuse a count that isn't a positive integer. The debit is `LEAST(capacity, refilled) - n`, so a negative n
 * would ADD tokens (lifting the balance above capacity) and 0, a fraction, NaN or Infinity is a caller's bug.
 */
function assertTokenCount(n: number): void {
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new RangeError(`Token count must be a positive integer, got ${n}`);
  }
}

/**
 * Take `n` tokens from the bucket, sleeping inside the invocation until they are there. Returns the total time
 * slept in ms (0 when they were there at once).
 *
 * Throws a RangeError at once if `n` is not a positive integer, and if `n` exceeds the bucket's capacity: tokens are clamped at capacity, so the request could never
 * be granted, and the caller must split it. Throws RateLimitTimeoutError if the tokens cannot be had within
 * `maxWaitMs`, so a caller never blocks forever holding a work-item lease.
 */
export async function takeTokens(
  db: Queryable,
  bucketKey: BucketKey,
  n: number,
  options: TakeOptions = {}
): Promise<number> {
  assertTokenCount(n);
  const maxWaitMs = options.maxWaitMs ?? 60_000;
  const sleep = options.sleep ?? defaultSleep;

  // Monotonic-ish deadline. Date.now() is fine here: we only need elapsed
  // wall-clock, and the authoritative refill arithmetic happens in Postgres
  // against its own clock, not this one.
  const deadline = Date.now() + maxWaitMs;
  let waited = 0;

  for (;;) {
    if (await tryConsume(db, bucketKey, n)) {
      return waited;
    }

    // Also where `n > capacity` throws: a dry bucket is the only way to get here with such a request.
    const waitMs = await estimateWaitMs(db, bucketKey, n);
    if (Date.now() + waitMs > deadline) {
      throw new RateLimitTimeoutError(bucketKey, n, maxWaitMs);
    }

    // Small jitter so concurrent workers do not wake in lockstep and
    // thunder onto the same row.
    const sleepMs = waitMs + Math.floor(Math.random() * 50);
    await sleep(sleepMs);
    waited += sleepMs;
  }
}

/** takeTokens without the wait total: `options.tokens` (default 1) from the bucket. */
export async function consumeToken(
  db: Queryable,
  bucketKey: BucketKey,
  options: ConsumeOptions = {}
): Promise<void> {
  await takeTokens(db, bucketKey, options.tokens ?? 1, options);
}

/**
 * Attempt to take tokens without waiting. Returns false if the bucket is dry. Throws a RangeError if `tokens` is
 * not a positive integer.
 *
 * The refill and the debit happen in ONE statement so concurrent workers
 * cannot both observe the same balance and both spend it. Postgres row-locks
 * the bucket for the duration of the UPDATE, which is the entire mutual
 * exclusion mechanism -- there is no advisory lock and no transaction to hold.
 */
export async function tryConsume(
  db: Queryable,
  bucketKey: BucketKey,
  tokens = 1
): Promise<boolean> {
  assertTokenCount(tokens);
  const sql = `
    UPDATE ops.rate_limit_buckets
    SET
      tokens = LEAST(
                 capacity,
                 tokens + EXTRACT(EPOCH FROM (NOW() - updated_at)) * refill_per_sec
               ) - $2,
      updated_at = NOW()
    WHERE bucket_key = $1
      AND (blocked_until IS NULL OR blocked_until <= NOW())
      AND LEAST(
            capacity,
            tokens + EXTRACT(EPOCH FROM (NOW() - updated_at)) * refill_per_sec
          ) >= $2
    RETURNING tokens
  `;
  const rows = await rowsOf<{ tokens: string }>(db, sql, [bucketKey, tokens]);
  return rows.length > 0;
}

/**
 * How long until the bucket holds `tokens`, in ms.
 *
 * Only an estimate used to size a sleep -- the authoritative check is the
 * conditional UPDATE in tryConsume, which may still lose a race to another
 * worker. Losing that race just means another loop iteration.
 */
async function estimateWaitMs(db: Queryable, bucketKey: BucketKey, tokens: number): Promise<number> {
  const [row] = await rowsOf<{
    deficit: string;
    refill_per_sec: string;
    capacity: string;
    blocked_ms: string | null;
  }>(
    db,
    `
    SELECT
      $2::numeric - LEAST(
        capacity,
        tokens + EXTRACT(EPOCH FROM (NOW() - updated_at)) * refill_per_sec
      ) AS deficit,
      refill_per_sec,
      capacity,
      CASE
        WHEN blocked_until IS NOT NULL AND blocked_until > NOW()
        THEN EXTRACT(EPOCH FROM (blocked_until - NOW())) * 1000
        ELSE NULL
      END AS blocked_ms
    FROM ops.rate_limit_buckets
    WHERE bucket_key = $1
    `,
    [bucketKey, tokens]
  );

  if (!row) {
    throw new Error(
      `Rate limit bucket '${bucketKey}' does not exist. ` +
        `Buckets are seeded by migrations 014 and 015 (ops.rate_limit_buckets).`
    );
  }

  const deficit = Number(row.deficit);
  const refillPerSec = Number(row.refill_per_sec);
  const capacity = Number(row.capacity);

  if (refillPerSec <= 0 || !Number.isFinite(deficit)) {
    throw new Error(`Rate limit bucket '${bucketKey}' is misconfigured`);
  }

  // A request for more tokens than the bucket can EVER hold can never be
  // granted -- tokens are clamped at capacity -- so waiting is pointless.
  // Fail immediately and loudly instead of spinning until maxWaitMs.
  if (tokens > capacity) {
    throw new Error(
      `Cannot take ${tokens} token(s) from '${bucketKey}': capacity is ${capacity}. ` +
        `This request can never be satisfied; raise capacity or take fewer tokens.`
    );
  }

  // An upstream 429 blocks every worker, not just the one that saw it.
  const blockedMs = row.blocked_ms === null ? 0 : Number(row.blocked_ms);
  if (blockedMs > 0) {
    return Math.max(25, Math.ceil(blockedMs));
  }

  if (deficit <= 0) return 0;

  // Round up, and floor at 25ms so a near-ready bucket does not spin.
  return Math.max(25, Math.ceil((deficit / refillPerSec) * 1000));
}

/**
 * Re-seed or adjust a bucket. Use when a rate limit changes -- e.g. after
 * api.data.gov grants the 7,200/hr FEC tier, refillPerSec goes 0.2778 -> 2.0.
 */
export async function upsertBucket(
  db: Queryable,
  bucketKey: BucketKey,
  capacity: number,
  refillPerSec: number,
  options: LogOptions = {}
): Promise<void> {
  await db.query(
    `
    INSERT INTO ops.rate_limit_buckets (bucket_key, capacity, refill_per_sec, tokens)
    VALUES ($1, $2, $3, $2)
    ON CONFLICT (bucket_key) DO UPDATE
      SET capacity = EXCLUDED.capacity,
          refill_per_sec = EXCLUDED.refill_per_sec,
          -- Never hand out more than the new capacity on a downgrade.
          tokens = LEAST(ops.rate_limit_buckets.tokens, EXCLUDED.capacity),
          updated_at = NOW()
    `,
    [bucketKey, capacity, refillPerSec]
  );
  (options.log ?? silentLogger).info('rate_limit_bucket_configured', { bucketKey, capacity, refillPerSec });
}

/**
 * Block the whole bucket after an upstream 429.
 *
 * The local `Retry-After` sleep in fetchWithRetry only slows the worker that
 * saw the throttle. Every other worker keeps drawing tokens and hammering the
 * API through the exact window in which it asked us to stop -- which is how a
 * throttle becomes a ban. This is the shared half of that fix.
 *
 * Also zeroes the balance so no banked burst is spent the instant the block
 * lifts.
 */
export async function penalizeBucket(
  db: Queryable,
  bucketKey: BucketKey,
  blockMs: number,
  options: LogOptions = {}
): Promise<void> {
  const clamped = Math.max(0, Math.min(blockMs, 300_000));
  await db.query(
    `
    UPDATE ops.rate_limit_buckets
    SET blocked_until = GREATEST(
          COALESCE(blocked_until, NOW()),
          NOW() + ($2 / 1000.0) * INTERVAL '1 second'
        ),
        tokens = 0,
        updated_at = NOW()
    WHERE bucket_key = $1
    `,
    [bucketKey, clamped]
  );
  (options.log ?? silentLogger).warn('rate_limit_bucket_blocked', { bucketKey, blockMs: clamped });
}

export class RateLimitTimeoutError extends Error {
  constructor(
    public readonly bucketKey: string,
    public readonly tokens: number,
    public readonly maxWaitMs: number
  ) {
    super(
      `Timed out after ${maxWaitMs}ms waiting for ${tokens} token(s) from '${bucketKey}'`
    );
    this.name = 'RateLimitTimeoutError';
  }
}
