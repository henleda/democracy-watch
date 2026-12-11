/**
 * Durable work queue backed by Postgres.
 *
 * The table is the checkpoint. A worker that dies mid-job strands nothing: its
 * lease expires and the reaper returns the row to `pending`. A backfill that
 * fails at hour 9 of 12 resumes from where it stopped rather than from zero.
 *
 * Claiming uses `FOR UPDATE SKIP LOCKED`, which is the standard Postgres queue
 * pattern -- concurrent workers step over each other's locked rows instead of
 * blocking, so throughput scales with worker count and no two workers ever
 * claim the same item.
 *
 * Deliberately has no orchestrator dependency. The driver that calls this is
 * ~100 lines and swappable; the durable state lives here, which is what makes
 * the runtime (Fly, Render, a rented box) a low-stakes choice.
 *
 * Every function takes the database handle first (a pg.Pool under Node, a per-invocation pg.Client in a Worker),
 * so the module loads in workerd.
 */

import { errorClass, rowsOf, silentLogger, type LogOptions, type Queryable } from './types';

export type WorkItemStatus = 'pending' | 'claimed' | 'succeeded' | 'dead';

export interface WorkItem<P = Record<string, unknown>> {
  id: string;
  kind: string;
  natural_key: string;
  status: WorkItemStatus;
  payload: P;
  result: Record<string, unknown> | null;
  priority: number;
  attempts: number;
  max_attempts: number;
  run_after: Date;
  claimed_at: Date | null;
  lease_expires_at: Date | null;
  claimed_by: string | null;
  last_error: string | null;
  /** Upstream version token, set by upsertWork (migration 015). */
  version: string | null;
  /** The ingest run that last armed the item, set by upsertWork (migration 015). */
  run_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface EnqueueOptions {
  priority?: number;
  maxAttempts?: number;
  /** Delay first eligibility. Default: immediately. */
  runAfter?: Date;
}

/**
 * Add work. Re-enqueueing the same (kind, natural_key) is a no-op by virtue of
 * the UNIQUE constraint -- idempotency is the schema's job, not the caller's.
 *
 * Returns true if a new row was created, false if it already existed.
 */
export async function enqueue(
  db: Queryable,
  kind: string,
  naturalKey: string,
  payload: Record<string, unknown> = {},
  options: EnqueueOptions = {}
): Promise<boolean> {
  const rows = await rowsOf<{ id: string }>(
    db,
    `
    INSERT INTO ops.work_items (kind, natural_key, payload, priority, max_attempts, run_after)
    VALUES ($1, $2, $3::jsonb, $4, $5, COALESCE($6, NOW()))
    ON CONFLICT (kind, natural_key) DO NOTHING
    RETURNING id
    `,
    [
      kind,
      naturalKey,
      JSON.stringify(payload),
      options.priority ?? 0,
      options.maxAttempts ?? 5,
      options.runAfter ?? null,
    ]
  );
  return rows.length > 0;
}

export interface EnqueueManyItem {
  naturalKey: string;
  /** Default {}. */
  payload?: Record<string, unknown>;
  /** Default: the options' priority, else 0. */
  priority?: number;
}

export interface EnqueueManyOptions extends EnqueueOptions, LogOptions {}

/**
 * Bulk enqueue. Returns the number of NEW rows created -- re-running a backfill
 * enqueue over 32,000 bills is safe and reports 0.
 */
export async function enqueueMany(
  db: Queryable,
  kind: string,
  items: EnqueueManyItem[],
  options: EnqueueManyOptions = {}
): Promise<number> {
  if (items.length === 0) return 0;
  const log = options.log ?? silentLogger;

  const rows = await rowsOf<{ id: string }>(
    db,
    `
    INSERT INTO ops.work_items (kind, natural_key, payload, priority, max_attempts, run_after)
    SELECT $1, k, p::jsonb, pr, $5, COALESCE($6, NOW())
    FROM UNNEST($2::text[], $3::text[], $4::int[]) AS t(k, p, pr)
    ON CONFLICT (kind, natural_key) DO NOTHING
    RETURNING id
    `,
    [
      kind,
      items.map((i) => i.naturalKey),
      items.map((i) => JSON.stringify(i.payload ?? {})),
      items.map((i) => i.priority ?? options.priority ?? 0),
      options.maxAttempts ?? 5,
      options.runAfter ?? null,
    ]
  );
  log.info('work_items_enqueued', { kind, submitted: items.length, created: rows.length });
  return rows.length;
}

export interface UpsertWorkItem {
  naturalKey: string;
  /** The upstream version token (e.g. govinfo `size:lastmod`). A change re-arms the item. */
  version: string;
  /** Default {}. */
  payload?: Record<string, unknown>;
  /** Default 0. */
  priority?: number;
}

export interface UpsertWorkResult {
  /** New rows. */
  created: number;
  /** Existing rows whose version changed, reset to pending with a fresh attempt budget (dead rows included). */
  rearmed: number;
  /** Keys whose version changed but that are claimed right now, so were left alone. */
  skippedClaimed: string[];
}

export interface UpsertWorkOptions {
  /** The ingest run arming the items, stored as run_id on every created or re-armed row. */
  runId: string;
  /** max_attempts for created rows (an existing row keeps its own). */
  maxAttempts: number;
}

/**
 * The planner's enqueue: insert new work, and re-arm existing work whose upstream version changed.
 *
 * A re-armed row (succeeded, pending or DEAD) goes back to pending with attempts 0, the new version, payload and
 * run, run_after now and no last_error: a poison item stays dead only until upstream changes. Same-version rows
 * are untouched, so re-running the planner is free.
 *
 * A claimed row is never touched mid-flight; its key comes back in `skippedClaimed`. That second query runs after
 * the upsert, which locks every conflicting row (re-armed or not) until the caller's transaction ends, so inside
 * a transaction the list is exact. A caller that must not lose a re-arm rolls back and fails when it is non-empty.
 *
 * Keys must be unique within one call (Postgres refuses to update a row twice in one statement).
 */
export async function upsertWork(
  db: Queryable,
  kind: string,
  items: UpsertWorkItem[],
  options: UpsertWorkOptions
): Promise<UpsertWorkResult> {
  if (items.length === 0) return { created: 0, rearmed: 0, skippedClaimed: [] };

  const keys = items.map((i) => i.naturalKey);
  const versions = items.map((i) => i.version);
  // Rows the WHERE filters out return nothing, so created + rearmed = rows returned.
  const rows = await rowsOf<{ created: boolean }>(
    db,
    `
    INSERT INTO ops.work_items (kind, natural_key, version, payload, priority, max_attempts, run_id)
    SELECT $1, k, v, COALESCE(p, '{}'::jsonb), COALESCE(pr, 0), $6, $7 FROM UNNEST($2::text[], $3::text[], $4::jsonb[], $5::int[]) AS t(k, v, p, pr)
    ON CONFLICT (kind, natural_key) DO UPDATE
      SET status = 'pending', attempts = 0, version = EXCLUDED.version, payload = EXCLUDED.payload,
          run_id = EXCLUDED.run_id, run_after = NOW(), last_error = NULL, updated_at = NOW()
      WHERE ops.work_items.version IS DISTINCT FROM EXCLUDED.version
        AND ops.work_items.status <> 'claimed'
    RETURNING (xmax = 0) AS created
    `,
    [
      kind,
      keys,
      versions,
      items.map((i) => (i.payload === undefined ? null : JSON.stringify(i.payload))),
      items.map((i) => i.priority ?? null),
      options.maxAttempts,
      options.runId,
    ]
  );
  const skipped = await rowsOf<{ natural_key: string }>(
    db,
    `
    SELECT w.natural_key
    FROM ops.work_items w
    JOIN UNNEST($2::text[], $3::text[]) AS t(k, v) ON w.natural_key = t.k
    WHERE w.kind = $1
      AND w.status = 'claimed'
      AND w.version IS DISTINCT FROM t.v
    ORDER BY w.natural_key
    `,
    [kind, keys, versions]
  );

  const created = rows.filter((r) => r.created).length;
  return { created, rearmed: rows.length - created, skippedClaimed: skipped.map((r) => r.natural_key) };
}

export interface ClaimOptions {
  /** How long the claim is held before the reaper can take it back. Default 300s. */
  leaseSeconds?: number;
  /** Max items to claim at once. Default 1. */
  limit?: number;
}

/**
 * Claim pending work of one kind.
 *
 * `FOR UPDATE SKIP LOCKED` is load-bearing: without it concurrent workers
 * serialize on the same head-of-queue row, and with plain `FOR UPDATE` they
 * block rather than moving on.
 *
 * attempts is incremented AT CLAIM TIME, not on failure, so a worker killed
 * mid-job (OOM, `fly deploy`, spot reclaim) still burns an attempt even though
 * it never reaches fail().
 *
 * `attempts < max_attempts` is enforced HERE as well as in fail() and
 * reapExpiredLeases(). Enforcing it only in fail() is useless for exactly the
 * dying-worker case the lease exists to handle: such a worker never calls
 * fail(), so nothing would ever compare the count it incremented and the item
 * would be re-claimed forever.
 */
export async function claim<P = Record<string, unknown>>(
  db: Queryable,
  kind: string,
  workerId: string,
  options: ClaimOptions = {}
): Promise<WorkItem<P>[]> {
  const leaseSeconds = options.leaseSeconds ?? 300;
  const limit = options.limit ?? 1;

  return rowsOf<WorkItem<P>>(
    db,
    `
    UPDATE ops.work_items
    SET status = 'claimed',
        claimed_at = NOW(),
        lease_expires_at = NOW() + ($3 * INTERVAL '1 second'),
        claimed_by = $2,
        attempts = attempts + 1,
        updated_at = NOW()
    WHERE id IN (
      SELECT id
      FROM ops.work_items
      WHERE kind = $1
        AND status = 'pending'
        AND attempts < max_attempts
        AND run_after <= NOW()
      ORDER BY priority DESC, run_after, created_at
      FOR UPDATE SKIP LOCKED
      LIMIT $4
    )
    RETURNING *
    `,
    [kind, workerId, leaseSeconds, limit]
  );
}

/**
 * claim() over a priority-ordered list of kinds: a lane drains its first kind before touching the next, then
 * orders by priority, run_after and created_at as claim() does. Same guarantees: SKIP LOCKED, the
 * `attempts < max_attempts` guard and the claim-time `attempts + 1`.
 *
 * A batch can span kinds when an earlier kind has fewer eligible rows than `limit`. Rows come back in no
 * particular order.
 */
export async function claimKinds<P = Record<string, unknown>>(
  db: Queryable,
  kinds: string[],
  workerId: string,
  options: ClaimOptions = {}
): Promise<WorkItem<P>[]> {
  if (kinds.length === 0) return [];
  const leaseSeconds = options.leaseSeconds ?? 300;
  const limit = options.limit ?? 1;

  return rowsOf<WorkItem<P>>(
    db,
    `
    UPDATE ops.work_items
    SET status = 'claimed',
        claimed_at = NOW(),
        lease_expires_at = NOW() + ($3 * INTERVAL '1 second'),
        claimed_by = $2,
        attempts = attempts + 1,
        updated_at = NOW()
    WHERE id IN (
      SELECT id
      FROM ops.work_items
      WHERE kind = ANY($1::text[])
        AND status = 'pending'
        AND attempts < max_attempts
        AND run_after <= NOW()
      ORDER BY array_position($1::text[], kind), priority DESC, run_after, created_at
      FOR UPDATE SKIP LOCKED
      LIMIT $4
    )
    RETURNING *
    `,
    [kinds, workerId, leaseSeconds, limit]
  );
}

/**
 * Mark an item done. `result` is stored for auditing and debugging.
 *
 * Guarded on `claimed_by`: the lease model explicitly allows a worker to lose
 * its claim while still running, so a slow worker whose lease expired and whose
 * item was reaped and re-claimed by someone else must NOT be able to mark it
 * succeeded. Returns false when the claim was lost, so the caller can discard
 * its work instead of believing it landed.
 */
export async function succeed(
  db: Queryable,
  id: string,
  workerId: string,
  result: Record<string, unknown> = {},
  options: LogOptions = {}
): Promise<boolean> {
  const rows = await rowsOf<{ id: string }>(
    db,
    `
    UPDATE ops.work_items
    SET status = 'succeeded',
        result = $3::jsonb,
        last_error = NULL,
        claimed_by = NULL,
        claimed_at = NULL,
        lease_expires_at = NULL,
        updated_at = NOW()
    WHERE id = $1
      AND status = 'claimed'
      AND claimed_by = $2
    RETURNING id
    `,
    [id, workerId, JSON.stringify(result)]
  );
  if (rows.length === 0) {
    // The item was reaped or already finished.
    (options.log ?? silentLogger).warn('work_item_succeed_lost', { id, workerId });
    return false;
  }
  return true;
}

/**
 * succeed() for a batch, fenced the same way. Returns the number of rows updated.
 *
 * Run it INSIDE the transaction that writes the batch's data, and roll back if it returns fewer than ids.length:
 * a short count means this worker lost the lease on some item to the reaper, and another worker may be
 * processing it now. Committing would land data the ledger no longer attributes to this worker.
 */
export async function succeedMany(
  db: Queryable,
  ids: string[],
  workerId: string,
  result: Record<string, unknown> = {}
): Promise<number> {
  if (ids.length === 0) return 0;
  const { rowCount } = await db.query(
    `
    UPDATE ops.work_items
    SET status = 'succeeded',
        result = $3::jsonb,
        last_error = NULL,
        claimed_by = NULL,
        claimed_at = NULL,
        lease_expires_at = NULL,
        updated_at = NOW()
    WHERE id = ANY($1::uuid[])
      AND status = 'claimed'
      AND claimed_by = $2
    `,
    [ids, workerId, JSON.stringify(result)]
  );
  return rowCount ?? 0;
}

/** The jittered retry backoff fail() and reapExpiredLeases() apply: min(max, base * 2^attempts) * random(). */
export interface BackoffOptions extends LogOptions {
  /** Default 1s. */
  baseBackoffMs?: number;
  /** Default 15 minutes. */
  maxBackoffMs?: number;
}

/**
 * Report failure. Reschedules with exponential backoff, or dead-letters once
 * attempts reach max_attempts.
 *
 * Returns the resulting status so a caller can log or alert on dead-lettering
 * -- the old system's DLQ had no consumer and no alarm, so messages landed
 * there and were never noticed.
 */
export async function fail(
  db: Queryable,
  id: string,
  workerId: string,
  error: unknown,
  options: BackoffOptions = {}
): Promise<'pending' | 'dead' | 'lost'> {
  const log = options.log ?? silentLogger;
  const baseBackoffMs = options.baseBackoffMs ?? 1_000;
  const maxBackoffMs = options.maxBackoffMs ?? 15 * 60 * 1_000;

  const [row] = await rowsOf<{ status: 'pending' | 'dead'; attempts: number; kind: string }>(
    db,
    `
    UPDATE ops.work_items
    SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'pending' END,
        -- Exponential backoff with full jitter, clamped. Jitter matters: a
        -- rate-limit outage fails many items at once, and without it they all
        -- retry in the same instant and reproduce the outage.
        run_after = NOW() + (
          LEAST($3::numeric, $2::numeric * POWER(2, LEAST(attempts, 10)))
          * RANDOM() / 1000.0
        ) * INTERVAL '1 second',
        last_error = $4,
        claimed_by = NULL,
        claimed_at = NULL,
        lease_expires_at = NULL,
        updated_at = NOW()
    WHERE id = $1
      AND status = 'claimed'
      AND claimed_by = $5
    RETURNING status, attempts, kind
    `,
    [id, baseBackoffMs, maxBackoffMs, storedError(error), workerId]
  );

  if (!row) {
    // Either the id is unknown, or -- far more likely -- this worker's lease
    // expired and the item was reaped and re-claimed by someone else. Do not
    // rewrite state we no longer own.
    log.warn('work_item_fail_lost', { id, workerId });
    return 'lost';
  }

  if (row.status === 'dead') {
    // Dead-lettering is a real event that needs a human eventually. Log it
    // loudly; the nightly digest reads ops.work_items for dead rows.
    // The message stays in last_error; logs carry the class only.
    log.error('work_item_dead_lettered', {
      id,
      kind: row.kind,
      attempts: row.attempts,
      route: 'fail',
      errorClass: errorClass(error),
    });
  } else {
    log.warn('work_item_failed', { id, kind: row.kind, attempts: row.attempts, errorClass: errorClass(error) });
  }
  return row.status;
}

/**
 * Dead-letter now, whatever the attempts: the failure is not transient (a parse error, a URL/content mismatch),
 * so retrying only burns the rate limit and delays the alert. Fenced like fail().
 */
export async function failPermanent(
  db: Queryable,
  id: string,
  workerId: string,
  error: unknown,
  options: LogOptions = {}
): Promise<'dead' | 'lost'> {
  const log = options.log ?? silentLogger;
  const [row] = await rowsOf<{ kind: string; attempts: number }>(
    db,
    `
    UPDATE ops.work_items
    SET status = 'dead',
        last_error = $3,
        claimed_by = NULL,
        claimed_at = NULL,
        lease_expires_at = NULL,
        updated_at = NOW()
    WHERE id = $1
      AND status = 'claimed'
      AND claimed_by = $2
    RETURNING kind, attempts
    `,
    [id, workerId, storedError(error)]
  );
  if (!row) {
    log.warn('work_item_fail_lost', { id, workerId });
    return 'lost';
  }
  log.error('work_item_dead_lettered', {
    id,
    kind: row.kind,
    attempts: row.attempts,
    route: 'permanent',
    errorClass: errorClass(error),
  });
  return 'dead';
}

export interface DeferOptions extends LogOptions {
  /** Give the claim's attempt back, so this wait doesn't count against max_attempts. Default false. */
  refundAttempt?: boolean;
}

/**
 * Not now: a dependency isn't loaded yet (e.g. a vote names a bioguide the members phase hasn't written). Back to
 * pending with run_after = NOW() + delaySeconds, and `reason` as last_error.
 *
 * By default the claim's attempt still counts, and a deferral on the last attempt dead-letters: a dependency that
 * never arrives ends in the dead list instead of looping forever. With `refundAttempt` the claim's attempt is given
 * back (attempts as before the claim) and the item never dead-letters here: for a wait that says nothing about the
 * item itself (another item hasn't finished yet). The caller then owns the bound on the wait, and stops refunding
 * once its own budget is spent. Fenced like fail().
 */
export async function defer(
  db: Queryable,
  id: string,
  workerId: string,
  reason: string,
  delaySeconds: number,
  options: DeferOptions = {}
): Promise<'pending' | 'dead' | 'lost'> {
  const log = options.log ?? silentLogger;
  const refund = options.refundAttempt ?? false;
  // In SET, every right-hand `attempts` is the value before this UPDATE (the claim's count).
  const [row] = await rowsOf<{ status: 'pending' | 'dead'; kind: string; attempts: number }>(
    db,
    `
    UPDATE ops.work_items
    SET status = CASE WHEN NOT $5 AND attempts >= max_attempts THEN 'dead' ELSE 'pending' END,
        attempts = CASE WHEN $5 THEN GREATEST(attempts - 1, 0) ELSE attempts END,
        run_after = NOW() + make_interval(secs => $4::double precision),
        last_error = $3,
        claimed_by = NULL,
        claimed_at = NULL,
        lease_expires_at = NULL,
        updated_at = NOW()
    WHERE id = $1
      AND status = 'claimed'
      AND claimed_by = $2
    RETURNING status, kind, attempts
    `,
    [id, workerId, reason.slice(0, 4000), delaySeconds, refund]
  );
  if (!row) {
    log.warn('work_item_defer_lost', { id, workerId });
    return 'lost';
  }
  if (row.status === 'dead') {
    log.error('work_item_dead_lettered', { id, kind: row.kind, attempts: row.attempts, route: 'defer' });
  } else {
    log.info('work_item_deferred', { id, kind: row.kind, attempts: row.attempts, delaySeconds, refunded: refund });
  }
  return row.status;
}

/** What goes in last_error: class and message, truncated so one bad row can't bloat the table. */
function storedError(error: unknown): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return message.slice(0, 4000);
}

