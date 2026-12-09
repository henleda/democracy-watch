import { reapExpiredLeases } from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import type { Deps } from './lanes';
import { describeError } from './log';
import { enqueuePhase } from './planner';
import { ASSERT_PHASE, DONE_PHASE, type Registry } from './registry';
import { abandonStaleRuns, advancePhase, failRun, finishRun, getRun, phaseStartedAt, RunFailure, runningRuns, type Run } from './runs';

/** Dead items or failed assertions named in a failed run's error. */
const MAX_LISTED = 50;
/** ops.fetch_log keeps this many days. */
const FETCH_LOG_DAYS = 30;
/**
 * An unrecorded enqueue younger than this may still be running in the planner or another finalizer (the 15-minute
 * wall limit bounds every invocation), so it isn't started a second time; an older one can only have died.
 */
export const ENQUEUE_GRACE_MS = 15 * 60_000;

/** `gone`: someone else (another finalizer, the abandon, an enqueue step) ended the run meanwhile. */
export type RunOutcome = 'waiting' | 'finished' | 'failed' | 'gone' | 'error';

export interface FinalizerResult {
  abandoned: string[];
  /** Each running run of the registry's groups, with the phase it was left in. */
  runs: { runId: string; group: string; phase: string; outcome: RunOutcome }[];
  pruned: number;
}

export interface FinalizerOptions {
  /** Reap only these kinds. Default every kind (production); tests pass their own. */
  reapKinds?: string[];
}

/**
 * The finalizer (the *\/10 cron): reap expired leases; abandon runs older than 7 days; move each running run of
 * the registry's groups along; prune ops.fetch_log. One run's error is logged and doesn't stop the others.
 */
export async function runFinalizer(
  c: Client,
  deps: Deps,
  registry: Registry,
  options: FinalizerOptions = {}
): Promise<FinalizerResult> {
  await reapExpiredLeases(c, { log: deps.log, kinds: options.reapKinds });
  const groups = registry.groupNames();
  const abandoned = await abandonStaleRuns(c, { groups, log: deps.log });
  const runs: FinalizerResult['runs'] = [];
  for (const run of await runningRuns(c, groups)) {
    try {
      const { phase, outcome } = await finalizeRun(c, run, deps, registry);
      runs.push({ runId: run.run_id, group: run.source_group, phase, outcome });
    } catch (error) {
      deps.log.error('ingest_finalize_failed', { runId: run.run_id, group: run.source_group, phase: run.phase, ...describeError(error) });
      runs.push({ runId: run.run_id, group: run.source_group, phase: run.phase, outcome: 'error' });
    }
  }
  const { rowCount } = await c.query(
    `DELETE FROM ops.fetch_log WHERE fetched_at < NOW() - make_interval(days => $1::int)`,
    [FETCH_LOG_DAYS]
  );
  return { abandoned, runs, pruned: rowCount ?? 0 };
}

/**
 * Advance one run as far as it can go now. A phase is complete when its enqueue has been recorded and every item
 * of the run in that phase has succeeded; any dead item fails the run, naming the items. The assert phase also
 * needs every assertion of the run to have passed. After the last phase the rebuild index is written (unless
 * INGEST_OFFLINE is set) and the run finishes.
 */
async function finalizeRun(
  c: Client,
  start: Run,
  deps: Deps,
  registry: Registry
): Promise<{ phase: string; outcome: RunOutcome }> {
  let run = start;
  const group = registry.group(run.source_group);
  // Each pass either waits, ends the run, or moves to the next phase: bounded by the phase count.
  for (let pass = 0; pass <= group.phases.length; pass++) {
    if (run.config.enqueued_phase !== run.phase) {
      // On the first pass the enqueue was started elsewhere (the planner, or a finalizer that advanced the run);
      // if that was recent it may still be running, and a second one would repeat its upstream index requests.
      // After an advance in this pass, enqueue at once.
      if (pass === 0 && deps.now().getTime() - phaseStartedAt(run).getTime() < ENQUEUE_GRACE_MS) {
        return { phase: run.phase, outcome: 'waiting' };
      }
      try {
        await enqueuePhase(c, run, { deps, registry });
      } catch (error) {
        if (!(error instanceof RunFailure)) throw error;
        return { phase: run.phase, outcome: await fail(c, deps, run, error.message) };
      }
      run = (await getRun(c, run.run_id))!;
      if (run.status !== 'running') return { phase: run.phase, outcome: 'gone' };
    }

    const status = await phaseStatus(c, run, registry);
    if (status.dead.length > 0) {
      const more = status.deadCount > status.dead.length ? ` (and ${status.deadCount - status.dead.length} more)` : '';
      return { phase: run.phase, outcome: await fail(c, deps, run, `dead items in phase ${run.phase}: ${status.dead.join(', ')}${more}`) };
    }
    if (status.open > 0) return { phase: run.phase, outcome: 'waiting' };

    if (run.phase === ASSERT_PHASE) {
      const failed = await failedAssertions(c, run.run_id);
      if (failed.length > 0) {
        return { phase: run.phase, outcome: await fail(c, deps, run, `assertions failed: ${failed.join('; ')}`) };
      }
    }

    const next = registry.nextPhase(run.source_group, run.phase);
    if (next === DONE_PHASE) {
      const offline = Boolean(deps.env.INGEST_OFFLINE);
      if (offline) deps.log.info('ingest_rebuild_index_skipped', { runId: run.run_id, reason: 'offline' });
      // Each source's index file is written before the run is marked finished (if finishing fails, the next tick
      // writes it again), but `latest` only after: it must never name a run that didn't succeed.
      const written: [string, string][] = [];
      if (!offline) {
        for (const source of group.sources ?? []) written.push([source, await writeRebuildIndex(c, deps, source, run.run_id)]);
      }
      if (!(await finishRun(c, run.run_id))) return { phase: run.phase, outcome: 'gone' };
      deps.log.info('ingest_run_finished', { runId: run.run_id, group: run.source_group });
      // If this throws, the run stays succeeded and `latest` keeps naming the previous good run until the next one.
      for (const [source, key] of written) await pointLatest(deps, source, key);
      return { phase: DONE_PHASE, outcome: 'finished' };
    }
    if (!(await advancePhase(c, run.run_id, run.phase, next))) {
      // Another finalizer advanced it (still running: it arms the new phase), or it was failed or abandoned meanwhile.
      const now = await getRun(c, run.run_id);
      if (now?.status !== 'running') return { phase: now?.phase ?? run.phase, outcome: 'gone' };
      return { phase: now.phase, outcome: 'waiting' };
    }
    deps.log.info('ingest_run_advanced', { runId: run.run_id, group: run.source_group, from: run.phase, to: next });
    run = (await getRun(c, run.run_id))!;
  }
  return { phase: run.phase, outcome: 'waiting' };
}

