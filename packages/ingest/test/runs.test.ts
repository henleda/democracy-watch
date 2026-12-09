import { env } from 'cloudflare:test';
import { succeedMany, upsertWork } from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { guardRaw } from '../src/archive';
import { inTransaction } from '../src/db';
import { checks } from '../src/fetch';
import { runFinalizer } from '../src/finalizer';
import { runLaneTick, type Deps, type KindHandler } from '../src/lanes';
import { enqueuePhase, fetchIndex, runPlanner, storedBody } from '../src/planner';
import { Registry, UnknownGroupError, type GroupDef } from '../src/registry';
import { abandonStaleRuns, getRun, manifestKey, putManifest, startRun, type Run } from '../src/runs';
import voteMenu from './fixtures/www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_119_2.xml?raw';
import { connect, DB_TESTS, endClient, fixtureServer, itName, testDeps, withEnv } from './helpers';

describe.skipIf(!DB_TESTS)('runs, phases, the planner and the finalizer against Postgres', () => {
  const kinds: string[] = [];
  const groups: string[] = [];
  const sources: string[] = [];
  const pools: string[] = [];
  const shas: string[] = [];
  let admin: Client;

  const newKind = (label: string) => {
    const kind = itName(label);
    kinds.push(kind);
    return kind;
  };
  const newGroup = () => {
    const group = itName('group');
    groups.push(group);
    return group;
  };
  const newSource = () => {
    const source = itName('source');
    sources.push(source);
    return source;
  };
  const newRegistry = () => new Registry({ stepKind: newKind('step'), assertKind: newKind('assert') });
  const handler = (kind: string, group: string, phase: string, process?: KindHandler['process']): KindHandler => ({
    kind, group, phase, bucket: null, batch: 10, leaseSeconds: 60,
    process: process ?? (async (items, c, deps) => {
      await inTransaction(c, async () => {
        expect(await succeedMany(c, items.map((i) => i.id), deps.workerId)).toBe(items.length);
      });
    }),
  });
  /** An enqueue step arming `keys` of `kind` for the run (version = the run, so a repeat in the same run is a no-op). */
  const arm = (kind: string, keys: string[]) => async (c: Client, run: Run) => {
    await upsertWork(c, kind, keys.map((k) => ({ naturalKey: k, version: run.run_id })), { runId: run.run_id, maxAttempts: 1 });
  };
  const items = async (kind: string) =>
    (
      await admin.query<{ natural_key: string; status: string; run_id: string }>(
        'SELECT natural_key, status, run_id FROM ops.work_items WHERE kind = $1 ORDER BY natural_key',
        [kind]
      )
    ).rows;
  const setStatus = (kind: string, status: string, keys?: string[]) =>
    admin.query(
      `UPDATE ops.work_items SET status = $2, last_error = CASE WHEN $2 = 'dead' THEN 'boom' END
        WHERE kind = $1 AND ($3::text[] IS NULL OR natural_key = ANY($3))`,
      [kind, status, keys ?? null]
    );
  const deps = (overrides: Partial<Deps> = {}) => testDeps({ raw: guardRaw(env), ...overrides });
  const finalize = (registry: Registry, d: Deps = deps()) =>
    runFinalizer(admin, d, registry, { reapKinds: kinds });
  const runOf = async (runId: string) => (await getRun(admin, runId))!;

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
      await admin.query('DELETE FROM ops.fetch_log WHERE kind = ANY($1)', [kinds]);
      await admin.query('DELETE FROM ops.ingest_runs WHERE source_group = ANY($1)', [groups]); // cascades
      await admin.query('DELETE FROM ops.source_files WHERE source = ANY($1)', [sources]);
      await admin.query('DELETE FROM ops.raw_objects WHERE sha256 = ANY($1)', [shas]);
      await admin.query('DELETE FROM ops.drain_lanes WHERE pool = ANY($1)', [pools]);
    } finally {
      await endClient(admin);
    }
  });

  it('a run cannot start twice for one group', async () => {
    const group = newGroup();
    const first = await startRun(admin, group, 'members', { congresses: [901] });
    const second = await startRun(admin, group, 'members', { congresses: [902] });
    expect(first.created).toBe(true);
    expect(second).toEqual({ created: false, run: expect.objectContaining({ run_id: first.run.run_id, config: { congresses: [901] } }) });
    const { rows } = await admin.query('SELECT count(*)::int AS n FROM ops.ingest_runs WHERE source_group = $1', [group]);
    expect(rows[0].n).toBe(1);

    // The planner leaves a running run alone: no second run and no second enqueue.
    const registry = newRegistry();
    const kind = newKind('members');
    const enqueue = vi.fn(arm(kind, ['a']));
    registry.defineGroup({ name: group, phases: [{ name: 'members', enqueue }] });
    registry.registerKind(handler(kind, group, 'members'));
    expect(await runPlanner(admin, deps(), registry)).toEqual([
      { group, runId: first.run.run_id, created: false, phase: 'members' },
    ]);
    expect(enqueue).not.toHaveBeenCalled();
    expect(await items(kind)).toEqual([]);
  });

  it('the planner enqueues only the current phase; the finalizer advances only when the phase has succeeded', async () => {
    const group = newGroup();
    const registry = newRegistry();
    const kindA = newKind('a');
    const kindB = newKind('b');
    registry.defineGroup({
      name: group,
      config: (now) => ({ plannedAt: now.toISOString() }),
      phases: [
        { name: 'members', enqueue: arm(kindA, ['a1', 'a2', 'a3']) },
        { name: 'votes', enqueue: arm(kindB, ['b1', 'b2']) },
      ],
    });
    registry.registerKind(handler(kindA, group, 'members'));
    registry.registerKind(handler(kindB, group, 'votes'));

    const now = new Date('2027-01-03T08:15:00Z');
    const [planned] = await runPlanner(admin, deps({ now: () => now }), registry, { groups: [group] });
    expect(planned).toMatchObject({ group, created: true, phase: 'members' });
    const runId = planned.runId;
    expect((await runOf(runId)).config).toEqual({ plannedAt: now.toISOString(), enqueued_phase: 'members' });
    expect(await items(kindA)).toEqual(['a1', 'a2', 'a3'].map((k) => ({ natural_key: k, status: 'pending', run_id: runId })));
    expect(await items(kindB)).toEqual([]); // votes never race the members they depend on

    // One item pending, one claimed: no advance.
    await setStatus(kindA, 'succeeded', ['a1']);
    await setStatus(kindA, 'claimed', ['a2']);
    expect((await finalize(registry)).runs).toEqual([{ runId, group, phase: 'members', outcome: 'waiting' }]);
    // Only the claimed one left: still no advance.
    await setStatus(kindA, 'succeeded', ['a3']);
    await finalize(registry);
    expect((await runOf(runId)).phase).toBe('members');
    expect(await items(kindB)).toEqual([]);

    await setStatus(kindA, 'succeeded', ['a2']);
    expect((await finalize(registry)).runs).toEqual([{ runId, group, phase: 'votes', outcome: 'waiting' }]);
    expect(await runOf(runId)).toMatchObject({ phase: 'votes', status: 'running', config: { enqueued_phase: 'votes' } });
    expect((await items(kindB)).map((i) => i.natural_key)).toEqual(['b1', 'b2']);

    // A finalizer that runs again changes nothing: the enqueue ran once on the advance.
    await finalize(registry);
    expect((await items(kindB)).map((i) => i.status)).toEqual(['pending', 'pending']);

    await setStatus(kindB, 'succeeded');
    expect((await finalize(registry)).runs).toEqual([{ runId, group, phase: 'done', outcome: 'finished' }]);
    expect(await runOf(runId)).toMatchObject({ phase: 'done', status: 'succeeded', finished_at: expect.any(Date) });
  });

  it('a dead item fails the run and names the item', async () => {
    const group = newGroup();
    const registry = newRegistry();
    const kind = newKind('votes');
    registry.defineGroup({ name: group, phases: [{ name: 'votes', enqueue: arm(kind, ['house/901/1/7', 'house/901/1/8']) }] });
    registry.registerKind(handler(kind, group, 'votes'));
    const [{ runId }] = await runPlanner(admin, deps(), registry, { groups: [group] });

    await setStatus(kind, 'dead', ['house/901/1/8']);
    expect((await finalize(registry)).runs).toEqual([{ runId, group, phase: 'votes', outcome: 'failed' }]);
    const run = await runOf(runId);
    expect(run).toMatchObject({ status: 'failed', phase: 'votes', finished_at: expect.any(Date) });
    expect(run.error).toContain(`${kind} house/901/1/8`);
    expect(run.error).not.toContain('house/901/1/7');
    // Its items persist; a failed run is no longer finalized.
    expect((await items(kind)).length).toBe(2);
    expect((await finalize(registry)).runs).toEqual([]);
  });

  it('a phase whose enqueue failed is enqueued again by the next finalizer before it can advance', async () => {
    const group = newGroup();
    const registry = newRegistry();
    const kind = newKind('members');
    let calls = 0;
    registry.defineGroup({
      name: group,
      phases: [{
        name: 'members',
        enqueue: async (c, run) => {
          if (++calls === 1) throw new Error('upstream down');
          await arm(kind, ['m1'])(c, run);
        },
      }],
    });
    registry.registerKind(handler(kind, group, 'members'));
    await expect(runPlanner(admin, deps(), registry, { groups: [group] })).rejects.toThrow(/planner failed for 1 group/);
    const { rows: [{ run_id: runId }] } = await admin.query('SELECT run_id FROM ops.ingest_runs WHERE source_group = $1', [group]);
    expect((await runOf(runId)).config).toEqual({}); // not marked enqueued

    // Without the retry the empty phase would pass as "every item succeeded" and the run would finish.
    expect((await finalize(registry)).runs).toEqual([{ runId, group, phase: 'members', outcome: 'waiting' }]);
    expect(await items(kind)).toEqual([{ natural_key: 'm1', status: 'pending', run_id: runId }]);
    expect(calls).toBe(2);
  });

  it('a single-statement phase runs as one phase.step item keyed {run_id}/{phase}', async () => {
    const group = newGroup();
    const registry = newRegistry();
    const source = newSource();
    registry.defineGroup({
      name: group,
      phases: [
        { name: 'members' },
        {
          name: 'link',
          step: async (c, run) => {
            await c.query(
              `INSERT INTO ops.source_files (source, natural_key, upstream_version) VALUES ($1, 'linked', $2)`,
              [source, run.run_id]
            );
          },
        },
      ],
    });
    const [{ runId }] = await runPlanner(admin, deps(), registry, { groups: [group] });
    expect((await finalize(registry)).runs).toEqual([{ runId, group, phase: 'link', outcome: 'waiting' }]);
    expect(await items(registry.stepKind)).toEqual([{ natural_key: `${runId}/link`, status: 'pending', run_id: runId }]);

    const pool = itName('pool');
    pools.push(pool);
    await admin.query('INSERT INTO ops.drain_lanes (pool, lane) VALUES ($1, 1)', [pool]);
    const tick = await runLaneTick(admin, env, {
      pool, lanes: 1, reapKinds: kinds,
      handlersForLane: () => [registry.handler(registry.stepKind)],
    });
    expect(tick).toMatchObject({ batches: 1, items: 1 });
    expect(await items(registry.stepKind)).toEqual([{ natural_key: `${runId}/link`, status: 'succeeded', run_id: runId }]);
    const { rows } = await admin.query('SELECT upstream_version FROM ops.source_files WHERE source = $1', [source]);
    expect(rows).toEqual([{ upstream_version: runId }]);

    expect((await finalize(registry)).runs).toEqual([{ runId, group, phase: 'done', outcome: 'finished' }]);
  });

  it('a 304 on an index still yields a manifest of N keys, read from the stored body', async () => {
    const group = newGroup();
    const source = newSource();
    const listKind = newKind('menu');
    const url = 'https://www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_119_2.xml';
    // The real menu (299 votes) with a unique trailing comment (a mechanical change), so its sha256 is this run's.
    const body = `${voteMenu}\n<!-- ${crypto.randomUUID()} -->\n`;
    const etag = `"${crypto.randomUUID()}"`;
    const server = fixtureServer({
      [url]: (req) =>
        req.headers.get('if-none-match') === etag
          ? new Response(null, { status: 304, headers: { etag } })
          : new Response(body, { status: 200, headers: { etag, 'last-modified': 'Wed, 09 Dec 2026 18:50:12 GMT', 'content-type': 'text/xml' } }),
    });
    const registry = newRegistry();
    const statuses: string[] = [];
    registry.defineGroup({
      name: group,
      phases: [{
        name: 'menus',
        enqueue: async (c, run, { deps: d }) => {
          const index = await fetchIndex(d, c, {
            url, bucket: null, kind: listKind, source, naturalKey: 'senate/119/2', runId: run.run_id, check: checks.senate,
          });
          if (index.status === 'missing') throw new Error('menu missing');
          statuses.push(index.status);
          shas.push(index.sha256);
          const text = new TextDecoder().decode(index.bytes);
          const keys = [...text.matchAll(/<vote_number>(\d+)<\/vote_number>/g)].map((m) => `senate/119/2/${Number(m[1])}`);
          await putManifest(c, d, { runId: run.run_id, source, scope: 'senate/119/2', keys, rawSha256: index.sha256 });
        },
      }],
    });

    const d = deps({ fetch: server.fetch });
    const [first] = await runPlanner(admin, d, registry, { groups: [group] });
    await finalize(registry, d);
    expect((await runOf(first.runId)).status).toBe('succeeded');
    const [second] = await runPlanner(admin, d, registry, { groups: [group] });
    expect(second.created).toBe(true);

    expect(statuses).toEqual(['ok', 'not-modified']);
    expect(server.counts.get(url)).toBe(2);
    expect(new Headers(server.inits[1].headers).get('if-none-match')).toBe(etag);
    for (const runId of [first.runId, second.runId]) {
      const { rows } = await admin.query(
        'SELECT expected_count, keys_r2_key, raw_sha256 FROM ops.source_manifests WHERE run_id = $1',
        [runId]
      );
      expect(rows).toEqual([{ expected_count: '299', keys_r2_key: manifestKey(source, 'senate/119/2', runId), raw_sha256: shas.at(-1) }]);
      const text = await (await env.RAW.get(rows[0].keys_r2_key))!.text();
      const lines = text.split('\n').filter(Boolean);
      expect(lines.length).toBe(299);
      expect(lines).toEqual([...lines].sort());
      expect(lines).toContain('senate/119/2/1');
      expect(lines).toContain('senate/119/2/299');
    }
    // An index item that wasn't re-armed is read back the same way.
    const stored = await storedBody(d, admin, source, 'senate/119/2');
    expect(stored?.sha256).toBe(shas.at(-1));
    expect(new TextDecoder().decode(stored!.bytes)).toBe(body);
    expect(await storedBody(d, admin, source, 'senate/119/1')).toBeNull();
  });

  it('putManifest sorts and de-duplicates the keys and refuses a key with a newline', async () => {
    const group = newGroup();
    const source = newSource();
    const { run } = await startRun(admin, group, 'menus', {});
    const result = await putManifest(admin, deps(), { runId: run.run_id, source, scope: 'x/901/1', keys: ['b', 'a', 'c', 'a'] });
    expect(result).toEqual({ expectedCount: 3, keysR2Key: `manifest/${source}/x/901/1/${run.run_id}.txt` });
    expect(await (await env.RAW.get(result.keysR2Key))!.text()).toBe('a\nb\nc\n');
    await expect(putManifest(admin, deps(), { runId: run.run_id, source, scope: 'x/901/1', keys: ['a\nb'] })).rejects.toThrow(/newline/);
  });

  it('writes the rebuild index when a run finishes, and not when INGEST_OFFLINE is set', async () => {
    const source = newSource();
    const sha = crypto.randomUUID().replace(/-/g, '').padEnd(64, '0');
    shas.push(sha);
    await admin.query(
      `INSERT INTO ops.raw_objects (sha256, r2_key, bytes, url) VALUES ($1, 'raw/x', 1, 'https://example.invalid/')`,
      [sha]
    );
    await admin.query(
      `INSERT INTO ops.source_files (source, natural_key, current_sha256, parser_version)
       VALUES ($1, 'house/901/1/2', $2, 3), ($1, 'house/901/1/1', $2, 3), ($1, 'never-fetched', NULL, 0)`,
      [source, sha]
    );
    const finishOne = async (d: Deps) => {
      const group = newGroup();
      const registry = newRegistry();
      registry.defineGroup({ name: group, sources: [source], phases: [{ name: 'files' }] });
      const [{ runId }] = await runPlanner(admin, d, registry, { groups: [group] });
      expect((await finalize(registry, d)).runs).toEqual([{ runId, group, phase: 'done', outcome: 'finished' }]);
      return runId;
    };

    const runId = await finishOne(deps());
    const index = await env.RAW.get(`index/${source}/${runId}.jsonl`);
    expect((await index!.text()).trimEnd().split('\n').map((l) => JSON.parse(l))).toEqual([
      { natural_key: 'house/901/1/1', sha256: sha, parser_version: 3 },
      { natural_key: 'house/901/1/2', sha256: sha, parser_version: 3 },
    ]);
    expect(await (await env.RAW.get(`index/${source}/latest`))!.text()).toBe(`index/${source}/${runId}.jsonl`);

    const offlineEnv = withEnv({ INGEST_OFFLINE: '1' });
    const offlineRun = await finishOne(deps({ env: offlineEnv, raw: guardRaw(offlineEnv) }));
    expect(await env.RAW.head(`index/${source}/${offlineRun}.jsonl`)).toBeNull();
    expect(await (await env.RAW.get(`index/${source}/latest`))!.text()).toBe(`index/${source}/${runId}.jsonl`);
  });

  it('abandons runs older than 7 days; their items persist', async () => {
    const group = newGroup();
    const registry = newRegistry();
    const kind = newKind('stale');
    registry.defineGroup({ name: group, phases: [{ name: 'files', enqueue: arm(kind, ['s1']) }] });
    registry.registerKind(handler(kind, group, 'files'));
    const [{ runId }] = await runPlanner(admin, deps(), registry, { groups: [group] });
    await admin.query(`UPDATE ops.ingest_runs SET started_at = NOW() - INTERVAL '6 days 23 hours' WHERE run_id = $1`, [runId]);
    expect(await abandonStaleRuns(admin, { groups: [group] })).toEqual([]);
    await admin.query(`UPDATE ops.ingest_runs SET started_at = NOW() - INTERVAL '7 days 1 minute' WHERE run_id = $1`, [runId]);

    const result = await finalize(registry);
    expect(result.abandoned).toEqual([runId]);
    expect(result.runs).toEqual([]);
    expect(await runOf(runId)).toMatchObject({ status: 'abandoned', finished_at: expect.any(Date) });
    expect(await items(kind)).toEqual([{ natural_key: 's1', status: 'pending', run_id: runId }]);
    // The next run can start.
    expect((await startRun(admin, group, 'files', {})).created).toBe(true);
  });

  it('prunes fetch_log rows older than 30 days', async () => {
    const kind = newKind('log');
    await admin.query(
      `INSERT INTO ops.fetch_log (kind, natural_key, url, fetched_at) VALUES
         ($1, 'old', 'https://example.invalid/', NOW() - INTERVAL '30 days 1 minute'),
         ($1, 'recent', 'https://example.invalid/', NOW() - INTERVAL '29 days 23 hours')`,
      [kind]
    );
    await finalize(newRegistry());
    const { rows } = await admin.query('SELECT natural_key FROM ops.fetch_log WHERE kind = $1', [kind]);
    expect(rows).toEqual([{ natural_key: 'recent' }]);
  });

  it('an unknown group fails the planner with the known groups in the error', async () => {
    const registry = newRegistry();
    const group = newGroup();
    registry.defineGroup({ name: group, phases: [{ name: 'files' }] } satisfies GroupDef);
    const missing = newGroup(); // never defined in this registry
    const error = await runPlanner(admin, deps(), registry, { groups: [group, missing] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnknownGroupError);
    expect((error as Error).message).toBe(`unknown group "${missing}"; known groups: ${group}`);
    // Every name is checked before any run starts, the known group's included.
    const { rows } = await admin.query('SELECT count(*)::int AS n FROM ops.ingest_runs WHERE source_group = ANY($1)', [[group, missing]]);
    expect(rows[0].n).toBe(0);
  });

  it('enqueuePhase is idempotent within a run', async () => {
    const group = newGroup();
    const registry = newRegistry();
    const kind = newKind('again');
    registry.defineGroup({ name: group, phases: [{ name: 'files', enqueue: arm(kind, ['x1', 'x2']) }] });
    registry.registerKind(handler(kind, group, 'files'));
    const { run } = await startRun(admin, group, 'files', {});
    await enqueuePhase(admin, run, { deps: deps(), registry });
    await setStatus(kind, 'succeeded', ['x1']);
    await enqueuePhase(admin, run, { deps: deps(), registry });
    expect((await items(kind)).map((i) => i.status)).toEqual(['succeeded', 'pending']);
  });
});