export interface ReapResult {
  reclaimed: number;
  deadLettered: number;
}

export interface ReapOptions extends BackoffOptions {
  /**
   * Reap only these kinds. Default: every kind, which is what production wants. Tests sharing one database pass
   * their own `it.<uuid>` kinds, so concurrently running suites never reap each other's leases.
   */
  kinds?: string[];
}

/**
 * Return expired claims to the pending pool, or dead-letter them if their
 * attempts are exhausted.
 *
 * Run this on every tick before claiming. Without it, a container killed
 * mid-job leaves rows in 'claimed' permanently and the queue quietly drains to
 * a halt -- exactly the silent-failure shape this project already experienced.
 *
 * Two things here are not obvious and both are load-bearing:
 *
 *   1. It DEAD-LETTERS exhausted rows rather than resurrecting them. A poison
 *      item that OOM-kills its worker never reaches fail(), so if the reaper
 *      returned it to 'pending' unconditionally it would be re-claimed forever
 *      -- and because getQueueStats() would show it as pending rather than
 *      dead, nothing would surface it. That is a crash-loop that reports health.
 *
 *   2. It applies the same jittered backoff as fail(). Without it a reaped row
 *      keeps its original run_after and, since the claim ORDER BY is
 *      (priority DESC, run_after, created_at), sorts straight back to the head
 *      of its kind on every tick -- starving all other work of that kind.
 */
