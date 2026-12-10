import { upsertWork, type Queryable } from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { archiveBytes, readArchived, updateSourceFile } from '../archive';
import { enqueueAssertChunks } from '../assert';
import { inTransaction } from '../db';
import { fetchSource, type FetchSourceRequest, type FetchSourceResult } from '../fetch';
import type { Deps } from '../lanes';
import { describeError } from '../log';
import { ASSERT_PHASE, type EnqueueContext, type PhaseContext, type Registry } from '../registry';
import { adoptUnfinishedItems, failRun, markEnqueued, RunFailure, startRun, type Run } from '../runs';

/**
 * Arm the items of the run's current phase: in the first phase, adopt the unfinished items of the group's failed and
 * abandoned runs; then the phase's enqueue step, its phase.step item (keyed `{run_id}/{phase}`) and, for the assert
 * phase, the assertion chunks; then record the phase as enqueued, so the finalizer never judges a phase complete
 * before its items exist. Idempotent: a repeat in the same run arms nothing new. Run it outside any transaction
 * (an enqueue step may fetch an index). Claimed rows the enqueue step's ctx.upsertWork could not re-arm are logged
 * once, as `ingest_enqueue_skipped_claimed`, even if the step then throws.
 */
export async function enqueuePhase(c: Client, run: Run, ctx: PhaseContext): Promise<void> {
  const { registry, deps } = ctx;
  const group = registry.group(run.source_group);
  const phase = registry.phase(run.source_group, run.phase);
  if (phase.name === group.phases[0].name) {
    const adopted = await adoptUnfinishedItems(c, run, registry.groupKinds(group.name));
    if (adopted > 0) deps.log.info('ingest_run_adopted_items', { runId: run.run_id, group: group.name, items: adopted });
  }
  if (phase.enqueue) {
    const skipped = new Map<string, number>();
    const enqueueCtx: EnqueueContext = {
      ...ctx,
      upsertWork: async (kind, items, { maxAttempts }) => {
        const result = await upsertWork(c, kind, items, { runId: run.run_id, maxAttempts });
        const n = result.skippedClaimed.length;
        if (n > 0) skipped.set(kind, (skipped.get(kind) ?? 0) + n);
        return result;
      },
    };
    try {
      await phase.enqueue(c, run, enqueueCtx);
    } finally {
      if (skipped.size > 0) {
        deps.log.warn('ingest_enqueue_skipped_claimed', {
          runId: run.run_id, group: run.source_group, phase: phase.name,
          count: [...skipped.values()].reduce((a, b) => a + b, 0), kinds: [...skipped.keys()].sort(),
        });
      }
    }
  }
  if (phase.step) {
    await upsertWork(
      c,
      registry.stepKind,
      [{ naturalKey: `${run.run_id}/${phase.name}`, version: run.run_id, payload: { group: run.source_group, phase: phase.name } }],
      { runId: run.run_id, maxAttempts: 5 }
    );
  }
  if (phase.name === ASSERT_PHASE) await enqueueAssertChunks(c, run, registry);
  await markEnqueued(c, run.run_id, phase.name);
}

export interface PlanResult {
  group: string;
  runId: string;
  /** False: the group already had a running run, which was left alone. */
  created: boolean;
  phase: string;
  /** Set when the new run's first enqueue threw RunFailure and the run was failed. */
  failed?: string;
}

/** The planner ran, but some groups' first enqueue failed with a retryable error (the finalizer retries it). */
export class PlannerError extends Error {
  constructor(public readonly groups: string[]) {
    super(`planner failed for ${groups.length} group(s): ${groups.join(', ')}`);
    this.name = 'PlannerError';
  }
}

export interface PlannerOptions {
  /** Default: every group of the registry. An unknown group throws UnknownGroupError before anything starts. */
  groups?: string[];
}

