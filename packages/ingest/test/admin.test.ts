import { env, introspectWorkflowInstance } from 'cloudflare:test';
import { enqueue, succeedMany, type WorkItem } from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminOpNames, analyzeTables, type AdminPayload, type AdminResult } from '../src/admin';
import { archiveBytes, readArchived, updateSourceFile } from '../src/archive';
import { inTransaction } from '../src/db';
import { checks, fetchSource } from '../src/fetch';
import { runLaneTick, type KindHandler } from '../src/lanes';
import roll010 from './fixtures/clerk.house.gov/evs/2025/roll010.xml?raw';
import { connect, DB_TESTS, endClient, fixtureServer, itName } from './helpers';

/** Run one admin op through the real Workflow binding and return its output. */
async function trigger(params: AdminPayload): Promise<AdminResult> {
  const id = crypto.randomUUID();
  await using instance = await introspectWorkflowInstance(env.ADMIN_WF, id);
  await env.ADMIN_WF.create({ id, params });
  await instance.waitForStatus('complete');
  return (await instance.getOutput()) as AdminResult;
}

/** Run one admin op that must fail, and return the instance's error. */
async function triggerFailing(params: AdminPayload): Promise<{ name: string; message: string }> {
  const id = crypto.randomUUID();
  await using instance = await introspectWorkflowInstance(env.ADMIN_WF, id);
  await env.ADMIN_WF.create({ id, params });
  await instance.waitForStatus('errored');
  return instance.getError();
}

describe('IngestAdmin without a database', () => {
  it('registers the ops whose dependencies exist; fec-reload and rebuild come later', () => {
    expect(adminOpNames()).toEqual(['analyze', 'assertions', 'dead', 'redrive', 'reparse', 'replan', 'stats']);
  });

  it('fails an unknown op with a clear error naming the known ones', async () => {
    // An op name no task will ever register.
    const error = await triggerFailing({ op: 'no-such-op', group: 'congress' });
    expect(error.message).toContain('unknown admin op "no-such-op"');
    expect(error.message).toContain('known ops: analyze, assertions, dead, redrive, reparse, replan, stats');
  });

  it('analyze sets a 55 s statement timeout inside its transaction and quotes each table', async () => {
    const sent: string[] = [];
    const fake = {
      query: async (sql: string) => (sent.push(sql), { rows: [], rowCount: 0 }),
      on: () => fake,
      off: () => fake,
    } as unknown as Client;
    expect(await analyzeTables(fake, ['finance.fec_indiv', 'finance.fec_pas2'])).toEqual({
      analyzed: ['finance.fec_indiv', 'finance.fec_pas2'],
    });
    expect(sent).toEqual([
      'BEGIN',
      "SET LOCAL statement_timeout = '55s'",
      'ANALYZE "finance"."fec_indiv"',
      'ANALYZE "finance"."fec_pas2"',
      'COMMIT',
    ]);
  });

  it('analyze refuses anything but schema.table names', async () => {
    const fake = { query: vi.fn(), on: vi.fn(), off: vi.fn() } as unknown as Client;
    for (const tables of [undefined, [], ['fec_indiv'], ['finance.fec_indiv; DROP TABLE x'], ['Finance.Fec'], [1]]) {
      await expect(analyzeTables(fake, tables), JSON.stringify(tables)).rejects.toThrow(/schema\.table/);
    }
    expect(fake.query).not.toHaveBeenCalled();
  });
});

