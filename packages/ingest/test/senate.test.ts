import { env } from 'cloudflare:test';
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { guardRaw, rawKey } from '../src/archive';
import { sha256Hex } from '../src/fetch';
import { runFinalizer } from '../src/finalizer';
import { runLaneTick, type Deps } from '../src/lanes';
import { parseSenateVote } from '../src/parse/senate-lis';
import { runPlanner } from '../src/planner';
import { Registry } from '../src/registry';
import { getRun, putManifest, RunFailure } from '../src/runs';
import {
  loadMenu,
  menuUrl,
  PARSER_VERSION,
  registerSenate,
  senateChecks,
  senateEnqueue,
  upsertSenateVotesSql,
  voteKey,
  voteUrl,
  type SenateConfig,
} from '../src/sources/senate';
import { FETCH_DEADLINE_PASSED } from '../src/sources/house';
import { linkVoteTypes, syncVoteTypes, VOTE_TYPE_MAP, type VoteTypeMap } from '../src/vote-types';
import menuText from './fixtures/www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_119_2.xml?raw';
import impeachmentText from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1171/vote_117_1_00059.xml?raw';
import tieText from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1181/vote_118_1_00030.xml?raw';
import ninetyNineText from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1181/vote_118_1_00244.xml?raw';
import amendmentText from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1181/vote_118_1_00283.xml?raw';
import nominationText from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_00001.xml?raw';
import clotureText from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_00297.xml?raw';
import missingText from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_09999.xml?raw';
import { connect, DB_TESTS, endClient, fakeDb, fixtureServer, itName, recordingLogger, testDeps } from './helpers';

const OFFLINE_CFG: SenateConfig = {
  kind: 'it.senate.offline', source: 'it.senate.offline', menuSource: 'it.senate.offline.menu', bucket: null,
  group: 'it.congress', phase: 'votes',
};

/** The 301 senate.gov answers for a vote (or menu) that doesn't exist, as captured (Task 9). */
const moved = () =>
  new Response(missingText, {
    status: 301,
    headers: { location: 'https://www.senate.gov/legislative/roll-call-vote-not-available.htm', 'content-type': 'text/html; charset=iso-8859-1' },
  });

describe('Senate URLs and keys', () => {
  it('vote and menu URLs; keys carry congress, session and number', () => {
    expect(voteUrl({ congress: 119, session: 2, vote: 1 })).toBe(
      'https://www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_00001.xml'
    );
    expect(menuUrl(119, 2)).toBe('https://www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_119_2.xml');
    expect(voteKey({ congress: 119, session: 2, vote: 299 })).toBe('senate/119/2/299');
  });

  it('every manifest vote stored, every one with a vote type; an empty session passes only while the calendar allows', () => {
    const checks = senateChecks({ source: 'senate.lis' });
    expect(checks.map((c) => [c.name, c.source])).toEqual([
      ['senate.lis.votes', 'senate.lis.votes'],
      ['senate.lis.unmapped_vote_types', 'senate.lis.votes'],
    ]);
    for (const c of checks) {
      expect(c.emptyIsOk?.('senate/120/1', new Date('2027-02-14T12:00:00Z'))).toBe(true);
      expect(c.emptyIsOk?.('senate/120/1', new Date('2027-02-15T00:00:00Z'))).toBe(false);
    }
    expect(checks[1].keyQuery).toMatch(/chamber = 'senate'[\s\S]*vote_type_code IS NOT NULL/);
  });
});

describe('the Senate menu (the index)', () => {
  const menuDeps = (server: ReturnType<typeof fixtureServer>, now: Date, log = recordingLogger()) =>
    testDeps({ fetch: server.fetch, now: () => now, log });

  it('a 301 inside the session\'s empty-is-OK window is "zero so far"; after it, the run fails; always redirect manual', async () => {
    const url = menuUrl(120, 1);
    const server = fixtureServer({ [url]: moved });
    const log = recordingLogger();
    expect(await loadMenu(menuDeps(server, new Date('2027-02-14T23:59:59Z'), log), fakeDb() as unknown as Client, OFFLINE_CFG, 'run', 120, 1)).toBeNull();
    expect(log.lines).toEqual([{ level: 'warn', event: 'senate_menu_zero_so_far', fields: { congress: 120, session: 1 } }]);
    const error = await loadMenu(menuDeps(server, new Date('2027-02-15T00:00:00Z')), fakeDb() as unknown as Client, OFFLINE_CFG, 'run', 120, 1)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunFailure);
    expect((error as Error).message).toBe("vote_menu_120_1.xml answered 301 (no menu) after the session's empty-is-OK window closed");
    expect(server.inits.map((i) => i.redirect)).toEqual(['manual', 'manual']);
  });

  it('a menu of another session, or one that cannot be read, fails the run', async () => {
    const url = menuUrl(119, 1);
    for (const [body, message] of [
      [menuText, 'vote_menu_119_1.xml lists congress 119 session 2'],
      [menuText.replace('<vote_number>00298</vote_number>', '<vote_number>00299</vote_number>'), 'vote_menu_119_1.xml: menu lists vote 299 twice'],
    ]) {
      const server = fixtureServer({ [url]: () => new Response(body, { headers: { 'content-type': 'text/xml' } }) });
      const error = await loadMenu(menuDeps(server, new Date('2026-12-09T09:00:00Z')), fakeDb() as unknown as Client, OFFLINE_CFG, 'run', 119, 1)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RunFailure);
      expect((error as Error).message).toBe(message);
    }
  });
});

