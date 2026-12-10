import {
  acquireLane,
  claimKinds,
  fail,
  reapExpiredLeases,
  releaseLane,
  type LedgerLogger,
  type WorkItem,
} from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { guardRaw } from './archive';
import { createLogger, describeError } from './log';

/** Env without the unguarded RAW bucket. */
export type HandlerEnv = Omit<Env, 'RAW'>;

/** What a handler gets besides its items and the invocation's pg Client. */
export interface Deps {
  /** The bindings and vars without RAW: handlers reach the bucket only through the guarded `raw`. */
  env: HandlerEnv;
  /** Every upstream request goes through this, never the global: tests serve fixtures and count requests. */
  fetch: typeof fetch;
  /** The RAW bucket, write-guarded while INGEST_OFFLINE is set. */
  raw: R2Bucket;
  log: LedgerLogger;
  workerId: string;
  now: () => Date;
  /**
   * Call once inside each batch transaction, after the parent upserts and before the child writes and
   * succeedMany. With INGEST_FAULT_AFTER=N, the Nth call of the invocation logs `ingest_fault_injected` and throws
   * (drills and resume tests only); otherwise it does nothing.
   */
  faultPoint: () => void;
  /**
   * In a lane: the time (epoch ms on `now`'s clock) by which a handler must have finished its upstream requests, so
   * its writes still end inside the lane's lease (the lease less LANE_WRITE_RESERVE_MS). A handler that fetches
   * item by item checks it before each fetch and defers what it can't reach (refunding the attempt). Absent outside
   * a lane (planner, finalizer, admin).
   */
  fetchDeadline?: number;
}

/** What a lane keeps of its lease for a batch's writes after its last fetch. */
export const LANE_WRITE_RESERVE_MS = 2 * 60_000;

export interface KindHandler {
  kind: string;
  /** 'congress' | 'fec' | 'geo'; an 'fec' handler serves runs of both fec-2024 and fec-2026 (cycle from config). */
  group: string;
  /** The run phase whose items it processes. */
  phase: string;
  /** Rate-limit bucket for its host. */
  bucket: string | null;
  /** Items claimed at once (always 1 for an exclusive handler). */
  batch: number;
  /** 720 light, 840 heavy. */
  leaseSeconds: number;
  /** FEC fetch/filter: one item, then end the invocation. */
  exclusive?: boolean;
  /** Must succeedMany inside its transaction (and fail/defer/failPermanent what it doesn't). */
  process(items: WorkItem[], c: Client, deps: Deps): Promise<void>;
}

/**
 * Deps for the crons and admin ops that aren't a lane (planner, finalizer, replan): the guarded RAW, the global
 * fetch, and no fault injection.
 */
export function cronDeps(env: Env, log: LedgerLogger, workerId: string): Deps {
  const { RAW: _unguarded, ...handlerEnv } = env;
  return {
    env: handlerEnv,
    fetch: (input, init) => globalThis.fetch(input, init),
    raw: guardRaw(env),
    log,
    workerId,
    now: () => new Date(),
    faultPoint: () => {},
  };
}

/** Thrown into fail() for items a handler returned without resolving. */
export class UnresolvedItemError extends Error {
  constructor(kind: string) {
    super(`handler for ${kind} returned without resolving the item`);
    this.name = 'UnresolvedItemError';
  }
}

/** Kinds (besides exclusive handlers) that never start late: a long load must finish inside the lane lease. */
const NO_LATE_START = new Set(['fec.part.load']);

export interface LaneTickOptions {
  /** 'prod' in production; tests use private 'it.<uuid>' pools. */
  pool: string;
  /** Lanes 1..lanes of the pool may be taken (env.LANES in production). */
  lanes: number;
  /** The lane's handlers in priority order (the kind registry, Task 10). */
  handlersForLane: (lane: number) => KindHandler[];
  /** Default globalThis.fetch. */
  fetch?: typeof fetch;
  /** Default () => new Date(). The loop's wall-time limits read it. */
  now?: () => Date;
  /** Reap only these kinds. Default all (production); tests pass their own. */
  reapKinds?: string[];
  /** Stop claiming after this much wall time. Default 9 min. */
  wallMs?: number;
  /** No exclusive or fec.part.load item starts after this. Default 7 min. */
  lateStartMs?: number;
  /** The lane lease, under the 15-minute wall limit. Default 14 min. */
  laneLeaseSeconds?: number;
}

export interface LaneTickResult {
  /** null: paused, or every lane was busy. */
  lane: number | null;
  batches: number;
  items: number;
}

