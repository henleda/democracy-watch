import { env } from 'cloudflare:test';
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { guardRaw } from '../src/archive';
import { ASSERT_CHUNK_SIZE, readManifestChunk, sessionScopeEmptyIsOk } from '../src/assert';
import { runFinalizer } from '../src/finalizer';
import { runLaneTick, type Deps } from '../src/lanes';
import { runPlanner } from '../src/planner';
import { Registry } from '../src/registry';
import { getRun, putManifest } from '../src/runs';
import { connect, DB_TESTS, endClient, itName, testDeps } from './helpers';

/** A stream that hands out `text` in pieces of `size` bytes, so lines split across reads. */
function pieces(text: string, size: number): { stream: ReadableStream<Uint8Array>; cancelled: () => boolean } {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + size));
      offset += size;
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, cancelled: () => cancelled };
}

const keysText = (n: number) => Array.from({ length: n }, (_, i) => `k${String(i).padStart(5, '0')}`).join('\n') + '\n';

describe('assertion helpers', () => {
  it('reads one chunk of a manifest, lines split across reads, and stops reading after it', async () => {
    const all = keysText(23);
    const first = await readManifestChunk(pieces(all, 7).stream, 0, 10);
    expect(first).toEqual(Array.from({ length: 10 }, (_, i) => `k${String(i).padStart(5, '0')}`));
    const middle = pieces(all, 7);
    expect(await readManifestChunk(middle.stream, 1, 10)).toEqual(Array.from({ length: 10 }, (_, i) => `k${String(i + 10).padStart(5, '0')}`));
    expect(middle.cancelled()).toBe(true);
    expect(await readManifestChunk(pieces(all, 7).stream, 2, 10)).toEqual(['k00020', 'k00021', 'k00022']);
    // Without a trailing newline the last key still counts.
    expect(await readManifestChunk(pieces(all.trimEnd(), 5).stream, 2, 10)).toEqual(['k00020', 'k00021', 'k00022']);
    expect(await readManifestChunk(pieces(all, 3).stream, 3, 10)).toEqual([]);
  });

  it('an empty session scope is OK until February 15 of the session year', () => {
    expect(sessionScopeEmptyIsOk('house/120/1', new Date('2027-01-10T00:00:00Z'))).toBe(true);
    expect(sessionScopeEmptyIsOk('house/120/1', new Date('2027-02-16T00:00:00Z'))).toBe(false);
    expect(sessionScopeEmptyIsOk('senate/120/2', new Date('2028-01-10T00:00:00Z'))).toBe(true);
    expect(sessionScopeEmptyIsOk('senate/120/2', new Date('2028-02-16T00:00:00Z'))).toBe(false);
    // A scope with neither a session nor a bill type is never allowed to be empty.
    expect(sessionScopeEmptyIsOk('house/120/3', new Date('2027-01-10T00:00:00Z'))).toBe(false);
    expect(sessionScopeEmptyIsOk('members/120', new Date('2027-01-10T00:00:00Z'))).toBe(false);
  });

  it('an empty BILLSTATUS scope ({congress}/{type}) is OK until February 15 of the congress\'s first session year', () => {
    // A 404 on BILLSTATUS/120 is "zero so far" until 2027-02-15 (Architecture › rollover).
    for (const type of ['hr', 's', 'hjres', 'sjres', 'hconres', 'sconres', 'hres', 'sres']) {
      expect(sessionScopeEmptyIsOk(`120/${type}`, new Date('2027-01-10T00:00:00Z'))).toBe(true);
      expect(sessionScopeEmptyIsOk(`120/${type}`, new Date('2027-02-14T23:59:59Z'))).toBe(true);
      expect(sessionScopeEmptyIsOk(`120/${type}`, new Date('2027-02-15T00:00:00Z'))).toBe(false);
    }
    // Its second session year gives no new grace: the congress has had a year to produce bills.
    expect(sessionScopeEmptyIsOk('120/hr', new Date('2028-01-10T00:00:00Z'))).toBe(false);
    expect(sessionScopeEmptyIsOk('119/hr', new Date('2027-01-10T00:00:00Z'))).toBe(false);
    // Not a bill type.
    expect(sessionScopeEmptyIsOk('120/xx', new Date('2027-01-10T00:00:00Z'))).toBe(false);
    expect(sessionScopeEmptyIsOk('senate/120/hr', new Date('2027-01-10T00:00:00Z'))).toBe(false);
  });
});

