import { silentLogger, type LedgerLogger, type Queryable } from '@democracy-watch/shared/ledger';
import type { Deps } from './lanes';

/** A row of ops.ingest_runs. */
export interface Run {
  run_id: string;
  source_group: string;
  phase: string;
  status: 'running' | 'succeeded' | 'failed' | 'abandoned';
  /**
   * Pinned at start (congresses, cycle, scope_sha …). The framework adds `enqueued_phase`: the phase whose enqueue
   * step has completed, so a phase is never judged complete before its items exist; and `phase_started_at`, when an
   * advance entered the current phase (the first phase started at started_at).
   */
  config: Record<string, unknown>;
  error: string | null;
  started_at: Date;
  finished_at: Date | null;
}

/** Rows as Run: interfaces carry no index signature, so they don't satisfy Queryable's bound (as the ledger's rowsOf). */
async function runRows(c: Queryable, text: string, params: unknown[]): Promise<Run[]> {
  return (await c.query(text, params)).rows as unknown as Run[];
}

const RUN_COLUMNS = 'run_id, source_group, phase, status, config, error, started_at, finished_at';

/** Thrown by an enqueue step to fail the run (a deterministic problem); any other error is retried next tick. */
export class RunFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunFailure';
  }
}

/** Stored errors stay readable in `stats` (ops.ingest_runs.error). */
const MAX_ERROR_CHARS = 4000;

/**
 * Start a run of `group` in its first phase, or return the group's running run (the partial unique index allows
 * one). The conflict is absorbed by ON CONFLICT on that index rather than a caught 23505, so this works inside a
 * transaction too. If the running run finishes between the two statements, the insert is tried again.
 */
export async function startRun(
  c: Queryable,
  group: string,
  phase: string,
  config: Record<string, unknown>
): Promise<{ run: Run; created: boolean }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const [inserted] = await runRows(
      c,
      `INSERT INTO ops.ingest_runs (source_group, phase, config) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (source_group) WHERE status = 'running' DO NOTHING
       RETURNING ${RUN_COLUMNS}`,
      [group, phase, JSON.stringify(config)]
    );
    if (inserted) return { run: inserted, created: true };
    const [existing] = await runRows(
      c,
      `SELECT ${RUN_COLUMNS} FROM ops.ingest_runs WHERE source_group = $1 AND status = 'running'`,
      [group]
    );
    if (existing) return { run: existing, created: false };
  }
  throw new Error(`startRun: could not start or find a running run of ${group}`);
}

export async function getRun(c: Queryable, runId: string): Promise<Run | null> {
  const [run] = await runRows(c, `SELECT ${RUN_COLUMNS} FROM ops.ingest_runs WHERE run_id = $1`, [runId]);
  return run ?? null;
}

/** The running runs of these groups, oldest first. */
export async function runningRuns(c: Queryable, groups: string[]): Promise<Run[]> {
  return runRows(
    c,
    `SELECT ${RUN_COLUMNS} FROM ops.ingest_runs WHERE status = 'running' AND source_group = ANY($1::text[])
      ORDER BY started_at`,
    [groups]
  );
}

/**
 * Move a running run from phase `from` to `to`, recording config.phase_started_at. False when it was no longer
 * running in `from` (another finalizer).
 */
export async function advancePhase(c: Queryable, runId: string, from: string, to: string): Promise<boolean> {
  const { rowCount } = await c.query(
    `UPDATE ops.ingest_runs SET phase = $3, config = config || jsonb_build_object('phase_started_at', NOW())
      WHERE run_id = $1 AND status = 'running' AND phase = $2`,
    [runId, from, to]
  );
  return (rowCount ?? 0) === 1;
}

/** When the run entered its current phase. */
export function phaseStartedAt(run: Run): Date {
  const at = run.config.phase_started_at;
  return typeof at === 'string' ? new Date(at) : new Date(run.started_at);
}

/**
 * Hand a new run the unfinished items (pending, claimed or dead) of its group's failed and abandoned runs, of the
 * given kinds: the group's own item kinds, never the old runs' phase.step or assert.chunk items (those belong to the
 * old run's phases and manifests). The new run then waits on them, or fails naming the dead ones, instead of
 * passing them by because the next enqueue found their version unchanged and left the old run_id on them. Scoped
 * by the old runs' source_group, so fec-2024 never adopts fec-2026's items. Idempotent.
 */
export async function adoptUnfinishedItems(c: Queryable, run: Run, kinds: string[]): Promise<number> {
  if (kinds.length === 0) return 0;
  const { rowCount } = await c.query(
    `UPDATE ops.work_items SET run_id = $1, updated_at = NOW()
      WHERE kind = ANY($3::text[]) AND status IN ('pending', 'claimed', 'dead')
        AND run_id IN (SELECT run_id FROM ops.ingest_runs
                        WHERE source_group = $2 AND status IN ('failed', 'abandoned'))`,
    [run.run_id, run.source_group, kinds]
  );
  return rowCount ?? 0;
}

