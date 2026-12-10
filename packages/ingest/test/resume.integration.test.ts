/**
 * Resume, fencing and replay (Task 14): the House roll pipeline against real Postgres (as dw_app), R2 in Miniflare
 * and an injected upstream that counts requests per URL. Lanes run in private pools; kinds, sources and groups are
 * `it.<uuid>`; congress 901 (URL year 3589) and synthetic Z97nnnn bioguides.
 */
import { env, introspectWorkflowInstance } from 'cloudflare:test';
import { upsertWork } from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { AdminPayload, AdminResult } from '../src/admin';
import { guardRaw, rawKey } from '../src/archive';
import { houseYear } from '../src/calendar';
import { sha256Hex } from '../src/fetch';
import { runFinalizer } from '../src/finalizer';
import { runLaneTick, type KindHandler } from '../src/lanes';
import { parseHouseRoll } from '../src/parse/house-clerk';
import { runPlanner } from '../src/planner';
import { Registry } from '../src/registry';
import { getRun, startRun } from '../src/runs';
import {
  CONGRESS_API_BASE_URL,
  houseEnqueue,
  houseHandler,
  PARSER_VERSION,
  registerHouse,
  rollKey,
  upsertVotesSql,
  type HouseConfig,
} from '../src/sources/house';
import { linkVoteTypes, syncVoteTypes, VOTE_TYPE_MAP } from '../src/vote-types';
import roll001 from './fixtures/clerk.house.gov/evs/2025/roll001.xml?raw';
import roll002 from './fixtures/clerk.house.gov/evs/2025/roll002.xml?raw';
import roll010 from './fixtures/clerk.house.gov/evs/2025/roll010.xml?raw';
import roll018 from './fixtures/clerk.house.gov/evs/2025/roll018.xml?raw';
import roll021 from './fixtures/clerk.house.gov/evs/2025/roll021.xml?raw';
import roll062 from './fixtures/clerk.house.gov/evs/2025/roll062.xml?raw';
import roll079 from './fixtures/clerk.house.gov/evs/2025/roll079.xml?raw';
import roll999 from './fixtures/clerk.house.gov/evs/2025/roll999.xml?raw';
import { connect, DB_TESTS, endClient, itName, sleep, testDeps, withEnv } from './helpers';

/** Synthetic congress 901 stands for the 119th: its first session's URL year is 3589. */
const CONGRESS = 901;
const YEAR = houseYear(CONGRESS, 1);
/** The backfill: 23 rolls, so batches of 10 make 10 + 10 + 3. */
const ROLLS = 23;
/** The real 2025 rolls the 23 are copies of, in turn. */
const REAL = [roll001, roll002, roll010, roll018, roll021, roll062, roll079];
const BIOGUIDES = [...new Set(REAL.flatMap((t) => [...t.matchAll(/name-id="([A-Z]\d{6})"/g)].map((m) => m[1])))].sort();
const Z = new Map(BIOGUIDES.map((b, i) => [b, `Z97${String(i + 1).padStart(4, '0')}`]));

/**
 * A real roll as roll `roll` of session 901/1, mechanically rewritten: congress 119 → 901, the action date's year
 * 2025 → 3589 (the URL year), the roll number, and every bioguide → its Z97nnnn.
 */
function synthetic(text: string, roll: number): string {
  return text
    .replace('<congress>119</congress>', `<congress>${CONGRESS}</congress>`)
    .replace(/<rollcall-num>\d+<\/rollcall-num>/, `<rollcall-num>${roll}</rollcall-num>`)
    .replace(/-2025<\/action-date>/, `-${YEAR}</action-date>`)
    .replace(/name-id="([A-Z]\d{6})"/g, (_, b: string) => `name-id="${Z.get(b)}"`);
}
const rollText = (roll: number) => synthetic(REAL[(roll - 1) % REAL.length], roll);
const keyOf = (roll: number) => rollKey({ congress: CONGRESS, session: 1, roll });
const rollOf = (key: string) => Number(key.split('/')[3]);
const parsed = (text: string) => parseHouseRoll(new TextEncoder().encode(text));

/**
 * The same roll with the `<vote>` of its first two recorded votes that differ swapped: totals unchanged, two rows
 * different.
 */