describe.skipIf(!DB_TESTS)('IngestAdmin against Postgres', () => {
  const kinds: string[] = [];
  const sources: string[] = [];
  const pools: string[] = [];
  const groups: string[] = [];
  const shas: string[] = [];
  let admin: Client;
  const newKind = (label: string) => {
    const kind = itName(label);
    kinds.push(kind);
    return kind;
  };

  beforeAll(async () => {
    admin = await connect();
  });

  beforeEach(() => {
    // The loop and the ledger log every batch and failure; tests that read the logs spy on them again.
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      await admin.query('DELETE FROM ops.work_items WHERE kind = ANY($1)', [kinds]);
      await admin.query('DELETE FROM ops.fetch_log WHERE kind = ANY($1)', [kinds]);
      await admin.query('DELETE FROM ops.source_files WHERE source = ANY($1)', [sources]);
      await admin.query('DELETE FROM ops.raw_objects WHERE sha256 = ANY($1)', [shas]);
      await admin.query('DELETE FROM ops.drain_lanes WHERE pool = ANY($1)', [pools]);
      await admin.query('DELETE FROM ops.ingest_runs WHERE source_group = ANY($1)', [groups]); // cascades
    } finally {
      await endClient(admin);
    }
  });

  /** A dead item of a fresh kind. */
  async function deadItem(label: string): Promise<string> {
    const kind = newKind(label);
    await enqueue(admin, kind, 'poison', {}, { maxAttempts: 1 });
    await admin.query(`UPDATE ops.work_items SET status = 'dead', attempts = 1, last_error = 'boom' WHERE kind = $1`, [kind]);
    return kind;
  }

  it('stats reports the queue per kind, the latest run of each group and its failed assertions', async () => {
    const kind = await deadItem('stats');
    const group = itName('group');
    groups.push(group);
    await admin.query(`INSERT INTO ops.ingest_runs (source_group, phase, status, started_at, finished_at)
                       VALUES ($1, 'done', 'succeeded', NOW() - INTERVAL '2 days', NOW() - INTERVAL '2 days')`, [group]);
    const { rows: [latest] } = await admin.query<{ run_id: string }>(
      `INSERT INTO ops.ingest_runs (source_group, phase, status, finished_at) VALUES ($1, 'assert', 'failed', NOW()) RETURNING run_id`,
      [group]
    );
    await admin.query(
      `INSERT INTO ops.count_assertions (run_id, check_name, scope, expected, actual, passed)
       VALUES ($1, 'keys', 'a', 10, 9, false), ($1, 'keys', 'b', 5, 5, true)`,
      [latest.run_id]
    );
    // Key-set rows: one with every chunk in and a key missing (a failure), one still waiting for 2 of 3 chunks,
    // and one with no chunks array at all (still in progress, never invisible).
    const keySet = (chunks: number[], missing: string[]) =>
      JSON.stringify({ missing, missing_count: missing.length, chunks, total_chunks: 3, empty_ok: false });
    await admin.query(
      `INSERT INTO ops.count_assertions (run_id, check_name, scope, expected, actual, passed, detail)
       VALUES ($1, 'keys', 'c', 12345, 12344, false, $2::jsonb), ($1, 'keys', 'd', 12345, 5000, false, $3::jsonb),
              ($1, 'keys', 'e', 9000, 0, false, '{"total_chunks": 2}'::jsonb)`,
      [latest.run_id, keySet([0, 1, 2], ['x']), keySet([0], [])]
    );

    const output = await trigger({ op: 'stats', kind });
    expect(output.queue).toEqual([expect.objectContaining({ kind, pending: 0, dead: 1 })]);
    const runs = output.runs as Array<Record<string, unknown>>;
    expect(runs.filter((r) => r.source_group === group)).toEqual([
      expect.objectContaining({ run_id: latest.run_id, status: 'failed', phase: 'assert' }),
    ]);
    const failed = output.failedAssertions as Array<Record<string, unknown>>;
    // A row still waiting for chunks is not a failure; it is listed apart.
    expect(failed.filter((a) => a.source_group === group)).toEqual([
      expect.objectContaining({ run_id: latest.run_id, check_name: 'keys', scope: 'a', expected: '10', actual: '9' }),
      expect.objectContaining({ run_id: latest.run_id, check_name: 'keys', scope: 'c', expected: '12345', actual: '12344' }),
    ]);
    const inProgress = output.assertionsInProgress as Array<Record<string, unknown>>;
    expect(inProgress.filter((a) => a.source_group === group)).toEqual([
      { source_group: group, run_id: latest.run_id, check_name: 'keys', scope: 'd', chunks_done: 1, total_chunks: 3 },
      { source_group: group, run_id: latest.run_id, check_name: 'keys', scope: 'e', chunks_done: 0, total_chunks: 2 },
    ]);
  });

  it('dead lists dead items, and redrive puts them back to pending', async () => {
    const kind = await deadItem('redrive');
    const dead = await trigger({ op: 'dead', kind });
    expect(dead.items).toEqual([expect.objectContaining({ kind, natural_key: 'poison', status: 'dead', last_error: 'boom' })]);

    expect(await trigger({ op: 'redrive', kind })).toEqual({ kind, redriven: 1 });
    const { rows } = await admin.query('SELECT status, max_attempts FROM ops.work_items WHERE kind = $1', [kind]);
    expect(rows).toEqual([{ status: 'pending', max_attempts: 6 }]);
  });

  it('replan of an unknown group fails with the known groups in the error, and starts no run', async () => {
    const group = itName('group');
    const error = await triggerFailing({ op: 'replan', group });
    expect(error.message).toContain(`unknown group "${group}"; known groups: congress`);
    const { rows } = await admin.query('SELECT count(*)::int AS n FROM ops.ingest_runs WHERE source_group = $1', [group]);
    expect(rows[0].n).toBe(0);
    expect((await triggerFailing({ op: 'replan' })).message).toContain('replan needs a non-empty string "group"');
  });

  it('redrive without a kind fails with what to send', async () => {
    expect((await triggerFailing({ op: 'redrive' })).message).toContain('redrive needs a non-empty string "kind"');
  });

  it('assertions returns every assertion of the latest finished run of the group (read-only)', async () => {
    const group = itName('group');
    groups.push(group);
    expect(await trigger({ op: 'assertions', group })).toEqual({ group, run: null, assertions: [] });

    const { rows: [finished] } = await admin.query<{ run_id: string }>(
      `INSERT INTO ops.ingest_runs (source_group, phase, status, finished_at) VALUES ($1, 'done', 'succeeded', NOW()) RETURNING run_id`,
      [group]
    );
    await admin.query(`INSERT INTO ops.ingest_runs (source_group, phase) VALUES ($1, 'members')`, [group]); // running
    await admin.query(
      `INSERT INTO ops.count_assertions (run_id, check_name, scope, expected, actual, passed, detail)
       VALUES ($1, 'keys', 'house/901/1', 3, 3, true, NULL), ($1, 'count', 'house/901/1', 3, 2, false, '{"missing":["x"]}')`,
      [finished.run_id]
    );
    const output = await trigger({ op: 'assertions', group });
    expect(output.run).toMatchObject({ run_id: finished.run_id, status: 'succeeded' });
    expect(output.assertions).toEqual([
      expect.objectContaining({ check_name: 'count', scope: 'house/901/1', passed: false, complete: true, detail: { missing: ['x'] } }),
      expect.objectContaining({ check_name: 'keys', scope: 'house/901/1', passed: true, complete: true }),
    ]);
    // A run that ended mid-assert (a dead chunk, abandoned) shows which rows never got every chunk.
    await admin.query(
      `INSERT INTO ops.count_assertions (run_id, check_name, scope, expected, actual, passed, detail)
       VALUES ($1, 'keys', 'house/901/2', 9000, 5000, false, '{"missing":[],"missing_count":0,"chunks":[0],"total_chunks":2,"empty_ok":false}'),
              ($1, 'keys', 'house/901/3', 9000, 0, false, '{"total_chunks":2}')`,
      [finished.run_id]
    );
    expect((await trigger({ op: 'assertions', group })).assertions).toEqual(expect.arrayContaining([
      expect.objectContaining({ check_name: 'keys', scope: 'house/901/2', passed: false, complete: false }),
      expect.objectContaining({ check_name: 'keys', scope: 'house/901/3', passed: false, complete: false }),
    ]));
  });

  it('analyze as dw_app fails loudly when ANALYZE would only warn and skip (no MAINTAIN privilege)', async () => {
    const error = await triggerFailing({ op: 'analyze', tables: ['ops.work_items'] });
    expect(error.message).toContain('ANALYZE did not complete');
    expect(error.message).toContain('permission denied');
  });

  it('a reparse item whose sha and parser_version are unchanged still rewrites its rows, with no upstream request', async () => {
    const kind = newKind('reparse');
    const source = itName('source');
    const rowsSource = itName('rows');
    const pool = itName('pool');
    sources.push(source, rowsSource);
    pools.push(pool);
    await admin.query(`INSERT INTO ops.drain_lanes (pool, lane) VALUES ($1, 1)`, [pool]);
    const url = 'https://clerk.house.gov/evs/2025/roll010.xml';
    // The real roll with a unique trailing comment (a mechanical change), so its sha256 is this run's alone.
    const body = `${roll010}\n<!-- ${crypto.randomUUID()} -->\n`;
    const PARSER_VERSION = 1;

    // The common path of every item: fetch (or, forced, read R2), archive, skip rule 2 unless forced, then one
    // transaction for the data rows (here: one ops.source_files row of `rowsSource` per item), the source file
    // and succeedMany.
    const h: KindHandler = {
      kind, group: 'it', phase: 'it', bucket: null, batch: 5, leaseSeconds: 60,
      async process(items: WorkItem[], c, deps) {
        for (const item of items) {
          const payload = item.payload as { force?: boolean; sha256?: string };
          let sha256: string;
          if (payload.force) {
            await readArchived(deps, c, payload.sha256!);
            sha256 = payload.sha256!;
          } else {
            const res = await fetchSource(deps, c, { url, bucket: null, kind, naturalKey: item.natural_key, check: checks.house });
            const archived = await archiveBytes(deps, c, {
              bytes: res.bytes!, url, contentType: res.headers.get('content-type'), etag: null, lastModified: null,
              source, naturalKey: item.natural_key, parserVersion: PARSER_VERSION,
            });
            sha256 = archived.sha256;
            if (archived.unchanged) {
              await inTransaction(c, async () => void (await succeedMany(c, [item.id], deps.workerId)));
              continue;
            }
          }
          await inTransaction(c, async () => {
            await c.query(
              `INSERT INTO ops.source_files (source, natural_key, checked_at) VALUES ($1, $2, clock_timestamp())
               ON CONFLICT (source, natural_key) DO UPDATE SET checked_at = clock_timestamp()`,
              [rowsSource, item.natural_key]
            );
            await updateSourceFile(c, { source, naturalKey: item.natural_key, sha256, upstreamVersion: item.version, parserVersion: PARSER_VERSION });
            expect(await succeedMany(c, [item.id], deps.workerId)).toBe(1);
          });
        }
      },
    };
    const tick = async (fetchImpl: typeof fetch) => {
      const c = await connect();
      try {
        return await runLaneTick(c, env, { pool, lanes: 1, handlersForLane: () => [h], fetch: fetchImpl, reapKinds: [kind] });
      } finally {
        await endClient(c);
      }
    };
    const rowWritten = async () =>
      (await admin.query<{ checked_at: Date }>('SELECT checked_at FROM ops.source_files WHERE source = $1', [rowsSource])).rows[0]?.checked_at;

    // First pass: fetched once, archived, rows written.
    await enqueue(admin, kind, 'house/119/1/10');
    const upstream = fixtureServer({ [url]: () => new Response(body, { headers: { 'content-type': 'application/xml' } }) });
    await tick(upstream.fetch);
    expect(upstream.counts.get(url)).toBe(1);
    const firstWrite = await rowWritten();
    expect(firstWrite).toBeInstanceOf(Date);
    const { rows: [file] } = await admin.query<{ current_sha256: string }>(
      'SELECT current_sha256 FROM ops.source_files WHERE source = $1',
      [source]
    );
    shas.push(file.current_sha256);

    // Without force, the same bytes would be skipped: skip rule 2.
    await admin.query(`UPDATE ops.work_items SET status = 'pending', run_after = NOW() WHERE kind = $1`, [kind]);
    await tick(upstream.fetch);
    expect(upstream.counts.get(url)).toBe(2);
    expect(await rowWritten()).toEqual(firstWrite);

    // reparse re-arms the item to replay from R2.
    const output = await trigger({ op: 'reparse', kind, source });
    expect(output).toMatchObject({ kind, source, rearmed: 1, skippedClaimed: 0, withoutSource: 0 });
    expect(output.version).toMatch(/^reparse-\d{4}-\d\d-\d\dT/);
    const { rows: [armed] } = await admin.query(
      'SELECT status, attempts, version, payload FROM ops.work_items WHERE kind = $1',
      [kind]
    );
    expect(armed).toEqual({ status: 'pending', attempts: 0, version: output.version, payload: { force: true, sha256: file.current_sha256 } });

    // The replay: no upstream request at all, and the rows are rewritten although sha and parser_version match.
    const offline = fixtureServer({});
    await tick(offline.fetch);
    expect(offline.total()).toBe(0);
    const rewritten = await rowWritten();
    expect(rewritten.getTime()).toBeGreaterThan(firstWrite.getTime());
    const { rows: [done] } = await admin.query('SELECT status FROM ops.work_items WHERE kind = $1', [kind]);
    expect(done).toEqual({ status: 'succeeded' });
  });
});
