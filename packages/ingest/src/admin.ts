import {
  getDeadItems,
  getQueueStats,
  redriveDeadItems,
  type LedgerLogger,
} from '@democracy-watch/shared/ledger';
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { Client } from 'pg';
import { ASSERTION_CHUNKS_DONE_SQL, ASSERTION_COMPLETE_SQL } from './assert';
import { inTransaction, withClient } from './db';
import { cronDeps } from './lanes';
import { createLogger } from './log';
import { runPlanner } from './planner';
import { registry } from './registry';

/**
 * The admin channel: `npx wrangler workflows trigger ingest-admin '{"op":"stats"}'`, then
 * `npx wrangler workflows instances describe ingest-admin <id> --json | jq` (without --json the step output is cut
 * at 5,000 characters). There is no admin HTTP route.
 */
export interface AdminPayload {
  op: string;
  [field: string]: unknown;
}

export interface AdminContext {
  env: Env;
  log: LedgerLogger;
  now: () => Date;
}

/** One admin op: runs in a single step with a fresh client. Its result must survive a JSON round trip. */
export type AdminOp = (c: Client, payload: AdminPayload, ctx: AdminContext) => Promise<object>;

/** A bad payload: fails the instance with a message saying what to send. */
export class AdminInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdminInputError';
  }
}

const ops = new Map<string, AdminOp>();

/**
 * Ops whose dependencies arrive later register themselves: fec-reload (Task 20), rebuild (Task 25).
 */
export function registerAdminOp(name: string, op: AdminOp): void {
  if (ops.has(name)) throw new Error(`admin op ${name} is already registered`);
  ops.set(name, op);
}

export function adminOpNames(): string[] {
  return [...ops.keys()].sort();
}

/** An op's result after a JSON round trip (Dates become strings), as the step stores it. */
export type AdminResult = Record<string, string | number | boolean | null | object>;

export class IngestAdmin extends WorkflowEntrypoint<Env, AdminPayload> {
  async run(event: Readonly<WorkflowEvent<AdminPayload>>, step: WorkflowStep): Promise<AdminResult> {
    const payload = event.payload;
    const name = payload?.op;
    const op = typeof name === 'string' ? ops.get(name) : undefined;
    if (!op) {
      // Thrown outside any step, so the instance's error carries this message (a NonRetryableError here would
      // surface only as a generic "terminated" message).
      throw new AdminInputError(`unknown admin op ${JSON.stringify(name ?? null)}; known ops: ${adminOpNames().join(', ')}`);
    }
    const ctx: AdminContext = { env: this.env, log: createLogger({ admin_op: name }), now: () => new Date() };
    // No step retries: an operator reads the error and re-triggers. Dates and bigints come back as JSON.
    return step.do(`op:${name}`, { retries: { limit: 0, delay: 0 } }, async () => {
      const result = await withClient(this.env, this.ctx, (c) => op(c, payload, ctx));
      return JSON.parse(JSON.stringify(result)) as AdminResult;
    });
  }
}

function stringField(payload: AdminPayload, field: string): string {
  const value = payload[field];
  if (typeof value !== 'string' || value === '') {
    throw new AdminInputError(`${payload.op} needs a non-empty string "${field}"`);
  }
  return value;
}

function optionalString(payload: AdminPayload, field: string): string | undefined {
  return payload[field] === undefined ? undefined : stringField(payload, field);
}

/**
 * Queue health per kind, the latest run of each group, the failed assertions of those runs, and their assertions
 * still waiting for chunks (which read passed = false until complete, so they are listed apart, not as failures).
 */
registerAdminOp('stats', async (c, payload) => {
  const queue = await getQueueStats(c, optionalString(payload, 'kind'));
  const { rows: runs } = await c.query(
    `SELECT DISTINCT ON (source_group) run_id, source_group, phase, status, error, started_at, finished_at
       FROM ops.ingest_runs ORDER BY source_group, started_at DESC`
  );
  const latestRuns = `(SELECT DISTINCT ON (source_group) run_id, source_group FROM ops.ingest_runs
                        ORDER BY source_group, started_at DESC) r`;
  const { rows: failedAssertions } = await c.query(
    `SELECT r.source_group, a.run_id, a.check_name, a.scope, a.expected, a.actual, a.detail
       FROM ops.count_assertions a JOIN ${latestRuns} USING (run_id)
      WHERE NOT a.passed AND ${ASSERTION_COMPLETE_SQL}
      ORDER BY r.source_group, a.check_name, a.scope
      LIMIT 200`
  );
  const { rows: assertionsInProgress } = await c.query(
    `SELECT r.source_group, a.run_id, a.check_name, a.scope,
            ${ASSERTION_CHUNKS_DONE_SQL} AS chunks_done, (a.detail->>'total_chunks')::int AS total_chunks
       FROM ops.count_assertions a JOIN ${latestRuns} USING (run_id)
      WHERE NOT ${ASSERTION_COMPLETE_SQL}
      ORDER BY r.source_group, a.check_name, a.scope
      LIMIT 200`
  );
  return { queue, runs, failedAssertions, assertionsInProgress };
});