function swapped(text: string): string {
  const votes = parsed(text).votes;
  const a = votes[0];
  const b = votes.find((v) => v.positionRaw !== a.positionRaw)!;
  const escaped = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const set = (t: string, bioguide: string, from: string, to: string) =>
    t.replace(new RegExp(`(name-id="${bioguide}"[^>]*>[^<]*</legislator>\\s*<vote>)${escaped(from)}(</vote>)`), (_, open: string, close: string) => `${open}${to}${close}`);
  return set(set(text, a.bioguide, a.positionRaw, b.positionRaw), b.bioguide, b.positionRaw, a.positionRaw);
}

/**
 * The Clerk for session 901/1 and Congress.gov's count: rolls 1..`last` (`body` may answer otherwise), the 65-byte
 * body after them; a Range GET (the probe) gets 206 and the slice. Counts the full GETs (the items') per roll.
 * The planner's Range-GET probes hit the same roll URLs and are left out of `full` on purpose: they are the plan's
 * requests, not an item's, so "fetched exactly once" is about the items (`total` still counts every request).
 */
function upstream(last: number, body: (roll: number) => string = rollText) {
  const prefix = `https://clerk.house.gov/evs/${YEAR}/roll`;
  const apiUrl = `${CONGRESS_API_BASE_URL}house-vote/${CONGRESS}/1?limit=1&format=json`;
  const full = new Map<number, number>();
  let total = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    total++;
    const url = String(input instanceof Request ? input.url : input);
    if (url === apiUrl) return Response.json({ houseRollCallVotes: [], pagination: { count: last } });
    if (!url.startsWith(prefix)) throw new Error(`upstream: no route for ${url}`);
    const roll = Number(/roll(\d+)\.xml$/.exec(url)![1]);
    const bytes = new TextEncoder().encode(roll <= last ? body(roll) : roll999);
    const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get('range') ?? '');
    if (!range) {
      full.set(roll, (full.get(roll) ?? 0) + 1);
      return new Response(bytes, { headers: { 'content-type': 'application/xml; charset=UTF-8' } });
    }
    const end = Math.min(Number(range[2]), bytes.length - 1);
    return new Response(bytes.slice(Number(range[1]), end + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${range[1]}-${end}/${bytes.length}`, 'content-type': 'application/xml; charset=UTF-8' },
    });
  }) as typeof fetch;
  return { fetch: fetchImpl, full, total: () => total };
}

/** Run one IngestAdmin op through the Workflow, as an operator would (`wrangler workflows trigger`). */
async function trigger(params: AdminPayload): Promise<AdminResult> {
  const id = crypto.randomUUID();
  await using instance = await introspectWorkflowInstance(env.ADMIN_WF, id);
  await env.ADMIN_WF.create({ id, params });
  await instance.waitForStatus('complete');
  return (await instance.getOutput()) as AdminResult;
}

/** Every statement a client was sent, with its rowCount and rows; the client forwards everything else. */
function recorder() {
  const calls: { text: string; rowCount: number | null; rows: Record<string, unknown>[] }[] = [];
  const wrap = (c: Client, before?: (text: string) => void, after?: (text: string) => void): Client =>
    new Proxy(c, {
      get(target, prop) {
        if (prop !== 'query') {
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return async (...args: unknown[]) => {
          const text = typeof args[0] === 'string' ? args[0] : '';
          before?.(text);
          const result = await (target.query as (...a: unknown[]) => Promise<{ rowCount: number | null; rows: Record<string, unknown>[] }>)
            .apply(target, args);
          calls.push({ text, rowCount: result.rowCount, rows: result.rows });
          after?.(text);
          return result;
        };
      },
    });
  return { calls, wrap };
}

describe.skipIf(!DB_TESTS)('resume, fencing and replay against Postgres', () => {
  const kinds: string[] = [];
  const groups: string[] = [];
  const sources: string[] = [];
  const pools: string[] = [];
  const shas = new Set<string>();
  const mapRows: { chamber: string; question: string }[] = [];
  let admin: Client;
  let warn: MockInstance<typeof console.warn>;
  /** 3589-05-03, a Wednesday: more than 14 days after every fixture's vote, so the planner arms no re-check. */
  const NOW = new Date(`${YEAR}-05-03T09:00:00Z`);

  function newConfig(): HouseConfig {
    const cfg: HouseConfig = {
      kind: itName('house'), source: itName('house'), bucket: null, apiBucket: null, group: itName('congress'), phase: 'votes',
    };
    kinds.push(cfg.kind);
    groups.push(cfg.group);
    sources.push(cfg.source);
    return cfg;
  }
  async function newPool(lanes: number): Promise<string> {
    const pool = itName('pool');
    pools.push(pool);
    await admin.query('INSERT INTO ops.drain_lanes (pool, lane) SELECT $1, generate_series(1, $2::int)', [pool, lanes]);
    return pool;
  }
  /** Arm rolls directly, as the House enqueue would, for a run of the test's own group (no planner, no probe). */
  async function arm(cfg: HouseConfig, rolls: number[], version = `p${PARSER_VERSION}`, payload: Record<string, unknown> = {}) {
    const { run } = await startRun(admin, cfg.group, 'votes', { congresses: [CONGRESS] });
    await upsertWork(admin, cfg.kind, rolls.map((r) => ({ naturalKey: keyOf(r), version, payload })), { runId: run.run_id, maxAttempts: 10 });
  }

  /** One lane tick on its own connection. */
  async function tick(
    pool: string,
    handlers: KindHandler[],
    fetchImpl: typeof fetch,
    o: { env?: Env; lanes?: number; wrap?: (c: Client) => Client } = {}
  ) {
    const c = await connect();
    try {
      return await runLaneTick(o.wrap ? o.wrap(c) : c, o.env ?? env, {
        pool, lanes: o.lanes ?? 1, reapKinds: handlers.map((h) => h.kind), handlersForLane: () => handlers, fetch: fetchImpl,
      });
    } finally {
      await endClient(c);
    }
  }
  /**
   * Tick until nothing of these kinds is pending or claimed. A tick that claims nothing while items wait out their
   * retry backoff (fail() and the reaper: under 2 s at attempt 1) sleeps until the earliest is due: time passes for
   * real; nothing in the ledger is moved by hand.
   */
  async function drain(pool: string, handlers: KindHandler[], fetchImpl: typeof fetch, o: Parameters<typeof tick>[3] = {}) {
    const ks = handlers.map((h) => h.kind);
    for (let i = 0; i < 20; i++) {
      const { items } = await tick(pool, handlers, fetchImpl, o);
      const { rows: [w] } = await admin.query<{ open: number; wait: number | null }>(
        `SELECT count(*)::int AS open, EXTRACT(EPOCH FROM min(run_after) - NOW())::float AS wait
           FROM ops.work_items WHERE kind = ANY($1) AND status IN ('pending', 'claimed')`,
        [ks]
      );
      if (w.open === 0) return;
      if (items === 0 && w.wait !== null && w.wait > 0) await sleep(Math.ceil(w.wait * 1000) + 50);
    }
    throw new Error('drain: work still open after 20 ticks');
  }

  const items = async (kind: string) =>
    (
      await admin.query<{ natural_key: string; status: string; attempts: number; result: Record<string, unknown> | null; claimed_by: string | null }>(
        `SELECT natural_key, status, attempts, result, claimed_by FROM ops.work_items WHERE kind = $1
          ORDER BY split_part(natural_key, '/', 4)::int`,
        [kind]
      )
    ).rows;
  /** Session 901/1's roll_calls with their vote rows counted. */
  const rollCalls = async () =>
    (
      await admin.query<{ roll: number; id: string; xmin: string; updated_at: string; yea_total: number | null; votes: number }>(
        `SELECT r.roll_call_number AS roll, r.id, r.xmin::text, r.updated_at::text, r.yea_total,
                (SELECT count(*)::int FROM voting.votes v WHERE v.roll_call_id = r.id) AS votes
           FROM voting.roll_calls r WHERE r.chamber = 'house' AND r.congress = $1 AND r.session = 1
          ORDER BY r.roll_call_number`,
        [CONGRESS]
      )
    ).rows;
  /** Every vote row of session 901/1 (roll, bioguide, position, xmin). */
  const voteRows = async () =>
    (
      await admin.query<{ roll: number; bioguide: string; position: string; position_raw: string; xmin: string }>(
        `SELECT r.roll_call_number AS roll, m.bioguide_id AS bioguide, v.position, v.position_raw, v.xmin::text
           FROM voting.votes v JOIN voting.roll_calls r ON r.id = v.roll_call_id JOIN members.members m ON m.id = v.member_id
          WHERE r.chamber = 'house' AND r.congress = $1 AND r.session = 1 ORDER BY 1, 2`,
        [CONGRESS]
      )
    ).rows;
  const partyTotals = async () =>
    (
      await admin.query<{ roll: number; party: string; yea: number; nay: number; present: number; not_voting: number; other: number }>(
        `SELECT r.roll_call_number AS roll, t.party, t.yea, t.nay, t.present, t.not_voting, t.other
           FROM voting.roll_call_party_totals t JOIN voting.roll_calls r ON r.id = t.roll_call_id
          WHERE r.chamber = 'house' AND r.congress = $1 AND r.session = 1 ORDER BY 1, 2`,
        [CONGRESS]
      )
    ).rows;
  /** Every party-totals row of session 901/1 with its xmin (a rewrite of the same values is still a new row version). */
  const partyTotalXmins = async () =>
    (
      await admin.query<{ roll: number; party: string; xmin: string }>(
        `SELECT r.roll_call_number AS roll, t.party, t.xmin::text
           FROM voting.roll_call_party_totals t JOIN voting.roll_calls r ON r.id = t.roll_call_id
          WHERE r.chamber = 'house' AND r.congress = $1 AND r.session = 1 ORDER BY 1, 2`,
        [CONGRESS]
      )
    ).rows;
  /** Party totals as the parser's rows give them (the expected value of voting.roll_call_party_totals). */
  function expectedTotals(roll: number, text: string) {
    const by = new Map<string, { roll: number; party: string; yea: number; nay: number; present: number; not_voting: number; other: number }>();
    for (const v of parsed(text).votes) {
      const t = by.get(v.party) ?? { roll, party: v.party, yea: 0, nay: 0, present: 0, not_voting: 0, other: 0 };
      const field = ({ Yea: 'yea', Nay: 'nay', Present: 'present', 'Not Voting': 'not_voting' } as const)[v.position as 'Yea'] ?? 'other';
      t[field]++;
      by.set(v.party, t);
    }
    return [...by.values()].sort((a, b) => a.party.localeCompare(b.party));
  }
  const sourceFiles = async (cfg: HouseConfig) =>
    new Map(
      (
        await admin.query<{ natural_key: string; current_sha256: string }>(
          'SELECT natural_key, current_sha256 FROM ops.source_files WHERE source = $1', [cfg.source]
        )
      ).rows.map((r) => [r.natural_key, r.current_sha256])
    );
  const shaOf = async (text: string) => {
    const sha = await sha256Hex(new TextEncoder().encode(text));
    shas.add(sha);
    return sha;
  };
  /** Rolls with no vote rows: a half-written roll. */
  const halfWritten = async () =>
    (
      await admin.query<{ roll: number }>(
        `SELECT r.roll_call_number AS roll FROM voting.roll_calls r
          WHERE r.chamber = 'house' AND r.congress = $1
            AND NOT EXISTS (SELECT 1 FROM voting.votes v WHERE v.roll_call_id = r.id)`,
        [CONGRESS]
      )
    ).rows.map((r) => r.roll);

  async function wipe() {
    await admin.query(`DELETE FROM voting.roll_calls WHERE chamber = 'house' AND congress = $1`, [CONGRESS]); // votes and totals cascade
    await admin.query(`DELETE FROM members.members WHERE bioguide_id LIKE 'Z97%'`);
  }

  beforeAll(async () => {
    admin = await connect();
    await wipe();
  });

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await wipe();
    await admin.query(
      `INSERT INTO members.members (bioguide_id, first_name, last_name, full_name, party, state_code, chamber)
       SELECT b, 'Test', b, 'Test ' || b, 'Test', 'TX', 'house' FROM UNNEST($1::text[]) b`,
      [[...Z.values()]]
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      await wipe();
      for (const { chamber, question } of mapRows) {
        await admin.query('DELETE FROM voting.vote_type_map WHERE chamber = $1 AND raw_value = $2', [chamber, question]);
      }
      await admin.query('DELETE FROM ops.work_items WHERE kind = ANY($1)', [kinds]);
      await admin.query('DELETE FROM ops.fetch_log WHERE kind = ANY($1)', [kinds]);
      await admin.query('DELETE FROM ops.ingest_runs WHERE source_group = ANY($1)', [groups]); // cascades
      await admin.query('DELETE FROM ops.source_files WHERE source = ANY($1)', [sources]);
      const { rows } = await admin.query<{ sha256: string }>(
        `SELECT DISTINCT sha256 FROM ops.raw_objects WHERE url LIKE $1`, [`https://clerk.house.gov/evs/${YEAR}/%`]
      );
      await admin.query('DELETE FROM ops.raw_objects WHERE sha256 = ANY($1)', [[...shas, ...rows.map((r) => r.sha256)]]);
      await admin.query('DELETE FROM ops.drain_lanes WHERE pool = ANY($1)', [pools]);
    } finally {
      await endClient(admin);
    }
  });

  // The crash at each batch's fault point: the first batch, a middle one, and the last, partial one (10 + 10 + 3).
  it.each([1, 2, 3])('an interrupted backfill resumes: 23 rolls in batches of 10, batch %i crashing between its roll calls and its votes', async (n) => {
    const cfg = newConfig();
    const registry = new Registry({ stepKind: itName('step'), assertKind: itName('assert') });
    kinds.push(registry.stepKind, registry.assertKind);
    registry.defineGroup({
      name: cfg.group,
      prepare: async (c) => void mapRows.push(...(await syncVoteTypes(c, { house: { ...VOTE_TYPE_MAP.house }, senate: {} })).inserted),
      phases: [
        { name: 'votes', enqueue: houseEnqueue(cfg) },
        { name: 'link', step: async (c) => void (await linkVoteTypes(c)) },
        { name: 'assert' },
      ],
      config: () => ({ congresses: [CONGRESS] }),
      sources: [cfg.source],
    });
    registerHouse(registry, cfg);
    registry.validate();
    const pool = await newPool(1);
    const server = upstream(ROLLS);

    // The House handler, recording each batch it is given and, after a batch that threw, what the database holds.
    const batches: number[][] = [];
    const afterCrash: { halfWritten: number[]; stored: number[] }[] = [];
    const inner = registry.handler(cfg.kind);
    const house: KindHandler = {
      ...inner,
      process: async (claimed, c, deps) => {
        batches.push(claimed.map((i) => rollOf(i.natural_key)).sort((a, b) => a - b));
        try {
          await inner.process(claimed, c, deps);
        } catch (e) {
          afterCrash.push({ halfWritten: await halfWritten(), stored: (await rollCalls()).map((r) => r.roll) });
          throw e;
        }
      },
    };
    const handlers = [house, registry.handler(registry.stepKind), registry.handler(registry.assertKind)];

    const [{ runId }] = await runPlanner(
      admin, testDeps({ raw: guardRaw(env), env: { ...env, CONGRESS_API_KEY: 'it-congress-key' } as unknown as Env, fetch: server.fetch, now: () => NOW }),
      registry, { groups: [cfg.group] }
    );
    const { rows: [manifest] } = await admin.query<{ expected_count: string }>(
      'SELECT expected_count FROM ops.source_manifests WHERE run_id = $1 AND source = $2', [runId, `${cfg.source}.rolls`]
    );
    expect(Number(manifest.expected_count)).toBe(ROLLS);

    // The crash: one lane tick with INGEST_FAULT_AFTER=n. The nth batch's transaction throws after its roll-call upsert.
    const lane = recorder();
    await tick(pool, handlers, server.fetch, { env: withEnv({ INGEST_FAULT_AFTER: String(n) }), wrap: (c) => lane.wrap(c) });
    const faults = warn.mock.calls
      .map((a) => String(a[0]))
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as { event: string })
      .filter((l) => l.event === 'ingest_fault_injected');
    expect(faults).toEqual([expect.objectContaining({ kind: cfg.kind, batch: n })]);
    expect(batches.slice(0, n).map((b) => b.length)).toEqual([10, 10, 3].slice(0, n));
    const crashed = batches[n - 1];
    const before = batches.slice(0, n - 1).flat().sort((a, b) => a - b);
    // Inside the crashed transaction its roll calls were written (then rolled back) and no votes statement ran.
    const rollback = lane.calls.findIndex((q) => q.text === 'ROLLBACK');
    const begin = lane.calls.slice(0, rollback).map((q) => q.text).lastIndexOf('BEGIN');
    const crashedTx = lane.calls.slice(begin, rollback);
    expect(crashedTx.filter((q) => q.text.includes('INSERT INTO voting.roll_calls')).map((q) => q.rowCount)).toEqual([crashed.length]);
    expect(crashedTx.some((q) => q.text === upsertVotesSql)).toBe(false);
    // At the crash: the batches before it whole, nothing of the crashed one, no half-written roll.
    expect(afterCrash).toEqual([{ halfWritten: [], stored: before }]);

    // Resumed without the fault: the lane loop over repeated ticks and the finalizer, until the run ends.
    for (let i = 0; i < 6 && (await getRun(admin, runId))!.status === 'running'; i++) {
      await drain(pool, handlers, server.fetch);
      await runFinalizer(admin, testDeps({ raw: guardRaw(env) }), registry, { reapKinds: handlers.map((h) => h.kind) });
    }
    const run = (await getRun(admin, runId))!;
    expect([run.status, run.error]).toEqual(['succeeded', null]);

    // Every roll was given to the handler once, the crashed batch's twice (their retries can be split by the jitter).
    const all = Array.from({ length: ROLLS }, (_, i) => i + 1);
    const given = (r: number) => batches.flat().filter((x) => x === r).length;
    expect(all.map(given)).toEqual(all.map((r) => (crashed.includes(r) ? 2 : 1)));
    // The ledger: everything succeeded, nothing dead; the crashed batch's items took two attempts, the rest one.
    expect((await items(cfg.kind)).map((i) => [rollOf(i.natural_key), i.status, i.attempts])).toEqual(
      all.map((r) => [r, 'succeeded', crashed.includes(r) ? 2 : 1])
    );
    // Every other batch's URLs were fetched exactly once; the crashed batch's twice (the crash came after its fetches).
    expect(all.map((r) => server.full.get(r))).toEqual(all.map((r) => (crashed.includes(r) ? 2 : 1)));

    // Exactly once: the manifest's 23 rolls, each with exactly its document's rows, and the assertions passed.
    const stored = await rollCalls();
    expect(stored.map((r) => r.roll)).toEqual(all);
    for (const r of stored) expect(r.votes, `roll ${r.roll}`).toBe(parsed(rollText(r.roll)).recordedVotes);
    expect(await halfWritten()).toEqual([]);
    const { rows: assertions } = await admin.query(
      'SELECT check_name, expected::int, actual::int, passed FROM ops.count_assertions WHERE run_id = $1 ORDER BY check_name', [runId]
    );
    expect(assertions).toEqual([
      { check_name: `${cfg.source}.rolls`, expected: ROLLS, actual: ROLLS, passed: true },
      { check_name: `${cfg.source}.unmapped_vote_types`, expected: ROLLS, actual: ROLLS, passed: true },
    ]);
  }, 30_000);

  it('a lost lease: worker A stalls past its 2 s lease, B reclaims and commits, A\'s write rolls back (succeedMany 0)', async () => {
    const cfg = newConfig();
    const rolls = [1, 2, 3];
    await arm(cfg, rolls);
    const pool = await newPool(2);
    const handler = houseHandler(cfg);

    // A serves each roll with two votes swapped, so anything A wrote would show; its first request waits for `go`.
    let entered!: () => void;
    const stalled = new Promise<void>((r) => (entered = r));
    let go!: () => void;
    const released = new Promise<void>((r) => (go = r));
    const a = upstream(3, (roll) => swapped(rollText(roll)));
    const aFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      entered();
      await released;
      return a.fetch(input, init);
    }) as typeof fetch;
    const aClient = recorder();
    const aTick = tick(pool, [{ ...handler, leaseSeconds: 2 }], aFetch, { lanes: 2, wrap: (c) => aClient.wrap(c) });

    await stalled;
    const { rows: [lease] } = await admin.query<{ left: number }>(
      `SELECT EXTRACT(EPOCH FROM max(lease_expires_at) - NOW())::float AS left FROM ops.work_items WHERE kind = $1 AND status = 'claimed'`,
      [cfg.kind]
    );
    expect(lease.left).toBeLessThanOrEqual(2);
    await sleep(Math.ceil(lease.left * 1000) + 100);

    // B (the other lane) reaps the expired lease, waits out the reaper's backoff and commits the real rolls.
    const b = upstream(3);
    await drain(pool, [handler], b.fetch, { lanes: 2 });
    expect((await items(cfg.kind)).map((i) => [i.status, i.attempts])).toEqual(rolls.map(() => ['succeeded', 2]));
    const committed = await voteRows();
    const shasB = await sourceFiles(cfg);

    // A wakes, fetches, writes, and finds its lease gone: succeedMany updated 0 rows, the transaction rolled back.
    go();
    expect(await aTick).toMatchObject({ batches: 1, items: 3 });
    const succeed = aClient.calls.findIndex((q) => /UPDATE ops\.work_items\s+SET status = 'succeeded'/.test(q.text));
    expect(succeed).toBeGreaterThan(-1);
    expect(aClient.calls[succeed].rowCount).toBe(0);
    // A did write inside its transaction (two swapped rows per roll) before the fence refused it.
    const aVotes = aClient.calls.filter((q) => q.text === upsertVotesSql).map((q) => q.rows[0]);
    expect(aVotes).toEqual(rolls.map(() => ({ unmatched: 0, written: 2 })));
    expect(aClient.calls.slice(succeed + 1).map((q) => q.text)).toContain('ROLLBACK');
    expect(aClient.calls.slice(succeed + 1).map((q) => q.text)).not.toContain('COMMIT');

    // Nothing A wrote is visible: B's rows, B's source files, B's outcome.
    expect(await voteRows()).toEqual(committed);
    for (const r of rolls) {
      const own = parsed(rollText(r)).votes.map((v) => [v.bioguide, v.positionRaw]).sort();
      expect(committed.filter((v) => v.roll === r).map((v) => [v.bioguide, v.position_raw]), `roll ${r}`).toEqual(own);
      expect(shasB.get(keyOf(r))).toBe(await shaOf(rollText(r)));
    }
    expect(await sourceFiles(cfg)).toEqual(shasB);
    expect((await items(cfg.kind)).map((i) => [i.status, i.attempts, i.claimed_by])).toEqual(rolls.map(() => ['succeeded', 2, null]));
  }, 30_000);

  it('a replay from R2 changes no row: 23 rolls re-armed with {force: true} by IngestAdmin reparse, no upstream request', async () => {
    const cfg = newConfig();
    const all = Array.from({ length: ROLLS }, (_, i) => i + 1);
    await arm(cfg, all);
    const pool = await newPool(1);
    const handler = houseHandler(cfg);
    const server = upstream(ROLLS);
    await drain(pool, [handler], server.fetch);
    expect((await rollCalls()).length).toBe(ROLLS);
    const rollsBefore = await rollCalls();
    const votesBefore = await voteRows();
    const totalsBefore = await partyTotals();
    const totalXminsBefore = await partyTotalXmins();
    expect(totalXminsBefore.length).toBe(totalsBefore.length);
    const requests = server.total();

    const output = await trigger({ op: 'reparse', kind: cfg.kind, source: cfg.source });
    expect(output).toMatchObject({ rearmed: ROLLS, skippedClaimed: 0, withoutSource: 0 });
    const { rows: forced } = await admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ops.work_items WHERE kind = $1 AND status = 'pending' AND payload->>'force' = 'true'`, [cfg.kind]
    );
    expect(forced[0].n).toBe(ROLLS);

    const lane = recorder();
    await drain(pool, [handler], server.fetch, { wrap: (c) => lane.wrap(c) });
    expect(server.total()).toBe(requests);
    // Written, not skipped: three batch statements and one votes statement per roll reached the database.
    expect((await items(cfg.kind)).map((i) => [i.status, i.result])).toEqual(all.map(() => ['succeeded', {}]));
    expect(lane.calls.filter((q) => q.text.includes('INSERT INTO voting.roll_calls')).map((q) => q.rowCount)).toEqual([0, 0, 0]);
    expect(lane.calls.filter((q) => q.text === upsertVotesSql).map((q) => q.rows[0])).toEqual(
      all.map((r) => ({ unmatched: 0, written: 0 }))
    );

    // Zero rows changed: roll_calls' xmin and updated_at, every vote row's xmin, every party-totals row's xmin.
    expect(await rollCalls()).toEqual(rollsBefore);
    expect(await voteRows()).toEqual(votesBefore);
    expect(await partyTotals()).toEqual(totalsBefore);
    expect(await partyTotalXmins()).toEqual(totalXminsBefore);
  });

  it('all or nothing: a 432-row roll whose votes statement fails after the roll-call upsert leaves neither row behind', async () => {
    const cfg = newConfig();
    await arm(cfg, [4]); // roll 4 is roll018, the 432-row roll
    expect(parsed(rollText(4)).recordedVotes).toBe(432);
    const pool = await newPool(1);
    const handler = houseHandler(cfg);
    const server = upstream(4);

    // The votes statement runs (all 432 rows written inside the transaction), then the connection fails.
    const lane = recorder();
    let injected = 0;
    const failing = (c: Client) =>
      lane.wrap(c, undefined, (text) => {
        if (text === upsertVotesSql && injected++ === 0) throw new Error('injected: the connection dropped after the votes insert');
      });
    expect(await tick(pool, [handler], server.fetch, { wrap: failing })).toMatchObject({ batches: 1, items: 1 });
    expect(lane.calls.find((q) => q.text.includes('INSERT INTO voting.roll_calls'))?.rowCount).toBe(1);
    expect(lane.calls.find((q) => q.text === upsertVotesSql)?.rows).toEqual([{ unmatched: 0, written: 432 }]);

    expect(await rollCalls()).toEqual([]);
    expect(await voteRows()).toEqual([]);
    expect(await partyTotals()).toEqual([]);
    expect((await sourceFiles(cfg)).size).toBe(0);
    expect((await items(cfg.kind)).map((i) => [i.status, i.attempts])).toEqual([['pending', 1]]);

    // The retry writes the whole roll.
    await drain(pool, [handler], server.fetch);
    expect((await rollCalls()).map((r) => [r.roll, r.votes])).toEqual([[4, 432]]);
    expect((await items(cfg.kind)).map((i) => [i.status, i.attempts])).toEqual([['succeeded', 2]]);
  }, 30_000);

  it('stale rows are pruned: v2 of a roll with one member removed, forced through from R2, leaves exactly v2\'s rows and totals', async () => {
    const cfg = newConfig();
    await arm(cfg, [3]); // roll 3 is roll010, the suspension vote
    const pool = await newPool(1);
    const handler = houseHandler(cfg);
    await drain(pool, [handler], upstream(3).fetch);
    const v1 = rollText(3);
    expect((await voteRows()).length).toBe(parsed(v1).recordedVotes);

    // v2: without its first recorded vote (a Yea), and one Yea fewer in the totals. Archived, then forced through.
    const v2 = v1
      .replace(/\s*<recorded-vote>\s*<legislator[^>]*>[^<]*<\/legislator>\s*<vote>Yea<\/vote>\s*<\/recorded-vote>/, '')
      .replace(/(<totals-by-vote>[\s\S]*?<yea-total>)(\d+)/, (_, a: string, n: string) => `${a}${Number(n) - 1}`);
    const removed = parsed(v1).votes.find((v) => v.position === 'Yea')!.bioguide;
    expect(parsed(v2).votes.map((v) => v.bioguide)).not.toContain(removed);
    const sha = await shaOf(v2);
    await env.RAW.put(rawKey(sha), new TextEncoder().encode(v2), { customMetadata: { url: 'test', fetched_at: NOW.toISOString() } });
    await arm(cfg, [3], 'it-v2', { force: true, sha256: sha });
    await drain(pool, [handler], (() => Promise.reject(new Error('a forced item made an upstream request'))) as typeof fetch);

    expect((await items(cfg.kind)).map((i) => i.status)).toEqual(['succeeded']);
    const rows = await voteRows();
    expect(rows.map((v) => [v.bioguide, v.position_raw])).toEqual(parsed(v2).votes.map((v) => [v.bioguide, v.positionRaw]).sort());
    expect(rows.map((v) => v.bioguide)).not.toContain(removed);
    expect(await partyTotals()).toEqual(expectedTotals(3, v2));
    expect((await rollCalls())[0].yea_total).toBe(parsed(v2).totals.yea);
    expect((await sourceFiles(cfg)).get(keyOf(3))).toBe(sha);
  });
});