/** Fail the run and log it; 'gone' (nothing logged) when it was no longer running. */
async function fail(c: Client, deps: Deps, run: Run, reason: string): Promise<'failed' | 'gone'> {
  if (!(await failRun(c, run.run_id, reason))) return 'gone';
  deps.log.error('ingest_run_failed', { runId: run.run_id, group: run.source_group, phase: run.phase });
  return 'failed';
}

/** The run's items in its current phase: its kinds' items armed by the run, plus the phase.step item. */
async function phaseStatus(
  c: Client,
  run: Run,
  registry: Registry
): Promise<{ open: number; deadCount: number; dead: string[] }> {
  const params = [run.run_id, registry.kindsOf(run.source_group, run.phase), registry.stepKind, `${run.run_id}/${run.phase}`];
  const scope = `run_id = $1 AND (kind = ANY($2::text[]) OR (kind = $3 AND natural_key = $4))`;
  const { rows: [counts] } = await c.query<{ open: number; dead: number }>(
    `SELECT count(*) FILTER (WHERE status IN ('pending', 'claimed'))::int AS open,
            count(*) FILTER (WHERE status = 'dead')::int AS dead
       FROM ops.work_items WHERE ${scope}`,
    params
  );
  if (counts.dead === 0) return { open: counts.open, deadCount: 0, dead: [] };
  const { rows } = await c.query<{ item: string }>(
    `SELECT kind || ' ' || natural_key AS item FROM ops.work_items WHERE ${scope} AND status = 'dead'
      ORDER BY kind, natural_key LIMIT ${MAX_LISTED}`,
    params
  );
  return { open: counts.open, deadCount: counts.dead, dead: rows.map((r) => r.item) };
}

async function failedAssertions(c: Client, runId: string): Promise<string[]> {
  const { rows } = await c.query<{ check_name: string; scope: string; expected: string | null; actual: string | null }>(
    `SELECT check_name, scope, expected, actual FROM ops.count_assertions WHERE run_id = $1 AND NOT passed
      ORDER BY check_name, scope LIMIT ${MAX_LISTED}`,
    [runId]
  );
  return rows.map((r) => `${r.check_name} ${r.scope}: expected ${r.expected}, actual ${r.actual}`);
}

/**
 * The rebuild index of a source: its full current key set from ops.source_files (every natural key with a stored
 * body, not only this run's), one JSON line each, at index/{source}/{run_id}.jsonl; returns that key. Once the run
 * has finished, pointLatest makes index/{source}/latest name it. With these and raw/sha256/…, R2 alone can rebuild
 * the database.
 */
export async function writeRebuildIndex(c: Client, deps: Deps, source: string, runId: string): Promise<string> {
  const { rows } = await c.query<{ natural_key: string; sha256: string; parser_version: number }>(
    `SELECT natural_key, current_sha256 AS sha256, parser_version FROM ops.source_files
      WHERE source = $1 AND current_sha256 IS NOT NULL ORDER BY natural_key`,
    [source]
  );
  const key = `index/${source}/${runId}.jsonl`;
  const body = rows.map((r) => JSON.stringify({ natural_key: r.natural_key, sha256: r.sha256, parser_version: r.parser_version })).join('\n');
  await deps.raw.put(key, new TextEncoder().encode(rows.length ? `${body}\n` : ''), {
    httpMetadata: { contentType: 'application/x-ndjson' },
  });
  deps.log.info('ingest_rebuild_index_written', { source, runId, keys: rows.length });
  return key;
}

/** index/{source}/latest names `key`, a succeeded run's rebuild index file. */
export async function pointLatest(deps: Deps, source: string, key: string): Promise<void> {
  await deps.raw.put(`index/${source}/latest`, new TextEncoder().encode(key), { httpMetadata: { contentType: 'text/plain' } });
}