/**
 * The planner (the 08:15 cron, and IngestAdmin `replan {group}`): for each group, run its `prepare`; then, if it has
 * no running run, start one in its first phase with the group's config, and run that phase's enqueue (only that
 * phase: later phases are armed by the finalizer as the run advances). A group with a running run is otherwise left
 * alone. A retryable failure of one group's prepare or enqueue doesn't stop the others; the run stays, unmarked, and
 * the finalizer enqueues it again.
 */
export async function runPlanner(
  c: Client,
  deps: Deps,
  registry: Registry,
  options: PlannerOptions = {}
): Promise<PlanResult[]> {
  const names = options.groups ?? registry.groupNames();
  const groups = names.map((name) => registry.group(name)); // validates every name first
  const results: PlanResult[] = [];
  const failedGroups: string[] = [];
  for (const group of groups) {
    if (group.prepare) {
      try {
        await group.prepare(c, { deps, registry });
      } catch (error) {
        failedGroups.push(group.name);
        deps.log.error('ingest_prepare_failed', { group: group.name, ...describeError(error) });
      }
    }
    const { run, created } = await startRun(c, group.name, group.phases[0].name, group.config?.(deps.now()) ?? {});
    const result: PlanResult = { group: group.name, runId: run.run_id, created, phase: run.phase };
    results.push(result);
    if (!created) {
      deps.log.info('ingest_plan_run_already_running', { group: group.name, runId: run.run_id, phase: run.phase });
      continue;
    }
    deps.log.info('ingest_run_started', { group: group.name, runId: run.run_id, phase: run.phase });
    try {
      await enqueuePhase(c, run, { deps, registry });
    } catch (error) {
      if (error instanceof RunFailure) {
        await failRun(c, run.run_id, error.message);
        result.failed = error.message;
        deps.log.error('ingest_run_failed', { group: group.name, runId: run.run_id, phase: run.phase, reason: 'enqueue' });
        continue;
      }
      if (!failedGroups.includes(group.name)) failedGroups.push(group.name);
      deps.log.error('ingest_enqueue_failed', { group: group.name, runId: run.run_id, phase: run.phase, ...describeError(error) });
    }
  }
  if (failedGroups.length > 0) throw new PlannerError(failedGroups);
  return results;
}

/** A source index as the enqueue step sees it: the current body, fetched or (on a 304) read back from R2, and what the caller's parse made of it. */
export type IndexResult<T> =
  | { status: 'ok' | 'not-modified'; bytes: Uint8Array; sha256: string; parsed: T }
  | { status: 'missing' };

export interface IndexRequest extends Omit<FetchSourceRequest, 'conditional'> {
  /** ops.source_files key of the index: source and natural key (naturalKey comes from FetchSourceRequest). */
  source: string;
  /** Default 0: an index isn't parsed into rows, only into keys. */
  parserVersion?: number;
}

/**
 * Fetch a source index with a conditional GET from the validators stored with its current body, and parse it with
 * `parse` (which throws for a body it can't use). On a 200 the body is archived (content-addressed, so a bad body is
 * kept for inspection but is nobody's current body), then parsed, and only a body that parsed becomes the source
 * file's current body, whose validators the next conditional GET sends: a truncated but plausible body that the
 * parse refuses can never be replayed by later 304s. On a 304 the stored body is read back from R2 and parsed the
 * same way, so the caller can still build the run's manifest from it. A stored body the parse now refuses (throws a
 * RunFailure) is fetched once more without validators (logged `ingest_index_stored_refused`); if the parse refuses
 * that body too, a RunFailure names the source. Anything else (a parse error that isn't a refusal, of the stored body
 * or the fresh one, or an R2 or Postgres error while the fresh body is archived or made current) propagates as
 * itself, as it would on any 200, so a transient failure never ends the run. Outside any transaction.
 */