describe('the Senate menu, refused', () => {
  it('a menu whose vote numbers have a gap fails the run, naming the missing numbers', async () => {
    const url = menuUrl(119, 2);
    // Mechanically: the real menu without its entries 41 and 200.
    const gap = [41, 200].reduce(
      (text, n) => text.replace(new RegExp(`\\s*<vote>\\s*<vote_number>${String(n).padStart(5, '0')}</vote_number>[\\s\\S]*?</vote>`), ''),
      menuText
    );
    const server = fixtureServer({ [url]: () => new Response(gap, { headers: { 'content-type': 'text/xml' } }) });
    const deps = testDeps({ fetch: server.fetch, now: () => new Date('2026-12-09T09:00:00Z') });
    const error = await loadMenu(deps, fakeDb() as unknown as Client, OFFLINE_CFG, 'run', 119, 2).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunFailure);
    expect((error as Error).message).toBe('vote_menu_119_2.xml: menu lists 297 votes numbered up to 299: missing 41, 200');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Against Postgres

/** Synthetic congress 901 stands for a real one; its first session's year is 3589. */
const CONGRESS = 901;
const YEAR = 3589;
const SESSION_VOTES = 12;
const P = `p${PARSER_VERSION}`;

/**
 * The fixtures as votes 1–12 of session 901/1 (the six twice, so the session spans a batch of 10 and a part),
 * mechanically rewritten: congress → 901, session → 1, congress_year and the vote date's year → 3589, vote_number → n,
 * every lis_member_id → `Z9{id}` (Z9S428). Nothing else changes.
 */
const REAL = [nominationText, clotureText, ninetyNineText, amendmentText, impeachmentText, tieText];
const LIS = [...new Set(REAL.flatMap((t) => [...t.matchAll(/<lis_member_id>(S\d+)<\/lis_member_id>/g)].map((m) => m[1])))].sort();
const Z = new Map(LIS.map((l, i) => [l, { lis: `Z9${l}`, bioguide: `Z96${String(i + 1).padStart(4, '0')}` }]));
const fixtureOf = (n: number) => REAL[(n - 1) % REAL.length];

function synthetic(text: string, n: number): string {
  return text
    .replace(/<congress>\d+<\/congress>/, `<congress>${CONGRESS}</congress>`)
    .replace(/<session>\d<\/session>/, '<session>1</session>')
    .replace(/<congress_year>\d+<\/congress_year>/, `<congress_year>${YEAR}</congress_year>`)
    .replace(/<vote_number>\d+<\/vote_number>/, `<vote_number>${n}</vote_number>`)
    .replace(/(<vote_date>[A-Za-z]+ \d{1,2}, )\d{4}/, `$1${YEAR}`)
    .replace(/<lis_member_id>(S\d+)<\/lis_member_id>/g, (_, l: string) => `<lis_member_id>${Z.get(l)!.lis}</lis_member_id>`);
}

/**
 * The real 119/2 menu as session 901/1 when it listed `n` votes: congress, session and year rewritten, and only its
 * `<vote>` entries numbered 1..n kept (votes 1–12 were cast on 2026-01-05 to 01-14, so 3589-01-05 to 01-14).
 */
function syntheticMenu(n: number): string {
  return menuText
    .replace(/<congress>\d+<\/congress>/, `<congress>${CONGRESS}</congress>`)
    .replace(/<session>\d<\/session>/, '<session>1</session>')
    .replace(/<congress_year>\d+<\/congress_year>/, `<congress_year>${YEAR}</congress_year>`)
    .replace(/\s*<vote>\s*<vote_number>(\d+)<\/vote_number>[\s\S]*?<\/vote>/g, (block, num: string) => (Number(num) <= n ? block : ''));
}

/** Each fixture's vote type after the link phase. */
const CODES = new Map([
  [nominationText, 'nomination'], [clotureText, 'cloture'], [ninetyNineText, 'nomination'], [amendmentText, 'amendment'],
  [impeachmentText, 'conviction'], [tieText, 'nomination'],
]);

describe.skipIf(!DB_TESTS)('Senate roll calls against Postgres', () => {
  const kinds: string[] = [];
  const groups: string[] = [];
  const sources: string[] = [];
  const pools: string[] = [];
  const shas = new Set<string>();
  const mapRows: { chamber: string; question: string }[] = [];
  let admin: Client;
  let testMap: VoteTypeMap;

  /** 3589-05-03, a Wednesday: more than 14 days after every menu date (the last is 01-14), so no re-check. */
  const NOW = new Date(`${YEAR}-05-03T09:00:00Z`);
  const deps = (overrides: Partial<Deps> = {}) => testDeps({ raw: guardRaw(env), now: () => NOW, ...overrides });

  async function setup(overrides: Partial<SenateConfig> = {}) {
    const cfg: SenateConfig = {
      kind: itName('senate'), source: itName('senate'), menuSource: itName('senate.menu'), bucket: null,
      group: itName('congress'), phase: 'votes', ...overrides,
    };
    const registry = new Registry({ stepKind: itName('step'), assertKind: itName('assert') });
    kinds.push(cfg.kind, registry.stepKind, registry.assertKind);
    groups.push(cfg.group);
    sources.push(cfg.source, cfg.menuSource);
    registry.defineGroup({
      name: cfg.group,
      prepare: async (c) => void mapRows.push(...(await syncVoteTypes(c, testMap)).inserted),
      phases: [
        { name: 'votes', enqueue: senateEnqueue(cfg) },
        { name: 'link', step: async (c) => void (await linkVoteTypes(c)) },
        { name: 'assert' },
      ],
      config: () => ({ congresses: [CONGRESS] }),
      sources: [cfg.source],
    });
    registerSenate(registry, cfg);
    registry.validate();
    const pool = itName('pool');
    pools.push(pool);
    await admin.query('INSERT INTO ops.drain_lanes (pool, lane) VALUES ($1, 1)', [pool]);
    return { cfg, registry, pool };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  /**
   * senate.gov for session 901/1: the menu (with an ETag; a matching If-None-Match gets 304) and votes 1..12 (`body`
   * may answer otherwise, a string or a Response). Counts requests per URL.
   */
  function upstream(o: { menu?: () => string; body?: (n: number, attempt: number) => string | Response | null } = {}) {
    const menu = o.menu ?? (() => syntheticMenu(SESSION_VOTES));
    const routes: Record<string, (req: Request, n: number) => Response> = {
      [menuUrl(CONGRESS, 1)]: (req) => {
        const body = menu();
        const etag = `"menu-${body.length}"`;
        return req.headers.get('if-none-match') === etag
          ? new Response(null, { status: 304, headers: { etag } })
          : new Response(body, { headers: { etag, 'last-modified': 'Wed, 09 Dec 2026 18:50:12 GMT', 'content-type': 'text/xml' } });
      },
    };
    for (let n = 1; n <= 40; n++) {
      routes[voteUrl({ congress: CONGRESS, session: 1, vote: n })] = (_req, attempt) => {
        const answer = o.body?.(n, attempt) ?? (n <= SESSION_VOTES ? synthetic(fixtureOf(n), n) : null);
        if (answer instanceof Response) return answer;
        if (answer === null) return moved();
        return new Response(answer, { headers: { etag: `"v${n}-${answer.length}"`, 'content-type': 'text/xml' } });
      };
    }
    const server = fixtureServer(routes);
    return { ...server, votes: (n: number) => server.counts.get(voteUrl({ congress: CONGRESS, session: 1, vote: n })) ?? 0 };
  }

  const plan = (s: Setup, fetchImpl: typeof fetch, now = NOW) =>
    runPlanner(admin, deps({ fetch: fetchImpl, now: () => now }), s.registry, { groups: [s.cfg.group] });
  async function tick(s: Setup, fetchImpl: typeof fetch, wrap: (c: Client) => Client = (c) => c) {
    const c = await connect();
    try {
      return await runLaneTick(wrap(c), env, {
        pool: s.pool, lanes: 1, reapKinds: [s.cfg.kind, s.registry.stepKind, s.registry.assertKind],
        handlersForLane: () => [s.registry.handler(s.cfg.kind), s.registry.handler(s.registry.stepKind), s.registry.handler(s.registry.assertKind)],
        fetch: fetchImpl,
      });
    } finally {
      await endClient(c);
    }
  }
  async function drain(s: Setup, fetchImpl: typeof fetch, wrap?: (c: Client) => Client) {
    for (let i = 0; i < 10; i++) if ((await tick(s, fetchImpl, wrap)).items === 0) return;
    throw new Error('drain: still claiming after 10 ticks');
  }
  const finalize = (s: Setup) =>
    runFinalizer(admin, deps(), s.registry, { reapKinds: [s.cfg.kind, s.registry.stepKind, s.registry.assertKind] });
  async function fullRun(s: Setup, server: { fetch: typeof fetch }, now = NOW, wrap?: (c: Client) => Client) {
    const [{ runId }] = await plan(s, server.fetch, now);
    for (let i = 0; i < 4; i++) {
      await drain(s, server.fetch, wrap);
      await finalize(s);
      if ((await getRun(admin, runId))!.status !== 'running') break;
    }
    return (await getRun(admin, runId))!;
  }

  const items = async (s: Setup) =>
    (
      await admin.query<{ natural_key: string; status: string; version: string; attempts: number; max_attempts: number; payload: Record<string, unknown>; last_error: string | null; result: Record<string, unknown> | null; secs: number }>(
        `SELECT natural_key, status, version, attempts, max_attempts, payload, last_error, result,
                EXTRACT(EPOCH FROM run_after - NOW())::float AS secs
           FROM ops.work_items WHERE kind = $1 ORDER BY split_part(natural_key, '/', 4)::int`,
        [s.cfg.kind]
      )
    ).rows;
  const itemOf = async (s: Setup, n: number) => (await items(s)).find((i) => i.natural_key === voteKey({ congress: CONGRESS, session: 1, vote: n }))!;
  const rolls = async () =>
    (
      await admin.query<{ id: string; n: number; xmin: string; vote_date: string; vote_time: string | null; vote_question: string; vote_result: string | null; vote_type_code: string | null; document_ref: string | null; majority_requirement: string | null; yea_total: number; nay_total: number; present_total: number; not_voting_total: number; source_url: string; src_sha256: string; votes: number }>(
        `SELECT r.id, r.roll_call_number AS n, r.xmin::text, to_char(r.vote_date, 'YYYY-MM-DD') AS vote_date,
                to_char(r.vote_time, 'HH24:MI') AS vote_time, r.vote_question, r.vote_result, r.vote_type_code, r.document_ref,
                r.majority_requirement, r.yea_total, r.nay_total, r.present_total, r.not_voting_total, r.source_url, r.src_sha256,
                (SELECT count(*)::int FROM voting.votes v WHERE v.roll_call_id = r.id) AS votes
           FROM voting.roll_calls r WHERE r.chamber = 'senate' AND r.congress = $1 ORDER BY r.roll_call_number`,
        [CONGRESS]
      )
    ).rows;
  const rollRow = async (n: number) => (await rolls()).find((r) => r.n === n);
  const votesOf = async (n: number) =>
    (
      await admin.query<{ lis: string; position: string; position_raw: string; party: string; xmin: string }>(
        `SELECT m.lis_member_id AS lis, v.position, v.position_raw, v.party_at_vote AS party, v.xmin::text
           FROM voting.votes v JOIN voting.roll_calls r ON r.id = v.roll_call_id JOIN members.members m ON m.id = v.member_id
          WHERE r.chamber = 'senate' AND r.congress = $1 AND r.roll_call_number = $2 ORDER BY m.lis_member_id`,
        [CONGRESS, n]
      )
    ).rows;
  const partyTotals = async (n: number) =>
    (
      await admin.query<{ party: string; yea: number; nay: number; present: number; not_voting: number; other: number }>(
        `SELECT t.party, t.yea, t.nay, t.present, t.not_voting, t.other
           FROM voting.roll_call_party_totals t JOIN voting.roll_calls r ON r.id = t.roll_call_id
          WHERE r.chamber = 'senate' AND r.congress = $1 AND r.roll_call_number = $2 ORDER BY t.party`,
        [CONGRESS, n]
      )
    ).rows;
  const parsed = (n: number) => parseSenateVote(new TextEncoder().encode(synthetic(fixtureOf(n), n)));
  async function archive(text: string): Promise<string> {
    const bytes = new TextEncoder().encode(text);
    const sha = await sha256Hex(bytes);
    shas.add(sha);
    await env.RAW.put(rawKey(sha), bytes, { customMetadata: { url: 'test', fetched_at: NOW.toISOString() } });
    return sha;
  }
  /** Re-arm one vote forced from these bytes (an IngestAdmin reparse), and drain. */
  async function reparse(s: Setup, server: { fetch: typeof fetch }, n: number, text: string) {
    const sha = await archive(text);
    await admin.query(
      `UPDATE ops.work_items SET status = 'pending', version = $3, payload = jsonb_build_object('force', true, 'sha256', $4::text),
              run_after = NOW() WHERE kind = $1 AND natural_key = $2`,
      [s.cfg.kind, voteKey({ congress: CONGRESS, session: 1, vote: n }), `it-${sha}`, sha]
    );
    await drain(s, server.fetch);
    return sha;
  }
  function recorder() {
    const calls: { text: string; params: unknown[]; rows: Record<string, unknown>[] }[] = [];
    const wrap = (c: Client): Client =>
      new Proxy(c, {
        get(target, prop) {
          if (prop !== 'query') {
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          }
          return async (...args: unknown[]) => {
            const result = await (target.query as (...a: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>).apply(target, args);
            if (typeof args[0] === 'string') calls.push({ text: args[0], params: (args[1] as unknown[]) ?? [], rows: result.rows });
            return result;
          };
        },
      });
    return { calls, wrap };
  }

  async function addMembers(members: { lis: string; bioguide: string }[]) {
    await admin.query(
      `INSERT INTO members.members (bioguide_id, lis_member_id, first_name, last_name, full_name, party, state_code, chamber)
       SELECT b, l, 'Test', b, 'Test ' || b, 'Test', 'TX', 'senate' FROM UNNEST($1::text[], $2::text[]) AS t(b, l)
       ON CONFLICT (bioguide_id) DO NOTHING`,
      [members.map((m) => m.bioguide), members.map((m) => m.lis)]
    );
  }
  async function wipe() {
    await admin.query(`DELETE FROM voting.roll_calls WHERE chamber = 'senate' AND congress >= 900`); // votes and totals cascade
    await admin.query(`DELETE FROM members.members WHERE bioguide_id LIKE 'Z96%'`);
  }

  beforeAll(async () => {
    admin = await connect();
    await wipe();
  });

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await wipe();
    await addMembers([...Z.values()]);
    testMap = { house: {}, senate: { ...VOTE_TYPE_MAP.senate } };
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
      const raw = await admin.query<{ sha256: string }>(
        `SELECT DISTINCT sha256 FROM ops.raw_objects WHERE url LIKE $1 OR url = $2 OR url = 'test'`,
        [`https://www.senate.gov/legislative/LIS/roll_call_votes/vote${CONGRESS}1/%`, menuUrl(CONGRESS, 1)]
      );
      await admin.query('DELETE FROM ops.raw_objects WHERE sha256 = ANY($1)', [[...shas, ...raw.rows.map((r) => r.sha256)]]);
      await admin.query('DELETE FROM ops.drain_lanes WHERE pool = ANY($1)', [pools]);
    } finally {
      await endClient(admin);
    }
  });

  it('a run reads the menu, arms 12 votes, writes them in batches of 10 and 2, links vote types and passes its assertions', async () => {
    const s = await setup();
    const server = upstream();
    const { calls, wrap } = recorder();
    const [planned] = await plan(s, server.fetch);

    expect((await items(s)).map((i) => [i.natural_key, i.status, i.version, i.max_attempts])).toEqual(
      Array.from({ length: SESSION_VOTES }, (_, i) => [`senate/${CONGRESS}/1/${i + 1}`, 'pending', P, 10])
    );
    const menuSha = await sha256Hex(new TextEncoder().encode(syntheticMenu(SESSION_VOTES)));
    shas.add(menuSha);
    const { rows: manifests } = await admin.query(
      'SELECT source, scope, expected_count::int AS n, raw_sha256 FROM ops.source_manifests WHERE run_id = $1', [planned.runId]
    );
    expect(manifests).toEqual([{ source: `${s.cfg.source}.votes`, scope: `senate/${CONGRESS}/1`, n: SESSION_VOTES, raw_sha256: menuSha }]);

    await drain(s, server.fetch, wrap);
    expect(calls.filter((q) => q.text.includes('INSERT INTO voting.roll_calls'))).toHaveLength(2);
    const voteStatements = calls.filter((q) => q.text === upsertSenateVotesSql);
    expect(voteStatements).toHaveLength(SESSION_VOTES);
    for (let n = 1; n <= SESSION_VOTES; n++) expect(server.votes(n), `vote ${n}`).toBe(1);
    // Every request redirect 'manual' (checks.senate): a 301 is seen as such, never followed.
    expect(server.inits.every((i) => i.redirect === 'manual')).toBe(true);

    for (let i = 0; i < 3 && (await getRun(admin, planned.runId))!.status === 'running'; i++) {
      await finalize(s);
      await drain(s, server.fetch);
    }
    const run = (await getRun(admin, planned.runId))!;
    expect([run.status, run.error]).toEqual(['succeeded', null]);
    const { rows: assertions } = await admin.query(
      'SELECT check_name, expected::int, actual::int, passed FROM ops.count_assertions WHERE run_id = $1 ORDER BY check_name', [planned.runId]
    );
    expect(assertions).toEqual([
      { check_name: `${s.cfg.source}.unmapped_vote_types`, expected: 12, actual: 12, passed: true },
      { check_name: `${s.cfg.source}.votes`, expected: 12, actual: 12, passed: true },
    ]);

    // Each fixture's mapping.
    const stored = await rolls();
    expect(stored.map((r) => r.n)).toEqual(Array.from({ length: SESSION_VOTES }, (_, i) => i + 1));
    for (const r of stored) {
      const p = parsed(r.n);
      expect(r, `vote ${r.n}`).toMatchObject({
        vote_date: p.voteDate, vote_time: p.voteTime, vote_question: p.voteQuestion, vote_result: p.voteResult,
        vote_type_code: CODES.get(fixtureOf(r.n)), document_ref: p.documentRef, majority_requirement: p.majorityRequirement,
        yea_total: p.totals.yea, nay_total: p.totals.nay, present_total: p.totals.present, not_voting_total: p.totals.absent,
        source_url: voteUrl({ congress: CONGRESS, session: 1, vote: r.n }), votes: p.members,
      });
    }
    expect(stored[0]).toMatchObject({
      vote_date: `${YEAR}-01-05`, vote_time: '17:31', document_ref: '119/pn/12-1', vote_type_code: 'nomination', majority_requirement: '1/2',
    });
    expect(stored[1]).toMatchObject({ vote_type_code: 'cloture', majority_requirement: '1/2', document_ref: '119/pn/1272-16' });
    expect(stored[3]).toMatchObject({ majority_requirement: '3/5' });
    // The 99-member vote passes its in-item assertion with 99 rows.
    expect(stored[2]).toMatchObject({ votes: 99, yea_total: 82, nay_total: 8, not_voting_total: 9 });
    expect(stored[3]).toMatchObject({ vote_type_code: 'amendment', document_ref: '118/hr/4366' });
    // Guilty and Not Guilty are stored as printed; party totals count them as yea and nay, as <count> does.
    expect(stored[4]).toMatchObject({ vote_type_code: 'conviction', yea_total: 57, nay_total: 43, majority_requirement: '2/3' });
    expect(new Set((await votesOf(5)).map((v) => v.position))).toEqual(new Set(['Guilty', 'Not Guilty']));
    const guilty = await partyTotals(5);
    expect(guilty.reduce((a, t) => a + t.yea, 0)).toBe(57);
    expect(guilty.reduce((a, t) => a + t.nay, 0)).toBe(43);
    expect(guilty.every((t) => t.other === 0)).toBe(true);
    // A tie the Vice President broke: 100 members, 48-48.
    expect(stored[5]).toMatchObject({ votes: 100, yea_total: 48, nay_total: 48 });
    expect((await votesOf(1)).find((v) => v.lis === 'Z9S428')).toMatchObject({ position: 'Nay', position_raw: 'Nay', party: 'D' });
    const { rows: [sf] } = await admin.query(
      'SELECT current_sha256, parser_version, upstream_version FROM ops.source_files WHERE source = $1 AND natural_key = $2',
      [s.cfg.source, `senate/${CONGRESS}/1/1`]
    );
    expect(sf).toEqual({ current_sha256: stored[0].src_sha256, parser_version: PARSER_VERSION, upstream_version: `"v1-${synthetic(fixtureOf(1), 1).length}"` });
  });

  it('a 304 on the menu still yields a manifest of N keys; a vote missing from the database fails the run', async () => {
    const s = await setup();
    const server = upstream();
    expect(await fullRun(s, server)).toMatchObject({ status: 'succeeded' });
    // Vote 5 is lost from the database; nothing upstream changed, so the menu answers 304 and nothing is re-armed.
    await admin.query(`DELETE FROM voting.roll_calls WHERE chamber = 'senate' AND congress = $1 AND roll_call_number = 5`, [CONGRESS]);
    const second = await fullRun(s, server);
    // The second menu request was conditional (the stored ETag) and answered 304; the manifest came from R2.
    expect(server.inits.filter((i) => new Headers(i.headers).has('if-none-match'))).toHaveLength(1);
    expect(server.counts.get(menuUrl(CONGRESS, 1))).toBe(2);
    const { rows: manifests } = await admin.query(
      'SELECT expected_count::int AS n FROM ops.source_manifests WHERE run_id = $1', [second.run_id]
    );
    expect(manifests).toEqual([{ n: SESSION_VOTES }]);
    expect([second.status, second.error]).toEqual([
      'failed',
      `assertions failed: ${s.cfg.source}.unmapped_vote_types senate/${CONGRESS}/1: expected 12, actual 11; ` +
        `${s.cfg.source}.votes senate/${CONGRESS}/1: expected 12, actual 11`,
    ]);
    const { rows: [detail] } = await admin.query(
      `SELECT detail->'missing' AS missing FROM ops.count_assertions WHERE run_id = $1 AND check_name = $2`,
      [second.run_id, `${s.cfg.source}.votes`]
    );
    expect(detail.missing).toEqual([`senate/${CONGRESS}/1/5`]);
    expect(server.votes(5)).toBe(1);
  });

  it('a listed vote answering 301 is retried, never stored; a vote holding another vote, or too large, dead-letters', async () => {
    const s = await setup();
    const server = upstream({
      body: (n) => {
        if (n === 7) return moved();
        if (n === 8) return synthetic(fixtureOf(9), 9);
        if (n === 9) return `${synthetic(fixtureOf(9), 9)}<!--${'x'.repeat(3 * 1024 * 1024)}-->`;
        return null;
      },
    });
    await plan(s, server.fetch);
    await drain(s, server.fetch);
    const seven = await itemOf(s, 7);
    expect(seven.status).toBe('pending');
    expect(seven.attempts).toBeGreaterThanOrEqual(1);
    expect(seven.last_error).toBe(
      `SenateVoteMissingError: ${voteUrl({ congress: CONGRESS, session: 1, vote: 7 })} answered 301 (not available), though the menu lists it`
    );
    expect(await rollRow(7)).toBeUndefined();
    const { rows: files } = await admin.query('SELECT natural_key FROM ops.source_files WHERE source = $1 AND natural_key = $2', [
      s.cfg.source, `senate/${CONGRESS}/1/7`,
    ]);
    expect(files).toEqual([]);
    expect(await itemOf(s, 8)).toMatchObject({
      status: 'dead',
      last_error: `SenateParseError: ${voteUrl({ congress: CONGRESS, session: 1, vote: 8 })} holds congress ${CONGRESS} session 1 vote 9, not senate/${CONGRESS}/1/8`,
    });
    expect(await itemOf(s, 9)).toMatchObject({
      status: 'dead', attempts: 1,
      last_error: `ResponseTooLargeError: response from ${voteUrl({ congress: CONGRESS, session: 1, vote: 9 })} is larger than 2097152 B`,
    });
    expect(server.votes(9)).toBe(1);
    expect((await rolls()).map((r) => r.n)).toEqual([1, 2, 3, 4, 5, 6, 10, 11, 12]);
  }, 20_000);

  it('a vote naming an unknown lis_member_id dead-letters at once, naming it; the rest are written; a recent re-check recovers it', async () => {
    const s = await setup();
    // Vote 4 (menu date 3589-01-07) names Z9S999, whom no member holds (one lis_member_id mechanically rewritten).
    const server = upstream({
      body: (n) => (n === 4 ? synthetic(fixtureOf(4), 4).replace(/<lis_member_id>Z9S\d+<\/lis_member_id>/, '<lis_member_id>Z9S999</lis_member_id>') : null),
    });
    const [planned] = await plan(s, server.fetch);
    await drain(s, server.fetch);
    expect(await itemOf(s, 4)).toMatchObject({
      status: 'dead', attempts: 1, last_error: `SenateDataError: senate/${CONGRESS}/1/4: unknown lis_member_ids Z9S999`,
    });
    expect((await rolls()).map((r) => r.n)).toEqual([1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12]);
    await finalize(s);
    expect(await getRun(admin, planned.runId)).toMatchObject({
      status: 'failed', phase: 'votes', error: `dead items in phase votes: ${s.cfg.kind} senate/${CONGRESS}/1/4`,
    });

    // Weeks later, not a Sunday: still dead, and the run fails naming it again.
    expect((await fullRun(s, server)).error).toBe(`dead items in phase votes: ${s.cfg.kind} senate/${CONGRESS}/1/4`);
    expect(await itemOf(s, 4)).toMatchObject({ status: 'dead', version: P });

    // Within 14 days of the menu's date for vote 4, once the member is loaded, the nightly re-check re-arms and writes it.
    const menuDate = /<vote_number>00004<\/vote_number>\s*<vote_date>(\d+)-Jan<\/vote_date>/.exec(menuText)![1];
    await addMembers([{ lis: 'Z9S999', bioguide: 'Z969999' }]);
    const recent = new Date(Date.UTC(YEAR, 0, Number(menuDate) + 10, 9));
    expect(recent.getUTCDay()).not.toBe(0);
    const recovered = await fullRun(s, server, recent);
    expect([recovered.status, recovered.error]).toEqual(['succeeded', null]);
    const today = recent.toISOString().slice(0, 10);
    expect(await itemOf(s, 4)).toMatchObject({ status: 'succeeded', version: `${P}/recheck-${today}` });
    expect((await rollRow(4))!.votes).toBe(parsed(4).members);
  });

  it('an lis_member_id two members hold dead-letters every vote naming it, before any write', async () => {
    const s = await setup();
    // S428 (Alsobrooks) votes only in the 119th fixtures: votes 1, 2, 7 and 8.
    await addMembers([{ lis: 'Z9S428', bioguide: 'Z969998' }]);
    const server = upstream();
    await plan(s, server.fetch);
    await drain(s, server.fetch);
    for (const n of [1, 2, 7, 8]) {
      expect(await itemOf(s, n)).toMatchObject({
        status: 'dead', last_error: `SenateDataError: senate/${CONGRESS}/1/${n}: lis_member_ids held by more than one member Z9S428`,
      });
    }
    expect((await rolls()).map((r) => r.n)).toEqual([3, 4, 5, 6, 9, 10, 11, 12]);
  });

  it('the in-item assertion catches a dropped row: that vote dead-letters, the rest of the batch is written', async () => {
    const s = await setup({
      parse: (bytes) => {
        const v = parseSenateVote(bytes);
        if (v.voteNumber === 3) v.votes.pop();
        return v;
      },
    });
    const server = upstream();
    await plan(s, server.fetch);
    await drain(s, server.fetch);
    expect(await itemOf(s, 3)).toMatchObject({
      status: 'dead', attempts: 1,
      last_error: `SenateDataError: vote senate/${CONGRESS}/1/3: 98 votes stored, 99 member elements, count sum 99`,
    });
    expect((await rolls()).map((r) => r.n)).toEqual([1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('v2 of a vote with one member removed leaves exactly v2\'s rows; positions alone change only the vote rows (xmin)', async () => {
    const s = await setup();
    const server = upstream();
    expect(await fullRun(s, server)).toMatchObject({ status: 'succeeded' });
    const before = await votesOf(1);
    const rowBefore = (await rollRow(1))!;
    expect(before).toHaveLength(100);

    // v2: vote 1 without its first member (S428, a Nay) and one nay fewer in the count.
    const v2 = synthetic(fixtureOf(1), 1)
      .replace(/\s*<member>\s*<member_full>Alsobrooks[\s\S]*?<\/member>/, '')
      .replace('<nays>35</nays>', '<nays>34</nays>');
    await reparse(s, server, 1, v2);
    expect(await itemOf(s, 1)).toMatchObject({ status: 'succeeded' });
    const after = await votesOf(1);
    expect(after).toHaveLength(99);
    expect(before.map((v) => v.lis).filter((l) => !after.some((a) => a.lis === l))).toEqual(['Z9S428']);
    expect((await rollRow(1))!.nay_total).toBe(34);
    expect((await partyTotals(1)).find((t) => t.party === 'D')!.nay).toBe(
      before.filter((v) => v.party === 'D' && v.position === 'Nay').length - 1
    );

    // Two members' positions swapped (a Nay and a Not Voting): totals unchanged, the roll_calls row untouched.
    const original = synthetic(fixtureOf(2), 2);
    const p = parseSenateVote(new TextEncoder().encode(original));
    const nay = p.votes.find((v) => v.position === 'Nay')!.lis;
    const absent = p.votes.find((v) => v.position === 'Not Voting')!.lis;
    const swap = (text: string, lis: string, from: string, to: string) =>
      text.replace(new RegExp(`<vote_cast>${from}</vote_cast>(\\s*<lis_member_id>${lis}</lis_member_id>)`), `<vote_cast>${to}</vote_cast>$1`);
    const swapped = swap(swap(original, nay, 'Nay', 'Not Voting'), absent, 'Not Voting', 'Nay');
    expect(swapped).not.toBe(original);
    const two = (await rollRow(2))!;
    const votesTwo = await votesOf(2);
    const fetches = server.total();
    await reparse(s, server, 2, swapped);
    expect(server.total()).toBe(fetches); // forced: no upstream request
    expect((await rollRow(2))!.xmin).toBe(two.xmin);
    const changed = (await votesOf(2)).filter((v, i) => v.xmin !== votesTwo[i].xmin).map((v) => [v.lis, v.position]);
    expect(changed.sort()).toEqual([[absent, 'Nay'], [nay, 'Not Voting']].sort());
    expect(rowBefore.xmin).not.toBe((await rollRow(1))!.xmin);
  });

  it('v2 of a vote without a party\'s members drops that party\'s totals row; the unchanged parties\' rows are untouched (xmin)', async () => {
    const s = await setup();
    const server = upstream();
    expect(await fullRun(s, server)).toMatchObject({ status: 'succeeded' });
    const totals = async () =>
      (
        await admin.query<{ party: string; yea: number; nay: number; xmin: string }>(
          `SELECT t.party, t.yea, t.nay, t.xmin::text
             FROM voting.roll_call_party_totals t JOIN voting.roll_calls r ON r.id = t.roll_call_id
            WHERE r.chamber = 'senate' AND r.congress = $1 AND r.roll_call_number = 1 ORDER BY t.party`,
          [CONGRESS]
        )
      ).rows;
    const before = await totals();
    expect(before.map((t) => [t.party, t.yea, t.nay])).toEqual([['D', 6, 33], ['I', 1, 1], ['R', 43, 1]]);

    // v2: vote 1 without its two Independents (King, a Yea; Sanders, a Nay), and the count one yea and one nay fewer.
    const v2 = synthetic(fixtureOf(1), 1)
      .replace(/\s*<member>\s*<member_full>King \(I-ME\)[\s\S]*?<\/member>/, '')
      .replace(/\s*<member>\s*<member_full>Sanders \(I-VT\)[\s\S]*?<\/member>/, '')
      .replace('<yeas>50</yeas>', '<yeas>49</yeas>')
      .replace('<nays>35</nays>', '<nays>34</nays>');
    await reparse(s, server, 1, v2);
    expect(await itemOf(s, 1)).toMatchObject({ status: 'succeeded' });
    expect((await votesOf(1)).map((v) => v.party)).not.toContain('I');
    // No I row is left behind, and the D and R rows, whose values didn't change, are the same row versions.
    expect(await totals()).toEqual(before.filter((t) => t.party !== 'I'));
  });

  it('a reparse that changes the question drops the old vote type until the link phase maps the new one', async () => {
    const s = await setup();
    const server = upstream();
    expect(await fullRun(s, server)).toMatchObject({ status: 'succeeded' });
    expect((await rollRow(1))!.vote_type_code).toBe('nomination');
    await reparse(s, server, 1, synthetic(fixtureOf(1), 1).replace('<question>On the Nomination</question>', '<question>On the Amendment</question>'));
    expect((await rollRow(1))!).toMatchObject({ vote_question: 'On the Amendment', vote_type_code: null });
    await linkVoteTypes(admin);
    expect((await rollRow(1))!.vote_type_code).toBe('amendment');
  });

  it('re-checks: votes the menu dates in the last 14 days nightly, the whole session on Sundays, everything on a parser bump', async () => {
    const s = await setup();
    const server = upstream();
    expect(await fullRun(s, server)).toMatchObject({ status: 'succeeded' });
    const fetched = () => Array.from({ length: SESSION_VOTES }, (_, i) => server.votes(i + 1));
    expect(fetched()).toEqual(Array(SESSION_VOTES).fill(1));

    // The menu's dates for votes 1..12, and a weekday on which only the later ones are within 14 days.
    const dates = new Map(
      [...syntheticMenu(SESSION_VOTES).matchAll(/<vote_number>(\d+)<\/vote_number>\s*<vote_date>(\d+)-Jan<\/vote_date>/g)]
        .map((m) => [Number(m[1]), `${YEAR}-01-${m[2].padStart(2, '0')}`])
    );
    expect(dates.size).toBe(SESSION_VOTES);
    const last = [...dates.values()].sort().at(-1)!;
    const weekday = new Date(Date.parse(`${last}T09:00:00Z`) + 14 * 86_400_000);
    if (weekday.getUTCDay() === 0) weekday.setUTCDate(weekday.getUTCDate() + 1);
    const since = new Date(weekday.getTime() - 14 * 86_400_000).toISOString().slice(0, 10);
    const due = [...dates].filter(([, d]) => d >= since).map(([n]) => n).sort((a, b) => a - b);
    expect(due.length).toBeGreaterThan(0);
    expect(due.length).toBeLessThan(SESSION_VOTES);
    const today = weekday.toISOString().slice(0, 10);
    expect(await fullRun(s, server, weekday)).toMatchObject({ status: 'succeeded' });
    for (const i of await items(s)) {
      const n = Number(i.natural_key.split('/')[3]);
      expect(i.version, i.natural_key).toBe(due.includes(n) ? `${P}/recheck-${today}` : P);
      if (due.includes(n)) expect(i.result).toEqual({ skipped: 'unchanged' });
    }
    expect(fetched()).toEqual(Array.from({ length: SESSION_VOTES }, (_, i) => (due.includes(i + 1) ? 2 : 1)));

    // A Sunday in the session's year: every vote of the session.
    const sunday = new Date(`${YEAR}-03-05T09:00:00Z`);
    expect(sunday.getUTCDay()).toBe(0);
    expect(await fullRun(s, server, sunday)).toMatchObject({ status: 'succeeded' });
    expect((await items(s)).every((i) => i.version === `${P}/recheck-${YEAR}-03-05`)).toBe(true);
    expect(fetched()).toEqual(Array.from({ length: SESSION_VOTES }, (_, i) => (due.includes(i + 1) ? 3 : 2)));

    // A parser bump: every vote re-armed forced from R2, rewritten under the next version, no upstream request.
    const next = PARSER_VERSION + 1;
    const bumped = { ...s.cfg, parserVersion: next };
    const bumpRegistry = new Registry({ stepKind: s.registry.stepKind, assertKind: s.registry.assertKind });
    bumpRegistry.defineGroup({ ...s.registry.group(s.cfg.group), phases: [
      { name: 'votes', enqueue: senateEnqueue(bumped) },
      { name: 'link', step: async (c) => void (await linkVoteTypes(c)) },
      { name: 'assert' },
    ] });
    registerSenate(bumpRegistry, bumped);
    const before = fetched();
    expect(await fullRun({ ...s, cfg: bumped, registry: bumpRegistry }, server)).toMatchObject({ status: 'succeeded' });
    expect(fetched()).toEqual(before);
    for (const i of await items(s)) expect(i).toMatchObject({ status: 'succeeded', version: `p${next}`, payload: { force: true } });
    const { rows } = await admin.query('SELECT DISTINCT parser_version FROM ops.source_files WHERE source = $1', [s.cfg.source]);
    expect(rows).toEqual([{ parser_version: next }]);
  });

  it('a class 22/23 refusal of the batch statement is isolated vote by vote (savepoints): only the bad vote dead-letters', async () => {
    // Vote 5's parsed time is made impossible after the parser's checks (the parser alone would refuse it).
    const s = await setup({
      parse: (bytes) => {
        const v = parseSenateVote(bytes);
        if (v.voteNumber === 5) v.voteTime = '24:30';
        return v;
      },
    });
    const server = upstream();
    await plan(s, server.fetch);
    await drain(s, server.fetch);
    const five = await itemOf(s, 5);
    expect(five).toMatchObject({ status: 'dead', attempts: 1 });
    expect(five.last_error).toMatch(new RegExp(`^SenateDataError: vote senate/${CONGRESS}/1/5: SQLSTATE 22008: `));
    expect((await rolls()).map((r) => r.n)).toEqual([1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('a batch fetches only while the lane has wall time left: the rest are deferred at once, their attempt given back', async () => {
    const s = await setup();
    const server = upstream();
    await plan(s, server.fetch);
    // Every vote's GET takes 100 s on the lane's clock; with an 8-minute lane lease fetching must stop by 6 minutes.
    let clock = NOW.getTime();
    const slow = (async (input: RequestInfo | URL, init?: RequestInit) => {
      clock += 100_000;
      return server.fetch(input, init);
    }) as typeof fetch;
    const c = await connect();
    try {
      const result = await runLaneTick(c, env, {
        pool: s.pool, lanes: 1, reapKinds: [s.cfg.kind], laneLeaseSeconds: 8 * 60, now: () => new Date(clock),
        handlersForLane: () => [s.registry.handler(s.cfg.kind)], fetch: slow,
      });
      expect(result).toMatchObject({ batches: 1, items: 10 });
    } finally {
      await endClient(c);
    }
    const after = await items(s);
    const written = after.filter((i) => i.status === 'succeeded');
    const deferred = after.filter((i) => i.last_error !== null);
    expect([written.length, deferred.length]).toEqual([4, 6]);
    for (const i of deferred) expect(i, i.natural_key).toMatchObject({ status: 'pending', attempts: 0, last_error: FETCH_DEADLINE_PASSED });
    expect((await rolls()).map((r) => r.n)).toEqual(written.map((i) => Number(i.natural_key.split('/')[3])));
  });

  it('a session running into January: the re-check dates the votes after the December step in the next year', async () => {
    const s = await setup();
    // Mechanically: the synthetic 901/1 menu re-dated so votes 1–10 fall on December 1–10 and votes 11 and 12 on
    // January 1 and 2 (the session sat into the next year, as 116/2 did).
    const menu = () =>
      syntheticMenu(SESSION_VOTES).replace(
        /(<vote_number>(\d+)<\/vote_number>\s*<vote_date>)\d+-Jan/g,
        (_, head: string, num: string) => (Number(num) <= 10 ? `${head}${num.slice(-2)}-Dec` : `${head}${String(Number(num) - 10).padStart(2, '0')}-Jan`)
      );
    expect(menu()).toMatch(/<vote_number>00012<\/vote_number>\s*<vote_date>02-Jan</);
    expect(menu()).toMatch(/<vote_number>00010<\/vote_number>\s*<vote_date>10-Dec</);
    const server = upstream({ menu });
    // Its second session's menu doesn't exist yet: "zero so far" in January.
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === menuUrl(CONGRESS, 2) ? moved() : server.fetch(input, init)) as typeof fetch;
    // 3590-01-10: within 14 days of January 1 and 2 of 3590 (and not of December 1–10 of 3589); not a Sunday.
    const now = new Date(`${YEAR + 1}-01-10T09:00:00Z`);
    expect(now.getUTCDay()).not.toBe(0);
    await plan(s, fetchImpl, now);
    expect((await items(s)).map((i) => [Number(i.natural_key.split('/')[3]), i.version])).toEqual(
      Array.from({ length: SESSION_VOTES }, (_, i) => [i + 1, i + 1 > 10 ? `${P}/recheck-${YEAR + 1}-01-10` : P])
    );
  });

  it('a menu body that cannot be used never becomes the current one: the run fails, the next request sends the good validators', async () => {
    const s = await setup();
    let body = syntheticMenu(SESSION_VOTES);
    const server = upstream({ menu: () => body });
    expect(await fullRun(s, server)).toMatchObject({ status: 'succeeded' });
    const good = `"menu-${body.length}"`;
    // Cut short at an entry boundary, as a dropped connection could leave it: the newest seven votes and no closing
    // tags. The well-formedness check refuses it (the XML parser alone would read a menu of seven votes).
    body = syntheticMenu(SESSION_VOTES).replace(/<vote>\s*<vote_number>00005<\/vote_number>[\s\S]*$/, '');
    const [failed] = await plan(s, server.fetch);
    expect(failed.failed).toBe(
      `vote_menu_${CONGRESS}_1.xml: not well-formed XML (InvalidXml, line 1): Invalid '[ "vote_summary", "votes"]' found.`
    );
    expect((await getRun(admin, failed.runId))!.status).toBe('failed');
    const { rows: [current] } = await admin.query(
      'SELECT current_sha256 FROM ops.source_files WHERE source = $1 AND natural_key = $2', [s.cfg.menuSource, `senate/${CONGRESS}/1`]
    );
    expect(current.current_sha256).toBe(await sha256Hex(new TextEncoder().encode(syntheticMenu(SESSION_VOTES))));

    // Upstream is whole again: the conditional GET carries the good body's ETag, so it answers 304.
    body = syntheticMenu(SESSION_VOTES);
    expect(await fullRun(s, server)).toMatchObject({ status: 'succeeded' });
    const sent = server.inits.map((i) => new Headers(i.headers).get('if-none-match')).filter((v) => v !== null);
    expect(sent).toEqual([good, good]);
  });

  it('a votes phase that drops the Senate enqueue fails the run at assert, naming the Senate checks', async () => {
    const s = await setup();
    const house = itName('house.rolls');
    sources.push(house);
    // The same group, its votes phase without the Senate call: a stand-in for the House's enqueue records its manifest.
    const registry = new Registry({ stepKind: s.registry.stepKind, assertKind: s.registry.assertKind });
    registry.defineGroup({ ...s.registry.group(s.cfg.group), phases: [
      {
        name: 'votes',
        enqueue: async (c, run, ctx) =>
          void (await putManifest(c, ctx.deps, { runId: run.run_id, source: house, scope: `house/${CONGRESS}/1`, keys: ['x'] })),
      },
      { name: 'link', step: async (c) => void (await linkVoteTypes(c)) },
      { name: 'assert' },
    ] });
    registerSenate(registry, s.cfg);
    registry.registerCheck(s.cfg.group, { name: house, source: house, keyQuery: 'SELECT 1' });
    registry.validate();
    const run = await fullRun({ ...s, registry }, upstream());
    expect([run.status, run.error]).toEqual([
      'failed',
      `run ${run.run_id} recorded no manifest for registered check(s) ${s.cfg.source}.unmapped_vote_types (source ${s.cfg.source}.votes), ` +
        `${s.cfg.source}.votes (source ${s.cfg.source}.votes); nothing would assert them`,
    ]);
  });
});