export async function reapExpiredLeases(
  db: Queryable,
  options: ReapOptions = {}
): Promise<ReapResult> {
  const log = options.log ?? silentLogger;
  const baseBackoffMs = options.baseBackoffMs ?? 1_000;
  const maxBackoffMs = options.maxBackoffMs ?? 15 * 60 * 1_000;

  const rows = await rowsOf<{
    id: string;
    kind: string;
    claimed_by: string | null;
    attempts: number;
    max_attempts: number;
    status: 'pending' | 'dead';
  }>(
    db,
    `
    UPDATE ops.work_items
    SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'pending' END,
        run_after = CASE
          WHEN attempts >= max_attempts THEN run_after
          ELSE NOW() + (
            LEAST($2::numeric, $1::numeric * POWER(2, LEAST(attempts, 10)))
            * RANDOM() / 1000.0
          ) * INTERVAL '1 second'
        END,
        claimed_by = NULL,
        claimed_at = NULL,
        lease_expires_at = NULL,
        last_error = COALESCE(last_error, 'lease expired -- worker died mid-job'),
        updated_at = NOW()
    WHERE status = 'claimed'
      AND lease_expires_at < NOW()
      AND ($3::text[] IS NULL OR kind = ANY($3::text[]))
    RETURNING id, kind, claimed_by, attempts, max_attempts, status
    `,
    [baseBackoffMs, maxBackoffMs, options.kinds ?? null]
  );

  const dead = rows.filter((r) => r.status === 'dead');
  const reclaimed = rows.filter((r) => r.status === 'pending');

  if (reclaimed.length > 0) {
    log.warn('work_items_reclaimed', {
      count: reclaimed.length,
      kinds: [...new Set(reclaimed.map((r) => r.kind))],
    });
  }
  for (const r of dead) {
    // Same event fail() uses, so one alert rule covers every route to dead.
    log.error('work_item_dead_lettered', { id: r.id, kind: r.kind, attempts: r.attempts, route: 'reap' });
  }

  return { reclaimed: reclaimed.length, deadLettered: dead.length };
}