export async function fetchIndex<T>(
  deps: Deps,
  c: Client,
  req: IndexRequest,
  parse: (bytes: Uint8Array) => T
): Promise<IndexResult<T>> {
  const { rows: [stored] } = await c.query<{ current_sha256: string | null; etag: string | null; last_modified: string | null }>(
    `SELECT s.current_sha256, r.etag, r.last_modified
       FROM ops.source_files s LEFT JOIN ops.raw_objects r ON r.sha256 = s.current_sha256
      WHERE s.source = $1 AND s.natural_key = $2`,
    [req.source, req.naturalKey]
  );
  const sha = stored?.current_sha256 ?? null;
  const res = await fetchSource(deps, c, {
    ...req,
    conditional: sha ? { etag: stored!.etag, lastModified: stored!.last_modified } : undefined,
  });
  if (res.status === 'missing') return { status: 'missing' };
  if (res.status !== 'not-modified') return acceptIndex(deps, c, req, res, parse);

  // Only sent with a stored body's validators, so there is one to read.
  const bytes = await readArchived(deps, c, sha!);
  let refused: RunFailure;
  try {
    return { status: 'not-modified', bytes, sha256: sha!, parsed: parse(bytes) };
  } catch (e) {
    // Only the parse's refusal (a RunFailure) is the body's fault; anything else propagates, as on a 200.
    if (!(e instanceof RunFailure)) throw e;
    refused = e;
  }
  // The stored body no longer parses (a stricter parser, or a body cut short but stored under the whole body's
  // validators): its validators would only bring the same 304 on every run. Ask once for the whole body.
  deps.log.warn('ingest_index_stored_refused', { source: req.source, naturalKey: req.naturalKey, ...describeError(refused) });
  const fresh = await fetchSource(deps, c, req);
  if (fresh.status === 'missing') return { status: 'missing' };
  return acceptIndex(deps, c, req, fresh, parse, (refusal) =>
    new RunFailure(`${req.source} ${req.naturalKey}: the stored body (304) and a full GET were both refused: ${refusal.message}`)
  );
}

/**
 * A 200 to an index request: archive the body (content-addressed, so a refused body is kept for inspection but is
 * nobody's current body), parse it, and only then make it the source file's current body. `refused` rewrites the
 * parse's refusal (a RunFailure) and nothing else: an error from the archive or the update is never the body's fault.
 */
async function acceptIndex<T>(
  deps: Deps,
  c: Client,
  req: IndexRequest,
  res: FetchSourceResult,
  parse: (bytes: Uint8Array) => T,
  refused: (refusal: RunFailure) => RunFailure = (refusal) => refusal
): Promise<IndexResult<T>> {
  const bytes = res.bytes!;
  const etag = res.headers.get('etag');
  const lastModified = res.headers.get('last-modified');
  const parserVersion = req.parserVersion ?? 0;
  const { sha256 } = await archiveBytes(deps, c, {
    bytes, url: req.url, contentType: res.headers.get('content-type'), etag, lastModified,
    source: req.source, naturalKey: req.naturalKey, parserVersion,
  });
  // Before the current pointer moves: a body the caller refuses leaves the last good one current.
  let parsed: T;
  try {
    parsed = parse(bytes);
  } catch (e) {
    throw e instanceof RunFailure ? refused(e) : e;
  }
  await inTransaction(c, () =>
    updateSourceFile(c, { source: req.source, naturalKey: req.naturalKey, sha256, upstreamVersion: etag ?? lastModified, parserVersion })
  );
  return { status: 'ok', bytes, sha256, parsed };
}

/**
 * The current stored body of a source file (an index item the planner didn't re-arm this run), from R2; null when
 * nothing has been stored yet.
 */
export async function storedBody(
  deps: Deps,
  c: Queryable,
  source: string,
  naturalKey: string
): Promise<{ bytes: Uint8Array; sha256: string } | null> {
  const { rows: [row] } = await c.query<{ current_sha256: string | null }>(
    'SELECT current_sha256 FROM ops.source_files WHERE source = $1 AND natural_key = $2',
    [source, naturalKey]
  );
  if (!row?.current_sha256) return null;
  return { bytes: await readArchived(deps, c, row.current_sha256), sha256: row.current_sha256 };
}