/**
 * One lane tick (the minute cron): take a free lane of the pool, or return after that one query; then reap,
 * claim a batch of the first kind with eligible work, run its handler, and repeat until nothing is claimed or the
 * wall time is spent. A thrown handler error fails every item still claimed by this worker (the ledger's backoff
 * applies). The lane is released in `finally`.
 *
 * Kinds are claimed one at a time, so a batch never mixes kinds (claimKinds over several kinds can). Never call it
 * inside a transaction: reaping and claiming read NOW().
 */
export async function runLaneTick(c: Client, env: Env, opts: LaneTickOptions): Promise<LaneTickResult> {
  if (env.INGEST_PAUSE) return { lane: null, batches: 0, items: 0 };

  const now = opts.now ?? (() => new Date());
  const wallMs = opts.wallMs ?? 9 * 60_000;
  const lateStartMs = opts.lateStartMs ?? 7 * 60_000;
  const invocation = crypto.randomUUID();
  const holder = `ingest-${invocation}`;

  const lane = await acquireLane(c, opts.pool, holder, {
    lanes: opts.lanes,
    leaseSeconds: opts.laneLeaseSeconds ?? 14 * 60,
  });
  if (lane === null) return { lane: null, batches: 0, items: 0 };

  const workerId = `lane-${lane}-${invocation}`;
  const started = now().getTime();
  const fetchDeadline = started + (opts.laneLeaseSeconds ?? 14 * 60) * 1000 - LANE_WRITE_RESERVE_MS;
  const log = createLogger({ pool: opts.pool, lane, workerId });
  const faultAfter = Number(env.INGEST_FAULT_AFTER) || 0;
  let faultCalls = 0;
  let currentKind = '';
  // RAW leaves env at runtime as well as in the type: only the guarded deps.raw writes to the bucket.
  const { RAW: _unguarded, ...handlerEnv } = env;
  const deps: Deps = {
    env: handlerEnv,
    fetch: opts.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    raw: guardRaw(env),
    log,
    workerId,
    now,
    fetchDeadline,
    faultPoint: () => {
      faultCalls++;
      if (faultAfter > 0 && faultCalls === faultAfter) {
        log.warn('ingest_fault_injected', { lane, kind: currentKind, batch: faultCalls });
        throw new Error(`INGEST_FAULT_AFTER=${faultAfter}: injected fault`);
      }
    },
  };

  const handlers = opts.handlersForLane(lane);
  let batches = 0;
  let items = 0;
  try {
    // Past the fetch deadline a batch could only defer what it claims: stop claiming then too (with the defaults,
    // 9 minutes of wall time come first).
    while (now().getTime() - started < wallMs && now().getTime() < fetchDeadline) {
      await reapExpiredLeases(c, { log, kinds: opts.reapKinds });
      const late = now().getTime() - started >= lateStartMs;

      let handler: KindHandler | undefined;
      let claimed: WorkItem[] = [];
      for (const h of handlers) {
        if (late && (h.exclusive || NO_LATE_START.has(h.kind))) continue;
        // An exclusive handler (FEC fetch/filter) takes exactly one item, whatever its batch says.
        const limit = h.exclusive ? 1 : h.batch;
        claimed = await claimKinds(c, [h.kind], workerId, { limit, leaseSeconds: h.leaseSeconds });
        if (claimed.length > 0) {
          handler = h;
          break;
        }
      }
      if (!handler) break;

      batches++;
      items += claimed.length;
      currentKind = handler.kind;
      let error: unknown = null;
      try {
        await handler.process(claimed, c, deps);
      } catch (e) {
        error = e;
        log.error('ingest_batch_failed', { kind: handler.kind, items: claimed.length, ...describeError(e) });
      }
      await failUnresolved(c, claimed, workerId, error ?? new UnresolvedItemError(handler.kind), log);
      if (handler.exclusive) break;
    }
  } finally {
    // A failed release mustn't mask the loop's own error; the lease expires on its own.
    await releaseLane(c, opts.pool, lane, holder).catch((e) => log.error('ingest_lane_release_failed', describeError(e)));
  }
  log.info('ingest_lane_tick_done', { batches, items, ms: now().getTime() - started });
  return { lane, batches, items };
}

/** fail() every item of the batch still claimed by this worker: after a thrown error, or one a handler left. */
async function failUnresolved(
  c: Client,
  claimed: WorkItem[],
  workerId: string,
  error: unknown,
  log: LedgerLogger
): Promise<void> {
  const { rows } = await c.query<{ id: string }>(
    `SELECT id FROM ops.work_items WHERE id = ANY($1::uuid[]) AND status = 'claimed' AND claimed_by = $2`,
    [claimed.map((i) => i.id), workerId]
  );
  for (const { id } of rows) await fail(c, id, workerId, error, { log });
}