/**
 * Extend the lease on an in-flight item.
 *
 * Long jobs (a 90-minute debate transcription, a large bill page) should
 * heartbeat rather than take a huge lease up front -- a long lease means a
 * dead worker's item sits unavailable for that whole period.
 */
export async function extendLease(
  db: Queryable,
  id: string,
  workerId: string,
  leaseSeconds = 300,
  options: LogOptions = {}
): Promise<boolean> {
  const rows = await rowsOf<{ id: string }>(
    db,
    `
    UPDATE ops.work_items
    SET lease_expires_at = NOW() + ($3 * INTERVAL '1 second'),
        updated_at = NOW()
    WHERE id = $1
      AND status = 'claimed'
      AND claimed_by = $2
    RETURNING id
    `,
    [id, workerId, leaseSeconds]
  );
  if (rows.length === 0) {
    // The lease was already reaped. The caller should abandon its work rather
    // than finish and try to record a result it no longer owns.
    (options.log ?? silentLogger).warn('work_item_lease_lost', { id, workerId });
  }
  return rows.length > 0;
}

export interface QueueStats {
  kind: string;
  pending: number;
  claimed: number;
  succeeded: number;
  dead: number;
  /** Oldest pending row by creation. A large healthy backfill also looks old. */
  oldest_pending: Date | null;
  /**
   * Oldest row that is ELIGIBLE now (run_after has passed). This is the real
   * staleness signal: if work has been runnable for hours and nothing has
   * picked it up, the worker is down. oldest_pending alone cannot tell that
   * apart from a big backfill progressing normally.
   */
  oldest_eligible: Date | null;
  /** Most recent success. Feeds the per-source staleness alarm. */
  last_success_at: Date | null;
}