/** The 100 most recent dead items, optionally of one kind. */
registerAdminOp('dead', async (c, payload) => ({ items: await getDeadItems(c, optionalString(payload, 'kind'), 100) }));

/** Dead items of a kind back to pending with a fresh attempt budget. */
registerAdminOp('redrive', async (c, payload, { log }) => {
  const kind = stringField(payload, 'kind');
  return { kind, redriven: await redriveDeadItems(c, kind, 5, { log }) };
});

/**
 * Re-arm a kind's items to replay from R2 with no upstream request: version `reparse-<timestamp>`, payload merged
 * with `{force: true, sha256: <ops.source_files.current_sha256>}`, attempts 0. The source file is the row of
 * `source` whose natural_key equals the item's. Claimed items are left alone; items with no archived bytes yet
 * can't be replayed. Both are counted.
 */
registerAdminOp('reparse', async (c, payload, { now }) => {
  const kind = stringField(payload, 'kind');
  const source = stringField(payload, 'source');
  const version = `reparse-${now().toISOString()}`;
  const { rowCount } = await c.query(
    `UPDATE ops.work_items w
        SET status = 'pending', attempts = 0, version = $3,
            payload = w.payload || jsonb_build_object('force', true, 'sha256', s.current_sha256),
            run_after = NOW(), last_error = NULL, updated_at = NOW()
       FROM ops.source_files s
      WHERE w.kind = $1 AND s.source = $2 AND s.natural_key = w.natural_key
        AND s.current_sha256 IS NOT NULL AND w.status <> 'claimed'`,
    [kind, source, version]
  );
  const { rows } = await c.query<{ claimed: number; without_source: number }>(
    `SELECT count(*) FILTER (WHERE w.status = 'claimed')::int AS claimed,
            count(*) FILTER (WHERE s.current_sha256 IS NULL)::int AS without_source
       FROM ops.work_items w
       LEFT JOIN ops.source_files s ON s.source = $2 AND s.natural_key = w.natural_key
      WHERE w.kind = $1`,
    [kind, source]
  );
  return { kind, source, version, rearmed: rowCount ?? 0, skippedClaimed: rows[0].claimed, withoutSource: rows[0].without_source };
});

const QUALIFIED_TABLE = /^([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)$/;

/**
 * ANALYZE tables as dw_app (PostgreSQL 17's MAINTAIN privilege), with a 55 s statement timeout set in the
 * transaction (Hyperdrive allows SET only there). ANALYZE without the privilege only warns and skips the table, so
 * a warning fails the op instead of reporting success.
 */
export async function analyzeTables(c: Client, tables: unknown): Promise<{ analyzed: string[] }> {
  if (!Array.isArray(tables) || tables.length === 0 || !tables.every((t) => typeof t === 'string' && QUALIFIED_TABLE.test(t))) {
    throw new AdminInputError('analyze needs "tables": a non-empty list of schema.table names (lowercase)');
  }
  const warnings: string[] = [];
  const onNotice = (notice: { severity?: string; message?: string }) => {
    if (notice.severity === 'WARNING') warnings.push(notice.message ?? 'warning');
  };
  c.on('notice', onNotice);
  try {
    await inTransaction(c, async () => {
      await c.query("SET LOCAL statement_timeout = '55s'");
      for (const table of tables) {
        const [, schema, name] = QUALIFIED_TABLE.exec(table as string)!;
        await c.query(`ANALYZE "${schema}"."${name}"`);
      }
    });
  } finally {
    c.off('notice', onNotice);
  }
  if (warnings.length > 0) throw new Error(`ANALYZE did not complete: ${warnings.join('; ')}`);
  return { analyzed: tables as string[] };
}

registerAdminOp('analyze', (c, payload) => analyzeTables(c, payload.tables));

/**
 * Run the planner for one group now (Task 15 starts M2a with `replan congress`). A group with a running run is
 * left alone (`created: false`). An unknown group fails with the known groups in the error, before any run starts.
 */
registerAdminOp('replan', async (c, payload, { env, log }) => {
  const group = stringField(payload, 'group');
  const [result] = await runPlanner(c, cronDeps(env, log, `admin-${crypto.randomUUID()}`), registry, { groups: [group] });
  return result;
});

/**
 * Read-only: every count assertion of the group's latest finished run. `complete` is false for a row that never got
 * every chunk (the run ended mid-assert: a dead chunk, or abandoned).
 */
registerAdminOp('assertions', async (c, payload) => {
  const group = stringField(payload, 'group');
  const { rows: runs } = await c.query<{ run_id: string }>(
    `SELECT run_id, phase, status, error, started_at, finished_at FROM ops.ingest_runs
      WHERE source_group = $1 AND finished_at IS NOT NULL
      ORDER BY finished_at DESC LIMIT 1`,
    [group]
  );
  const run = runs[0] ?? null;
  if (!run) return { group, run: null, assertions: [] };
  const { rows: assertions } = await c.query(
    `SELECT check_name, scope, expected, actual, passed, ${ASSERTION_COMPLETE_SQL} AS complete, detail, created_at
       FROM ops.count_assertions a
      WHERE run_id = $1 ORDER BY check_name, scope`,
    [run.run_id]
  );
  return { group, run, assertions };
});