/** Record that `phase`'s enqueue step completed for the run (config.enqueued_phase). */
export async function markEnqueued(c: Queryable, runId: string, phase: string): Promise<void> {
  await c.query(
    `UPDATE ops.ingest_runs SET config = config || jsonb_build_object('enqueued_phase', $2::text)
      WHERE run_id = $1 AND status = 'running' AND phase = $2`,
    [runId, phase]
  );
}

/** Fail a running run with `reason` in its error. False if it wasn't running. */
export async function failRun(c: Queryable, runId: string, reason: string): Promise<boolean> {
  const { rowCount } = await c.query(
    `UPDATE ops.ingest_runs SET status = 'failed', error = $2, finished_at = NOW()
      WHERE run_id = $1 AND status = 'running'`,
    [runId, reason.slice(0, MAX_ERROR_CHARS)]
  );
  return (rowCount ?? 0) === 1;
}

/** A running run succeeded: phase 'done'. False if it wasn't running. */
export async function finishRun(c: Queryable, runId: string): Promise<boolean> {
  const { rowCount } = await c.query(
    `UPDATE ops.ingest_runs SET status = 'succeeded', phase = 'done', finished_at = NOW()
      WHERE run_id = $1 AND status = 'running'`,
    [runId]
  );
  return (rowCount ?? 0) === 1;
}

export interface AbandonOptions {
  /** Only these groups (the registry's). */
  groups: string[];
  /** Default 7. */
  maxAgeDays?: number;
  log?: LedgerLogger;
}

/**
 * Runs still running after `maxAgeDays` are abandoned, freeing the group for a new run. Their work items persist:
 * the next run adopts the unfinished ones (adoptUnfinishedItems) and its enqueue steps arm what changed.
 */
export async function abandonStaleRuns(c: Queryable, options: AbandonOptions): Promise<string[]> {
  const days = options.maxAgeDays ?? 7;
  const { rows } = await c.query<{ run_id: string; source_group: string; phase: string }>(
    `UPDATE ops.ingest_runs
        SET status = 'abandoned', finished_at = NOW(),
            error = 'abandoned: still running after ' || $2::int || ' days (in phase ' || phase || ')'
      WHERE status = 'running' AND source_group = ANY($1::text[])
        AND started_at < NOW() - make_interval(days => $2::int)
      RETURNING run_id, source_group, phase`,
    [options.groups, days]
  );
  const log = options.log ?? silentLogger;
  for (const r of rows) log.warn('ingest_run_abandoned', { runId: r.run_id, group: r.source_group, phase: r.phase });
  return rows.map((r) => r.run_id);
}

export function manifestKey(source: string, scope: string, runId: string): string {
  return `manifest/${source}/${scope}/${runId}.txt`;
}

export interface ManifestInput {
  runId: string;
  source: string;
  /** e.g. '119/hr', 'senate/119/2'. */
  scope: string;
  /** The expected natural keys, from the source's own index. */
  keys: string[];
  /** The index body the keys came from (ops.raw_objects), when there is one. */
  rawSha256?: string | null;
}

/**
 * Store a run's expected key set for one scope: the keys sorted and de-duplicated, one per line, at
 * manifest/{source}/{scope}/{run_id}.txt, and a row in ops.source_manifests (upserted, so an enqueue step that runs
 * again in the same run rewrites the same manifest). R2 first, so a row never points at a missing object. With
 * INGEST_OFFLINE set, deps.raw refuses the write.
 */
export async function putManifest(
  c: Queryable,
  deps: Pick<Deps, 'raw'>,
  m: ManifestInput
): Promise<{ expectedCount: number; keysR2Key: string }> {
  for (const k of m.keys) {
    if (k === '' || k.includes('\n') || k.includes('\r')) {
      throw new TypeError(`putManifest: a key is empty or contains a newline (${JSON.stringify(k.slice(0, 80))})`);
    }
  }
  const keys = [...new Set(m.keys)].sort();
  const key = manifestKey(m.source, m.scope, m.runId);
  const body = new TextEncoder().encode(keys.length ? `${keys.join('\n')}\n` : '');
  await deps.raw.put(key, body, { httpMetadata: { contentType: 'text/plain; charset=utf-8' } });
  await c.query(
    `INSERT INTO ops.source_manifests (run_id, source, scope, expected_count, keys_r2_key, raw_sha256)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (run_id, source, scope) DO UPDATE
       SET expected_count = EXCLUDED.expected_count, keys_r2_key = EXCLUDED.keys_r2_key,
           raw_sha256 = EXCLUDED.raw_sha256, created_at = NOW()`,
    [m.runId, m.source, m.scope, keys.length, key, m.rawSha256 ?? null]
  );
  return { expectedCount: keys.length, keysR2Key: key };
}