describe.skipIf(!DB_TESTS)('key-set assertions against Postgres', () => {
  const kinds: string[] = [];
  const groups: string[] = [];
  const sources: string[] = [];
  const pools: string[] = [];
  let admin: Client;

  const newKind = (label: string) => {
    const kind = itName(label);
    kinds.push(kind);
    return kind;
  };
  const deps = (overrides: Partial<Deps> = {}) => testDeps({ raw: guardRaw(env), ...overrides });

  /**
   * A group whose 'list' phase stores a manifest of `keys` for `scope`, then the generic 'assert' phase. The check
   * finds a key when ops.source_files of `rowsSource` has it.
   */
  async function assertRun(keys: string[], scope: string, rowsSource: string, emptyIsOk?: (scope: string, at: Date) => boolean) {
    const group = itName('group');
    groups.push(group);
    const source = itName('source');
    sources.push(source, rowsSource);
    const registry = new Registry({ stepKind: newKind('step'), assertKind: newKind('assert') });
    registry.defineGroup({
      name: group,
      phases: [
        { name: 'list', enqueue: async (c, run, ctx) => void (await putManifest(c, ctx.deps, { runId: run.run_id, source, scope, keys })) },
        { name: 'assert' },
      ],
    });
    registry.registerCheck(group, {
      name: 'keys',
      source,
      keyQuery: `SELECT 1 FROM ops.source_files s WHERE s.source = '${rowsSource}' AND s.natural_key = k`,
      emptyIsOk,
    });
    const [{ runId }] = await runPlanner(admin, deps(), registry, { groups: [group] });
    return { registry, runId, group, source };
  }

  async function drain(registry: Registry) {
    const pool = itName('pool');
    pools.push(pool);
    await admin.query('INSERT INTO ops.drain_lanes (pool, lane) VALUES ($1, 1)', [pool]);
    return runLaneTick(admin, env, { pool, lanes: 1, reapKinds: kinds, handlersForLane: () => [registry.handler(registry.assertKind)] });
  }

  const assertion = async (runId: string) =>
    (await admin.query('SELECT check_name, scope, expected, actual, passed, detail FROM ops.count_assertions WHERE run_id = $1', [runId])).rows;

  beforeAll(async () => {
    admin = await connect();
  });

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      await admin.query('DELETE FROM ops.work_items WHERE kind = ANY($1)', [kinds]);
      await admin.query('DELETE FROM ops.ingest_runs WHERE source_group = ANY($1)', [groups]); // cascades
      await admin.query('DELETE FROM ops.source_files WHERE source = ANY($1)', [sources]);
      await admin.query('DELETE FROM ops.drain_lanes WHERE pool = ANY($1)', [pools]);
    } finally {
      await endClient(admin);
    }
  });

  it('a key-set check over 12,345 expected keys with 3 missing, across the 5,000-key chunks, reports exactly those 3', async () => {
    expect(ASSERT_CHUNK_SIZE).toBe(5_000);
    const keys = Array.from({ length: 12_345 }, (_, i) => `house/901/1/${String(i + 1).padStart(5, '0')}`);
    // One missing inside chunk 0, the first key of chunk 1 (index 5,000), and the very last key (chunk 2).
    const missing = [keys[1_234], keys[5_000], keys[12_344]];
    const rowsSource = itName('rows');
    const { registry, runId, group } = await assertRun(keys, 'house/901/1', rowsSource);
    await admin.query(
      `INSERT INTO ops.source_files (source, natural_key) SELECT $1, k FROM UNNEST($2::text[]) k`,
      [rowsSource, keys.filter((k) => !missing.includes(k))]
    );

    // 'list' has no items: the finalizer advances to 'assert', which enqueues one item per chunk.
    expect((await runFinalizer(admin, deps(), registry, { reapKinds: kinds })).runs).toEqual([
      { runId, group, phase: 'assert', outcome: 'waiting' },
    ]);
    const { rows: chunkItems } = await admin.query(
      'SELECT natural_key, payload FROM ops.work_items WHERE kind = $1 ORDER BY natural_key',
      [registry.assertKind]
    );
    expect(chunkItems.map((i) => i.payload)).toEqual([0, 1, 2].map((chunk) => ({ check: 'keys', scope: 'house/901/1', chunk })));

    expect(await drain(registry)).toMatchObject({ items: 3 });
    expect(await assertion(runId)).toEqual([{
      check_name: 'keys', scope: 'house/901/1', expected: '12345', actual: '12342', passed: false,
      detail: { missing, missing_count: 3, chunks: [0, 1, 2], total_chunks: 3, empty_ok: false },
    }]);

    // A chunk that runs again (re-armed by hand) is not counted twice.
    await admin.query(`UPDATE ops.work_items SET status = 'pending' WHERE kind = $1 AND payload->>'chunk' = '1'`, [registry.assertKind]);
    expect(await drain(registry)).toMatchObject({ items: 1 });
    expect(await assertion(runId)).toEqual([expect.objectContaining({ actual: '12342', detail: expect.objectContaining({ missing, missing_count: 3 }) })]);

    expect((await runFinalizer(admin, deps(), registry, { reapKinds: kinds })).runs).toEqual([
      { runId, group, phase: 'assert', outcome: 'failed' },
    ]);
    const run = (await getRun(admin, runId))!;
    expect(run.status).toBe('failed');
    expect(run.error).toContain('keys house/901/1: expected 12345, actual 12342');
  });

  it('a complete key set passes and the run finishes', async () => {
    const keys = Array.from({ length: 5_001 }, (_, i) => `k${i}`);
    const rowsSource = itName('rows');
    await admin.query(`INSERT INTO ops.source_files (source, natural_key) SELECT $1, k FROM UNNEST($2::text[]) k`, [rowsSource, keys]);
    const { registry, runId, group } = await assertRun(keys, 'all', rowsSource);
    await runFinalizer(admin, deps(), registry, { reapKinds: kinds });
    expect(await drain(registry)).toMatchObject({ items: 2 });
    expect(await assertion(runId)).toEqual([expect.objectContaining({ expected: '5001', actual: '5001', passed: true })]);
    expect((await runFinalizer(admin, deps(), registry, { reapKinds: kinds })).runs).toEqual([
      { runId, group, phase: 'done', outcome: 'finished' },
    ]);
  });

  it('an empty manifest fails unless emptyIsOk says "zero so far" is fine', async () => {
    const observe = async (observedAt: string, withRule: boolean) => {
      const { registry, runId, group } = await assertRun([], 'house/120/1', itName('rows'), withRule ? sessionScopeEmptyIsOk : undefined);
      // The manifest records when the source said "zero"; the grace is judged at that moment.
      await admin.query('UPDATE ops.source_manifests SET created_at = $2 WHERE run_id = $1', [runId, observedAt]);
      await runFinalizer(admin, deps(), registry, { reapKinds: kinds });
      expect(await drain(registry)).toMatchObject({ items: 1 });
      const [row] = await assertion(runId);
      const [outcome] = (await runFinalizer(admin, deps(), registry, { reapKinds: kinds })).runs;
      expect(outcome.group).toBe(group);
      return { passed: row.passed, expected: row.expected, outcome: outcome.outcome };
    };
    expect(await observe('2027-01-10T00:00:00Z', true)).toEqual({ passed: true, expected: '0', outcome: 'finished' });
    expect(await observe('2027-02-16T00:00:00Z', true)).toEqual({ passed: false, expected: '0', outcome: 'failed' });
    expect(await observe('2027-01-10T00:00:00Z', false)).toEqual({ passed: false, expected: '0', outcome: 'failed' });
  });

  it('a run that reaches its assert phase with no manifest at all fails instead of passing with nothing asserted', async () => {
    const plan = async (noManifests?: true) => {
      const group = itName('group');
      groups.push(group);
      const registry = new Registry({ stepKind: newKind('step'), assertKind: newKind('assert') });
      // 'list' forgets putManifest; a check is registered, so only the missing manifest can stop the run.
      registry.defineGroup({ name: group, noManifests, phases: [{ name: 'list' }, { name: 'assert' }] });
      registry.registerCheck(group, { name: 'keys', source: itName('source'), keyQuery: 'SELECT 1' });
      const [{ runId }] = await runPlanner(admin, deps(), registry, { groups: [group] });
      return { registry, runId, group };
    };
    const { registry, runId, group } = await plan();
    expect((await runFinalizer(admin, deps(), registry, { reapKinds: kinds })).runs).toEqual([
      { runId, group, phase: 'assert', outcome: 'failed' },
    ]);
    expect((await getRun(admin, runId))!.error).toBe(`no manifests recorded for run ${runId}; nothing to assert`);
    expect(await assertion(runId)).toEqual([]);

    // A group that declares it has no manifests opts out explicitly (no production group does).
    const optOut = await plan(true);
    expect((await runFinalizer(admin, deps(), optOut.registry, { reapKinds: kinds })).runs).toEqual([
      { runId: optOut.runId, group: optOut.group, phase: 'done', outcome: 'finished' },
    ]);
  });

  it('a check registered for the run\'s group that the run recorded no manifest for fails it, naming the check, unless optional', async () => {
    const plan = async (optional?: string) => {
      const group = itName('group');
      groups.push(group);
      const recorded = itName('recorded');
      const forgotten = itName('forgotten');
      sources.push(recorded, forgotten);
      const registry = new Registry({ stepKind: newKind('step'), assertKind: newKind('assert') });
      // 'list' records the manifest of one source and forgets the other's.
      registry.defineGroup({
        name: group,
        phases: [
          { name: 'list', enqueue: async (c, run, ctx) => void (await putManifest(c, ctx.deps, { runId: run.run_id, source: recorded, scope: 's', keys: ['a'] })) },
          { name: 'assert' },
        ],
      });
      registry.registerCheck(group, { name: recorded, source: recorded, keyQuery: 'SELECT 1' });
      registry.registerCheck(group, { name: forgotten, source: forgotten, keyQuery: 'SELECT 1', optional });
      // A check of another group is not this run's business.
      registry.registerCheck(itName('other-group'), { name: itName('other'), source: itName('other'), keyQuery: 'SELECT 1' });
      const [{ runId }] = await runPlanner(admin, deps(), registry, { groups: [group] });
      return { registry, runId, group, forgotten };
    };
    const required = await plan();
    expect((await runFinalizer(admin, deps(), required.registry, { reapKinds: kinds })).runs).toEqual([
      { runId: required.runId, group: required.group, phase: 'assert', outcome: 'failed' },
    ]);
    expect((await getRun(admin, required.runId))!.error).toBe(
      `run ${required.runId} recorded no manifest for registered check(s) ${required.forgotten} (source ${required.forgotten}); nothing would assert them`
    );
    expect(await assertion(required.runId)).toEqual([]);

    // Marked optional, with its reason: the run is judged on the checks it did record.
    const optional = await plan('only some runs list it (test)');
    await runFinalizer(admin, deps(), optional.registry, { reapKinds: kinds });
    expect(await drain(optional.registry)).toMatchObject({ items: 1 });
    expect((await runFinalizer(admin, deps(), optional.registry, { reapKinds: kinds })).runs).toEqual([
      { runId: optional.runId, group: optional.group, phase: 'done', outcome: 'finished' },
    ]);
  });

  it('a manifest whose source has no registered check fails the run at the assert phase', async () => {
    const group = itName('group');
    groups.push(group);
    const source = itName('source');
    sources.push(source);
    const registry = new Registry({ stepKind: newKind('step'), assertKind: newKind('assert') });
    registry.defineGroup({
      name: group,
      phases: [
        { name: 'list', enqueue: async (c, run, ctx) => void (await putManifest(c, ctx.deps, { runId: run.run_id, source, scope: 's', keys: ['a'] })) },
        { name: 'assert' },
      ],
    });
    const [{ runId }] = await runPlanner(admin, deps(), registry, { groups: [group] });
    expect((await runFinalizer(admin, deps(), registry, { reapKinds: kinds })).runs).toEqual([
      { runId, group, phase: 'assert', outcome: 'failed' },
    ]);
    expect((await getRun(admin, runId))!.error).toContain(`no assertion check is registered for source ${source}`);
  });
});