/**
 * Per-kind queue health. Feeds the nightly digest and the staleness alarms.
 *
 * Deliberately per-KIND, not overall: a single aggregate stays green while one
 * job kind is 100% failing, which is precisely how the House offset bug went
 * unnoticed for seven months.
 */
export async function getQueueStats(db: Queryable, kind?: string): Promise<QueueStats[]> {
  return rowsOf<QueueStats>(
    db,
    `
    SELECT
      kind,
      COUNT(*) FILTER (WHERE status = 'pending')::int   AS pending,
      COUNT(*) FILTER (WHERE status = 'claimed')::int   AS claimed,
      COUNT(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
      COUNT(*) FILTER (WHERE status = 'dead')::int      AS dead,
      MIN(created_at) FILTER (WHERE status = 'pending') AS oldest_pending,
      MIN(run_after)  FILTER (WHERE status = 'pending' AND run_after <= NOW()) AS oldest_eligible,
      MAX(updated_at) FILTER (WHERE status = 'succeeded') AS last_success_at
    FROM ops.work_items
    WHERE ($1::text IS NULL OR kind = $1)
    GROUP BY kind
    ORDER BY kind
    `,
    [kind ?? null]
  );
}

/** Dead-lettered items, for the digest and for manual re-drive. */
export async function getDeadItems(db: Queryable, kind?: string, limit = 100): Promise<WorkItem[]> {
  return rowsOf<WorkItem>(
    db,
    `
    SELECT * FROM ops.work_items
    WHERE status = 'dead' AND ($1::text IS NULL OR kind = $1)
    ORDER BY updated_at DESC
    LIMIT $2
    `,
    [kind ?? null, limit]
  );
}

/**
 * Re-drive dead items back to pending with a fresh attempt budget.
 * Use after fixing the bug that killed them.
 */
export async function redriveDeadItems(
  db: Queryable,
  kind: string,
  extraAttempts = 5,
  options: LogOptions = {}
): Promise<number> {
  const rows = await rowsOf<{ id: string }>(
    db,
    `
    UPDATE ops.work_items
    SET status = 'pending',
        max_attempts = attempts + $2,
        run_after = NOW(),
        updated_at = NOW()
    WHERE status = 'dead' AND kind = $1
    RETURNING id
    `,
    [kind, extraAttempts]
  );
  (options.log ?? silentLogger).info('work_items_redriven', { kind, count: rows.length });
  return rows.length;
}

export interface AcquireLaneOptions {
  /** Lanes 1..lanes of the pool may be taken; any higher lane is left alone. */
  lanes: number;
  /** How long the lease is held before another invocation may take the lane. */
  leaseSeconds: number;
}

/**
 * Lease a drain lane: a row of ops.drain_lanes in `pool` (production 'prod'; tests use private 'it.<uuid>' pools).
 * Takes the highest lane at or under `lanes` whose lease is free or expired, SKIP LOCKED so concurrent cron
 * invocations never wait on each other. Returns the lane number, or null when every lane is busy, which costs an
 * idle system one query a minute.
 *
 * Highest first because the lanes' kind sets nest (lane 4 serves everything lane 3 does, which serves everything
 * lanes 1–2 do): an idle tick gets the lane that serves every kind, and under load lanes fill 4, 3, 2, 1. Lowest
 * first, every tick on a quiet queue took lane 1, so a pending phase.step or assert.chunk (lanes 3–4 only) was
 * never claimed.
 */
export async function acquireLane(
  db: Queryable,
  pool: string,
  holder: string,
  options: AcquireLaneOptions
): Promise<number | null> {
  const [row] = await rowsOf<{ lane: number }>(
    db,
    `
    UPDATE ops.drain_lanes SET holder = $1, lease_expires_at = NOW() + make_interval(secs => $2), updated_at = NOW()
    WHERE pool = $4
      AND lane = (SELECT lane FROM ops.drain_lanes
                  WHERE pool = $4 AND lane <= $3 AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
                  ORDER BY lane DESC FOR UPDATE SKIP LOCKED LIMIT 1)
    RETURNING lane
    `,
    [holder, options.leaseSeconds, options.lanes, pool]
  );
  return row ? row.lane : null;
}

/** Give a lane back. Fenced on the holder: false if the lease expired and another invocation took the lane. */
export async function releaseLane(db: Queryable, pool: string, lane: number, holder: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `
    UPDATE ops.drain_lanes SET holder = NULL, lease_expires_at = NULL, updated_at = NOW()
    WHERE pool = $3 AND lane = $1 AND holder = $2
    `,
    [lane, holder, pool]
  );
  return (rowCount ?? 0) > 0;
}
