import { env } from 'cloudflare:test';
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { guardRaw, rawKey } from '../src/archive';
import { houseYear } from '../src/calendar';
import { sha256Hex } from '../src/fetch';
import { runFinalizer } from '../src/finalizer';
import { runLaneTick, type Deps } from '../src/lanes';
import { parseHouseRoll } from '../src/parse/house-clerk';
import { runPlanner } from '../src/planner';
import { Registry } from '../src/registry';
import { getRun, RunFailure } from '../src/runs';
import {
  CONGRESS_API_BASE_URL,
  FETCH_DEADLINE_PASSED,
  PARSER_VERSION,
  crossCheckCount,
  houseChecks,
  houseEnqueue,
  probeEnd,
  probeSession,
  registerHouse,
  rollKey,
  rollUrl,
  rollVersion,
  upsertVotesSql,
  type HouseConfig,
} from '../src/sources/house';
import { linkVoteTypes, normalizeQuestion, syncVoteTypes, VOTE_TYPE_MAP, type VoteTypeMap } from '../src/vote-types';
import quorumText from './fixtures/clerk.house.gov/evs/2025/roll001.xml?raw';
import speakerText from './fixtures/clerk.house.gov/evs/2025/roll002.xml?raw';
import roll010 from './fixtures/clerk.house.gov/evs/2025/roll010.xml?raw';
import fullText from './fixtures/clerk.house.gov/evs/2025/roll018.xml?raw';
import ayeNoText from './fixtures/clerk.house.gov/evs/2025/roll021.xml?raw';
import amendmentText from './fixtures/clerk.house.gov/evs/2025/roll079.xml?raw';
import censureText from './fixtures/clerk.house.gov/evs/2025/roll062.xml?raw';
import roll999 from './fixtures/clerk.house.gov/evs/2025/roll999.xml?raw';
import roll1023 from './fixtures/clerk.house.gov/evs/2023/roll1023.xml?raw';
import { connect, DB_TESTS, endClient, fakeDb, fixtureServer, itName, recordingLogger, testDeps, type Route } from './helpers';

const suspensionText = roll010;

const OFFLINE_CFG: HouseConfig = {
  kind: 'it.house.offline', source: 'it.house.offline', bucket: null, apiBucket: null, group: 'it.congress', phase: 'votes',
};

/**
 * A Clerk that answers like the real one for any roll of the session: a Range GET gets 206 and the slice; a missing
 * roll numbered 1–999 the 65-byte body, one numbered 1000 or above a 404 with the whole 91,945-byte HTML page (the
 * Range ignored, as measured 2026-12-11). `extra` can answer otherwise (by roll and per-URL request number). Counts
 * requests per URL.
 */
function clerk(congress: number, session: 1 | 2, last: number, extra: (roll: number, n: number) => string | null = () => null) {
  const prefix = rollUrl({ congress, session, roll: 0 }).replace(/roll000\.xml$/, 'roll');
  const counts = new Map<string, number>();
  const inits: RequestInit[] = [];
  const urls: string[] = [];
  const route: Route = (req, n) => {
    const roll = Number(/roll(\d+)\.xml$/.exec(req.url)![1]);
    const answer = extra(roll, n);
    if (answer === null && roll > last && roll >= 1000) {
      const page = new TextEncoder().encode(roll1023);
      return new Response(page, {
        status: 404, headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': String(page.byteLength) },
      });
    }
    const body = answer ?? (roll <= last ? roll010 : roll999);
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range') ?? '');
    if (!range) return new Response(body, { headers: { 'content-type': 'application/xml; charset=UTF-8' } });
    const bytes = new TextEncoder().encode(body);
    const end = Math.min(Number(range[2]), bytes.length - 1);
    return new Response(bytes.slice(Number(range[1]), end + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${range[1]}-${end}/${bytes.length}`, 'content-type': 'application/xml; charset=UTF-8' },
    });
  };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(prefix)) throw new Error(`clerk: no route for ${url}`);
    const n = (counts.get(url) ?? 0) + 1;
    counts.set(url, n);
    inits.push(init ?? {});
    urls.push(url);
    return route(new Request(url, init), n);
  }) as typeof fetch;
  return { fetch: fetchImpl, counts, inits, urls, total: () => [...counts.values()].reduce((a, b) => a + b, 0) };
}

/** fakeDb, with the session's highest loaded roll. */
const probeDb = (highest = 0) => fakeDb((text) => (/max\(roll_call_number\)/.test(text) ? [{ n: highest }] : []));

describe('the House probe', () => {
  it('finds the last roll of a gap-free session from 0 and from the highest loaded roll, confirming the end twice', async () => {
    for (const last of [0, 1, 2, 5, 362, 724]) {
      for (const start of [0, Math.floor(last / 2), last]) {
        const asked: number[] = [];
        const n = await probeEnd(start, async (roll) => (asked.push(roll), roll <= last));
        expect(n, `last ${last} from ${start}`).toBe(last);
        // N+1 and N+2 were the last two questions, after N+1 had already missed once in the search.
        expect(asked.slice(-2)).toEqual([last + 1, last + 2]);
        expect(asked.filter((r) => r === last + 1)).toHaveLength(2);
        expect(asked.length).toBeLessThanOrEqual(2 * Math.ceil(Math.log2(last + 2)) + 3);
      }
    }
  });

  it('through fetchSource: Range GETs of 256 bytes against a gap-free Clerk find N (362 in 2025)', async () => {
    const server = clerk(901, 1, 362);
    const db = probeDb();
    const n = await probeSession(testDeps({ fetch: server.fetch }), db as unknown as Client, OFFLINE_CFG, 'run-1', 901, 1);
    expect(n).toBe(362);
    expect(server.inits.every((i) => new Headers(i.headers).get('range') === 'bytes=0-255')).toBe(true);
    expect(server.counts.get(rollUrl({ congress: 901, session: 1, roll: 363 }))).toBe(2);
    expect(server.counts.get(rollUrl({ congress: 901, session: 1, roll: 364 }))).toBe(1);
    // Doubling 1, 3, 7 … 511 (a miss), binary search 255–511, then 363 again and 364.
    expect(server.total()).toBe(19);
    // Each probe is in ops.fetch_log under the roll's key.
    const logged = db.params.filter((_, i) => /INSERT INTO ops.fetch_log/.test(db.sql[i]));
    expect(logged).toHaveLength(19);
    expect(logged[0].slice(1, 4)).toEqual([OFFLINE_CFG.kind, rollKey({ congress: 901, session: 1, roll: 1 }), rollUrl({ congress: 901, session: 1, roll: 1 })]);
  });

  it('from the highest loaded roll it asks only N+1, N+1 again and N+2', async () => {
    const server = clerk(901, 2, 341);
    const n = await probeSession(testDeps({ fetch: server.fetch }), probeDb(341) as unknown as Client, OFFLINE_CFG, null, 901, 2);
    expect(n).toBe(341);
    expect([...server.counts.entries()]).toEqual([
      [rollUrl({ congress: 901, session: 2, roll: 342 }), 2],
      [rollUrl({ congress: 901, session: 2, roll: 343 }), 1],
    ]);
  });

  it('refuses to stop at a single transient miss: of the last roll, or of a roll the doubling lands on', async () => {
    // The Clerk answers the 65-byte body once for an existing roll, then the roll.
    for (const flaky of [362, 255, 361]) {
      const server = clerk(901, 1, 362, (roll, n) => (roll === flaky && n === 1 ? roll999 : null));
      const n = await probeSession(testDeps({ fetch: server.fetch }), probeDb() as unknown as Client, OFFLINE_CFG, null, 901, 1);
      expect(n, `transient miss at ${flaky}`).toBe(362);
      expect(server.counts.get(rollUrl({ congress: 901, session: 1, roll: flaky }))).toBeGreaterThanOrEqual(2);
    }
  });

  it('an empty session is 0 after N+1 and N+2 miss', async () => {
    const server = clerk(902, 1, 0);
    expect(await probeSession(testDeps({ fetch: server.fetch }), probeDb() as unknown as Client, OFFLINE_CFG, null, 902, 1)).toBe(0);
    expect(server.total()).toBe(3);
  });

  it("crosses roll 999 to the Clerk's 404 page as a miss: N = 724 (from 0 the doubling asks 1023) and N = 1186", async () => {
    // The first deployed run (2026-12-11) failed here: 2023 roll1023's 404 page is 91,945 B, past the probe's 4096.
    for (const last of [724, 1186]) {
      const server = clerk(901, 1, last);
      const db = probeDb();
      const n = await probeSession(testDeps({ fetch: server.fetch }), db as unknown as Client, OFFLINE_CFG, null, 901, 1);
      expect(n, `last ${last}`).toBe(last);
      expect(server.counts.get(rollUrl({ congress: 901, session: 1, roll: 1023 }))).toBe(1);
      expect(server.counts.get(rollUrl({ congress: 901, session: 1, roll: last + 1 }))).toBe(2);
      const logged = db.params.filter((_, i) => /INSERT INTO ops.fetch_log/.test(db.sql[i]));
      // Each 404 is a miss read to the probe's 4096 B and no further (724: only 1023; 1186: every miss past it).
      const notFound = logged.filter((p) => p[4] === 404).map((p) => p[6]);
      expect(notFound.length).toBeGreaterThan(0);
      expect(new Set(notFound)).toEqual(new Set([4096]));
    }
  });

  it('a 200 to a probe\'s Range GET (the whole file) fails the run at once: final, not retried', async () => {
    let calls = 0;
    const whole = (async () => {
      calls++;
      return new Response(roll010, { headers: { 'content-type': 'application/xml; charset=UTF-8' } });
    }) as typeof fetch;
    const error = await probeSession(testDeps({ fetch: whole }), probeDb() as unknown as Client, OFFLINE_CFG, null, 901, 1)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunFailure);
    expect((error as Error).message).toBe(
      'house probe 901/1: RangeNotHonouredError: https://clerk.house.gov/evs/3589/roll001.xml answered 200 to Range: bytes=0-255, not 206'
    );
    expect(calls).toBe(1);
  });

  it('a Clerk that never misses is stopped after a bounded number of requests', async () => {
    const server = clerk(901, 1, 0, () => roll010);
    const error = await probeSession(testDeps({ fetch: server.fetch }), probeDb() as unknown as Client, OFFLINE_CFG, null, 901, 1)
      .catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/more than 64 requests/);
  });
});

describe('the Congress.gov count cross-check', () => {
  const url = `${CONGRESS_API_BASE_URL}house-vote/901/1?limit=1&format=json`;
  const api = (count: unknown) =>
    fixtureServer({ [url]: () => Response.json({ houseRollCallVotes: [], pagination: { count } }) });
  const keyed = (key: string | undefined) => ({ ...env, CONGRESS_API_KEY: key }) as unknown as Env;

  it('sends the key as X-Api-Key (never in the URL or fetch_log); equal counts pass', async () => {
    const server = api(362);
    const db = fakeDb();
    const count = await crossCheckCount(testDeps({ fetch: server.fetch, env: keyed('SUPERSECRETVALUE') }), db as unknown as Client, OFFLINE_CFG, null, 901, 1, 362);
    expect(count).toBe(362);
    expect(new Headers(server.inits[0].headers).get('x-api-key')).toBe('SUPERSECRETVALUE');
    expect(JSON.stringify(db.params)).not.toContain('SUPERSECRETVALUE');
  });

  it('a higher count fails the run (the probe stopped early); a lower one only warns', async () => {
    const deps = (server: ReturnType<typeof api>, log = recordingLogger()) =>
      testDeps({ fetch: server.fetch, env: keyed('k'), log });
    const early = await crossCheckCount(deps(api(363)), fakeDb() as unknown as Client, OFFLINE_CFG, null, 901, 1, 362)
      .catch((e: unknown) => e);
    expect(early).toBeInstanceOf(RunFailure);
    expect((early as Error).message).toBe('house 901/1: Congress.gov counts 363 roll calls, the probe found 362 (it stopped early)');
    const log = recordingLogger();
    expect(await crossCheckCount(deps(api(300), log), fakeDb() as unknown as Client, OFFLINE_CFG, null, 901, 1, 362)).toBe(300);
    expect(log.lines.find((l) => l.event === 'house_count_api_behind')).toMatchObject({
      level: 'warn', fields: { congress: 901, session: 1, probed: 362, api: 300 },
    });
  });

  it('JSON without a count is an error (retried), never a count of 0', async () => {
    const error = await crossCheckCount(testDeps({ fetch: api(undefined).fetch, env: keyed('k') }), fakeDb() as unknown as Client, OFFLINE_CFG, null, 901, 1, 0)
      .catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(RunFailure);
    expect((error as Error).message).toMatch(/no pagination.count/);
  });

  describe('a session Congress.gov has nothing for yet (120/1)', () => {
    const url120 = `${CONGRESS_API_BASE_URL}house-vote/120/1?limit=1&format=json`;
    const notFound = () => fixtureServer({ [url120]: () => Response.json({ error: { message: 'not found' } }, { status: 404 }) });
    const zero = () => fixtureServer({ [url120]: () => Response.json({ houseRollCallVotes: [], pagination: { count: 0 } }) });
    /** The last instant of 120/1's empty-is-OK window, and its end (2027-02-15 00:00 UTC). */
    const inside = new Date('2027-02-14T23:59:59Z');
    const after = new Date('2027-02-15T00:00:00Z');
    const check = (server: ReturnType<typeof fixtureServer>, now: Date, probed: number, log = recordingLogger()) =>
      crossCheckCount(testDeps({ fetch: server.fetch, env: keyed('k'), log, now: () => now }), fakeDb() as unknown as Client, OFFLINE_CFG, null, 120, 1, probed);

    it('inside the window a 404 or a count of 0 is "zero so far", with a warning', async () => {
      for (const [server, httpStatus] of [[notFound(), 404], [zero(), 200]] as const) {
        for (const probed of [0, 3]) {
          const log = recordingLogger();
          expect(await check(server, inside, probed, log), `${httpStatus} probed ${probed}`).toBe(0);
          expect(log.lines.filter((l) => l.event === 'house_count_zero_so_far')).toEqual([
            { level: 'warn', event: 'house_count_zero_so_far', fields: { congress: 120, session: 1, probed, httpStatus } },
          ]);
        }
      }
    });

    it('after the window a 404 fails the run with a clear message', async () => {
      const error = await check(notFound(), after, 0).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RunFailure);
      expect((error as Error).message).toBe(
        'house-vote/120/1: Congress.gov answered 404 after the session\'s empty-is-OK window closed (2027-02-15): ' +
          'the House count cross-check cannot run'
      );
      // A count of 0 after the window is no special case: below the probe it warns as before, and an empty session is
      // the assertion's to judge (emptyIsOk).
      const log = recordingLogger();
      expect(await check(zero(), after, 3, log)).toBe(0);
      expect(log.lines.map((l) => l.event)).toEqual(['house_count_api_behind']);
    });
  });

  it('no key, or DEMO_KEY, fails the run before any request', async () => {
    for (const key of [undefined, '', 'DEMO_KEY']) {
      const server = api(1);
      const error = await crossCheckCount(testDeps({ fetch: server.fetch, env: keyed(key) }), fakeDb() as unknown as Client, OFFLINE_CFG, null, 901, 1, 1)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RunFailure);
      expect(server.total()).toBe(0);
    }
  });
});

describe('the House assertions', () => {
  it('every manifest roll stored, every one with a vote type; an empty session passes only while the calendar allows', () => {
    const checks = houseChecks({ source: 'house.clerk' });
    expect(checks.map((c) => [c.name, c.source])).toEqual([
      ['house.clerk.rolls', 'house.clerk.rolls'],
      ['house.clerk.unmapped_vote_types', 'house.clerk.rolls'],
    ]);
    for (const c of checks) {
      expect(c.emptyIsOk?.('house/120/1', new Date('2027-02-14T12:00:00Z'))).toBe(true);
      expect(c.emptyIsOk?.('house/120/1', new Date('2027-02-15T00:00:00Z'))).toBe(false);
    }
    expect(checks[1].keyQuery).toMatch(/vote_type_code IS NOT NULL/);
  });
});

describe('the re-check policy (an item version per roll)', () => {
  const applied = (parserVersion: number) => ({ sha256: 'a'.repeat(64), parserVersion });
  const armed = (version: string, status = 'succeeded', payload = {}) => ({ version, status, payload });

  it('a roll never armed gets p{N}; an armed roll keeps its version, whatever it is, unless due or the parser moved', () => {
    expect(rollVersion(1, null, null, null)).toEqual({ version: 'p1', payload: {} });
    expect(rollVersion(1, armed('p1'), applied(1), null)).toEqual({ version: 'p1', payload: {} });
    // After its 14 days, a re-checked roll keeps its last recheck version: no extra re-arm.
    expect(rollVersion(1, armed('p1/recheck-2026-12-01'), applied(1), null).version).toBe('p1/recheck-2026-12-01');
    // An admin reparse's version is kept once applied.
    expect(rollVersion(1, armed('reparse-2026-12-09T00:00:00.000Z'), applied(1), null).version).toBe('reparse-2026-12-09T00:00:00.000Z');
    // Armed but never written (pending or dead): kept while its version names this parser.
    expect(rollVersion(1, armed('p1', 'dead'), null, null)).toEqual({ version: 'p1', payload: {} });
  });

  it('a due roll (voted in the last 14 days, or the current session on a Sunday) gets a new version each day', () => {
    expect(rollVersion(1, armed('p1'), applied(1), '2026-12-10')).toEqual({ version: 'p1/recheck-2026-12-10', payload: {} });
    expect(rollVersion(1, armed('p1/recheck-2026-12-10'), applied(1), '2026-12-11').version).toBe('p1/recheck-2026-12-11');
  });

  it('a parser bump re-arms every applied roll forced from its archived bytes (no upstream request)', () => {
    expect(rollVersion(2, armed('p1'), applied(1), null)).toEqual({ version: 'p2', payload: { force: true, sha256: 'a'.repeat(64) } });
    expect(rollVersion(2, armed('p1/recheck-2026-12-01'), applied(1), null).version).toBe('p2');
    // Already re-armed for the bump and not yet run: the same version, so upsertWork leaves it alone.
    expect(rollVersion(2, armed('p2', 'pending', { force: true, sha256: 'a'.repeat(64) }), applied(1), null).version).toBe('p2');
    // Applied under the new parser: kept.
    expect(rollVersion(2, armed('p2'), applied(2), null)).toEqual({ version: 'p2', payload: {} });
  });

  it('a force that has not run yet is carried into a re-arm', () => {
    const forced = armed('reparse-x', 'pending', { force: true, sha256: 'b'.repeat(64) });
    expect(rollVersion(1, forced, applied(1), '2026-12-10')).toEqual({
      version: 'p1/recheck-2026-12-10', payload: { force: true, sha256: 'b'.repeat(64) },
    });
    // Once it has run, a re-arm fetches.
    expect(rollVersion(1, { ...forced, status: 'succeeded' }, applied(1), '2026-12-10').payload).toEqual({});
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Against Postgres

/** Synthetic congress 901 stands for the 119th: its first session's URL year is 3589. */
const CONGRESS = 901;
const YEAR = houseYear(CONGRESS, 1);

/**
 * The fixtures as session 901/1, mechanically rewritten: congress 119 → 901, the action date's year 2025 → 3589 (so
 * the URL year and the vote dates agree), every bioguide → a synthetic Z95nnnn, and the roll number → its place in
 * the synthetic session (rolls 1–12: the six fixtures twice, so the session spans a full batch of 10 and a part).
 */
const REAL = [speakerText, suspensionText, quorumText, ayeNoText, amendmentText, fullText];
const BIOGUIDES = [...new Set([...REAL, censureText].flatMap((t) => [...t.matchAll(/name-id="([A-Z]\d{6})"/g)].map((m) => m[1])))].sort();
const Z = new Map(BIOGUIDES.map((b, i) => [b, `Z95${String(i + 1).padStart(4, '0')}`]));
const SESSION_ROLLS = 12;
/** The item version a roll is armed with under the shipped parser. */
const P = `p${PARSER_VERSION}`;

function synthetic(text: string, roll: number): string {
  return text
    .replace('<congress>119</congress>', `<congress>${CONGRESS}</congress>`)
    .replace(/<rollcall-num>\d+<\/rollcall-num>/, `<rollcall-num>${roll}</rollcall-num>`)
    .replace(/-2025<\/action-date>/, `-${YEAR}</action-date>`)
    .replace(/name-id="([A-Z]\d{6})"/g, (_, b: string) => `name-id="${Z.get(b)}"`);
}
const fixtureOf = (roll: number) => REAL[(roll - 1) % REAL.length];
/**
 * Each fixture's vote type after the link phase. Roll 21 asks "On Agreeing to the Resolution" on H RES 53, a special
 * rule ("Providing for consideration of the bill (H.R. 471) …"): procedural, not passage (the map's refinement).
 */
const CODES = new Map([
  [speakerText, 'election'], [suspensionText, 'passage'], [quorumText, 'quorum'], [ayeNoText, 'procedural'],
  [amendmentText, 'amendment'], [fullText, 'passage'],
]);

describe.skipIf(!DB_TESTS)('House roll calls against Postgres', () => {
  const kinds: string[] = [];
  const groups: string[] = [];
  const sources: string[] = [];
  const pools: string[] = [];
  const shas = new Set<string>();
  const mapRows: { chamber: string; question: string }[] = [];
  let admin: Client;
  /** The map every test group prepares with (the shipped map, plus what a test adds). */
  let testMap: VoteTypeMap;

  const deps = (overrides: Partial<Deps> = {}) =>
    testDeps({ raw: guardRaw(env), env: { ...env, CONGRESS_API_KEY: 'it-congress-key' } as unknown as Env, now: () => NOW, ...overrides });
  /** 3589-05-03, a Wednesday: more than 14 days after every fixture's vote (the last is 03-27), so no re-check. */
  const NOW = new Date(`${YEAR}-05-03T09:00:00Z`);

  async function setup(overrides: Partial<HouseConfig> = {}) {
    const cfg: HouseConfig = {
      kind: itName('house'), source: itName('house'), bucket: null, apiBucket: null, group: itName('congress'), phase: 'votes',
      ...overrides,
    };
    const registry = new Registry({ stepKind: itName('step'), assertKind: itName('assert') });
    kinds.push(cfg.kind, registry.stepKind, registry.assertKind);
    groups.push(cfg.group);
    sources.push(cfg.source);
    registry.defineGroup({
      name: cfg.group,
      prepare: async (c) => void mapRows.push(...(await syncVoteTypes(c, testMap)).inserted),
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
    const pool = itName('pool');
    pools.push(pool);
    await admin.query('INSERT INTO ops.drain_lanes (pool, lane) VALUES ($1, 1)', [pool]);
    return { cfg, registry, pool };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  /**
   * The Clerk for session 901/1 (rolls 1..`rolls()`; `body` may answer otherwise) and Congress.gov's count. Range GETs
   * get 206 and the slice, as from the real Clerk.
   */
  function upstream(o: { rolls?: () => number; body?: (roll: number, n: number) => string | null; count?: () => number } = {}) {
    const last = o.rolls ?? (() => SESSION_ROLLS);
    const server = clerk(CONGRESS, 1, 0, (roll, n) => o.body?.(roll, n) ?? (roll <= last() ? synthetic(fixtureOf(roll), roll) : null));
    const apiUrl = `${CONGRESS_API_BASE_URL}house-vote/${CONGRESS}/1?limit=1&format=json`;
    let apiCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === apiUrl) {
        apiCalls++;
        return Response.json({ houseRollCallVotes: [], pagination: { count: (o.count ?? last)() } });
      }
      return server.fetch(input, init);
    }) as typeof fetch;
    return { ...server, fetch: fetchImpl, apiCalls: () => apiCalls, fullFetches: (roll: number) => fullFetches(server, roll) };
  }
  /** GETs of the whole roll (no Range): the items' fetches, not the probe's. */
  function fullFetches(server: ReturnType<typeof clerk>, roll: number): number {
    const url = rollUrl({ congress: CONGRESS, session: 1, roll });
    let n = 0;
    server.inits.forEach((init, i) => {
      if (!new Headers(init.headers).has('range') && server.urls[i] === url) n++;
    });
    return n;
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
  /** Plan, then drain and finalize until the run ends (or stops moving); the run. */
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
      await admin.query<{ natural_key: string; status: string; version: string; attempts: number; max_attempts: number; payload: Record<string, unknown>; last_error: string | null; secs: number; result: Record<string, unknown> | null }>(
        `SELECT natural_key, status, version, attempts, max_attempts, payload, last_error, result,
                EXTRACT(EPOCH FROM run_after - NOW())::float AS secs
           FROM ops.work_items WHERE kind = $1
          ORDER BY split_part(natural_key, '/', 4)::int`,
        [s.cfg.kind]
      )
    ).rows;
  const itemOf = async (s: Setup, roll: number) => (await items(s)).find((i) => i.natural_key === rollKey({ congress: CONGRESS, session: 1, roll }))!;
  const rolls = async () =>
    (
      await admin.query<{ id: string; roll: number; xmin: string; vote_date: string; vote_question: string; vote_type_code: string | null; document_ref: string | null; yea_total: number | null; nay_total: number | null; present_total: number | null; not_voting_total: number | null; votes: number; src_sha256: string }>(
        `SELECT r.id, r.roll_call_number AS roll, r.xmin::text, to_char(r.vote_date, 'YYYY-MM-DD') AS vote_date, r.vote_question,
                r.vote_type_code, r.document_ref, r.yea_total, r.nay_total, r.present_total, r.not_voting_total, r.src_sha256,
                (SELECT count(*)::int FROM voting.votes v WHERE v.roll_call_id = r.id) AS votes
           FROM voting.roll_calls r WHERE r.chamber = 'house' AND r.congress = $1 ORDER BY r.roll_call_number`,
        [CONGRESS]
      )
    ).rows;
  const rollRow = async (roll: number) => (await rolls()).find((r) => r.roll === roll);
  const votesOf = async (roll: number) =>
    (
      await admin.query<{ bioguide: string; position: string; position_raw: string; party: string; xmin: string }>(
        `SELECT m.bioguide_id AS bioguide, v.position, v.position_raw, v.party_at_vote AS party, v.xmin::text
           FROM voting.votes v JOIN voting.roll_calls r ON r.id = v.roll_call_id JOIN members.members m ON m.id = v.member_id
          WHERE r.chamber = 'house' AND r.congress = $1 AND r.roll_call_number = $2 ORDER BY m.bioguide_id`,
        [CONGRESS, roll]
      )
    ).rows;
  const partyTotals = async (roll: number) =>
    (
      await admin.query<{ party: string; yea: number; nay: number; present: number; not_voting: number; other: number }>(
        `SELECT t.party, t.yea, t.nay, t.present, t.not_voting, t.other
           FROM voting.roll_call_party_totals t JOIN voting.roll_calls r ON r.id = t.roll_call_id
          WHERE r.chamber = 'house' AND r.congress = $1 AND r.roll_call_number = $2 ORDER BY t.party`,
        [CONGRESS, roll]
      )
    ).rows;
  /** Archive bytes as the item would, so a forced item can read them back. */
  async function archive(text: string): Promise<string> {
    const bytes = new TextEncoder().encode(text);
    const sha = await sha256Hex(bytes);
    shas.add(sha);
    await env.RAW.put(rawKey(sha), bytes, { customMetadata: { url: 'test', fetched_at: NOW.toISOString() } });
    return sha;
  }
  /** Every statement sent through a lane's client, with its rows. */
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

  async function addMembers(bioguides: string[]) {
    await admin.query(
      `INSERT INTO members.members (bioguide_id, first_name, last_name, full_name, party, state_code, chamber)
       SELECT b, 'Test', b, 'Test ' || b, 'Test', 'TX', 'house' FROM UNNEST($1::text[]) b
       ON CONFLICT (bioguide_id) DO NOTHING`,
      [bioguides]
    );
  }
  async function wipe() {
    await admin.query(`DELETE FROM voting.roll_calls WHERE chamber = 'house' AND congress >= 900`); // votes and totals cascade
    await admin.query(`DELETE FROM members.members WHERE bioguide_id LIKE 'Z95%'`);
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
    testMap = { house: { ...VOTE_TYPE_MAP.house }, senate: {} };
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
        `SELECT DISTINCT sha256 FROM ops.raw_objects WHERE url LIKE $1 OR url = 'test'`, [`https://clerk.house.gov/evs/${YEAR}/%`]
      );
      await admin.query('DELETE FROM ops.raw_objects WHERE sha256 = ANY($1)', [[...shas, ...raw.rows.map((r) => r.sha256)]]);
      await admin.query('DELETE FROM ops.drain_lanes WHERE pool = ANY($1)', [pools]);
    } finally {
      await endClient(admin);
    }
  });

  it('a run probes 12 rolls, arms them, writes them in batches of 10 and 2, links vote types and passes its assertions', async () => {
    const s = await setup();
    const server = upstream();
    const { calls, wrap } = recorder();
    const [planned] = await plan(s, server.fetch);

    // The probe found 12, Congress.gov agreed, and every roll is armed at p{PARSER_VERSION} with 10 attempts.
    expect(server.apiCalls()).toBe(1);
    expect((await items(s)).map((i) => [i.natural_key, i.status, i.version, i.max_attempts])).toEqual(
      Array.from({ length: SESSION_ROLLS }, (_, i) => [`house/${CONGRESS}/1/${i + 1}`, 'pending', P, 10])
    );
    const { rows: manifests } = await admin.query(
      'SELECT source, scope, expected_count::int AS n FROM ops.source_manifests WHERE run_id = $1', [planned.runId]
    );
    expect(manifests).toEqual([{ source: `${s.cfg.source}.rolls`, scope: `house/${CONGRESS}/1`, n: SESSION_ROLLS }]);

    const [{ runId }] = [planned];
    await drain(s, server.fetch, wrap);
    // Two batches, each one transaction with one roll_calls upsert; one votes statement per roll.
    expect(calls.filter((q) => q.text.includes('INSERT INTO voting.roll_calls'))).toHaveLength(2);
    const voteStatements = calls.filter((q) => q.text === upsertVotesSql);
    expect(voteStatements).toHaveLength(SESSION_ROLLS);
    for (let roll = 1; roll <= SESSION_ROLLS; roll++) expect(server.fullFetches(roll), `roll ${roll}`).toBe(1);

    for (let i = 0; i < 3 && (await getRun(admin, runId))!.status === 'running'; i++) {
      await finalize(s);
      await drain(s, server.fetch);
    }
    const run = (await getRun(admin, runId))!;
    expect([run.status, run.error]).toEqual(['succeeded', null]);
    const { rows: assertions } = await admin.query(
      'SELECT check_name, expected::int, actual::int, passed FROM ops.count_assertions WHERE run_id = $1 ORDER BY check_name', [runId]
    );
    expect(assertions).toEqual([
      { check_name: `${s.cfg.source}.rolls`, expected: 12, actual: 12, passed: true },
      { check_name: `${s.cfg.source}.unmapped_vote_types`, expected: 12, actual: 12, passed: true },
    ]);

    const stored = await rolls();
    expect(stored).toHaveLength(SESSION_ROLLS);
    for (const r of stored) {
      const parsed = parseHouseRoll(new TextEncoder().encode(synthetic(fixtureOf(r.roll), r.roll)));
      expect(r.votes, `roll ${r.roll}`).toBe(parsed.recordedVotes);
      expect(r.vote_question).toBe(parsed.voteQuestion);
      expect(r.vote_type_code, `roll ${r.roll}`).toBe(CODES.get(fixtureOf(r.roll)));
      expect([r.yea_total, r.nay_total, r.present_total, r.not_voting_total]).toEqual([
        parsed.totals.yea, parsed.totals.nay, parsed.totals.present, parsed.totals.notVoting,
      ]);
    }
    // The 432-row roll went in as one statement that wrote all 432.
    const full = REAL.indexOf(fullText) + 1;
    expect(stored.find((r) => r.roll === full)!.votes).toBe(432);
    const fullId = stored.find((r) => r.roll === full)!.id;
    expect(voteStatements.filter((q) => q.params[0] === fullId).map((q) => q.rows)).toEqual([[{ unmatched: 0, written: 432 }]]);

    // The Speaker election: candidates are Other, totals per party from the stored rows.
    expect(await partyTotals(1)).toEqual([
      { party: 'D', yea: 0, nay: 0, present: 0, not_voting: 0, other: 215 },
      { party: 'R', yea: 0, nay: 0, present: 0, not_voting: 0, other: 219 },
    ]);
    expect((await votesOf(1)).find((v) => v.bioguide === Z.get('A000055'))).toMatchObject({ position: 'Other', position_raw: 'Johnson (LA)', party: 'R' });
    expect(stored[1]).toMatchObject({ document_ref: `${CONGRESS}/hr/153`, vote_date: `${YEAR}-01-14` });
    const { rows: [sf] } = await admin.query(
      'SELECT current_sha256, parser_version, upstream_version FROM ops.source_files WHERE source = $1 AND natural_key = $2',
      [s.cfg.source, `house/${CONGRESS}/1/2`]
    );
    expect(sf).toEqual({ current_sha256: stored[1].src_sha256, parser_version: PARSER_VERSION, upstream_version: null });
  });

  it('a roll naming an unknown bioguide dead-letters at once (the members phase has run), naming it; the rest are written', async () => {
    const s = await setup();
    // Roll 4 (voted 3589-01-22) names Z959999, who isn't loaded (one name-id mechanically rewritten).
    const server = upstream({
      body: (roll) => (roll === 4 ? synthetic(fixtureOf(4), 4).replace(/name-id="Z95\d{4}"/, 'name-id="Z959999"') : null),
    });
    const [planned] = await plan(s, server.fetch);
    await drain(s, server.fetch);
    expect(await itemOf(s, 4)).toMatchObject({
      status: 'dead', attempts: 1,
      last_error: `HouseDataError: house/${CONGRESS}/1/4: unknown bioguides Z959999`,
      result: { vote_date: `${YEAR}-01-22` }, // what the nightly re-check reads to re-arm it while it is recent
    });
    expect((await items(s)).filter((i) => i.status === 'succeeded')).toHaveLength(SESSION_ROLLS - 1);
    expect((await rolls()).map((r) => r.roll)).toEqual([1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12]);
    // The run fails at once, naming the roll, instead of waiting out 6 h defers.
    await finalize(s);
    expect(await getRun(admin, planned.runId)).toMatchObject({
      status: 'failed', phase: 'votes', error: `dead items in phase votes: ${s.cfg.kind} house/${CONGRESS}/1/4`,
    });

    // Weeks later (3589-05-03, a Wednesday) the roll is no longer recent and it isn't a Sunday: the next run leaves it
    // dead and fails naming it again. (A Sunday re-arms the whole current session, dead rolls included; a dead roll
    // outside the current session and older than 14 days needs IngestAdmin redrive.)
    expect((await fullRun(s, server)).error).toBe(`dead items in phase votes: ${s.cfg.kind} house/${CONGRESS}/1/4`);
    expect(await itemOf(s, 4)).toMatchObject({ status: 'dead', version: P });

    // Within 14 days of the vote (3589-01-30, a Monday), once the member is loaded, the nightly re-check re-arms it
    // with a new version and it is written.
    await addMembers(['Z959999']);
    const recent = new Date(`${YEAR}-01-30T09:00:00Z`);
    expect(recent.getUTCDay()).toBe(1);
    const recovered = await fullRun(s, server, recent);
    expect([recovered.status, recovered.error]).toEqual(['succeeded', null]);
    expect(await itemOf(s, 4)).toMatchObject({ status: 'succeeded', version: `${P}/recheck-${YEAR}-01-30`, attempts: 1 });
    expect((await rollRow(4))!.votes).toBe(parseHouseRoll(new TextEncoder().encode(synthetic(fixtureOf(4), 4))).recordedVotes);
  });

  it('a member gone between the pre-check and the write dead-letters only that roll; the batch is re-run without it', async () => {
    const s = await setup();
    // Roll 3 alone names Z959998, who exists at the pre-check and is deleted just before the batch's first write.
    await addMembers(['Z959998']);
    const server = upstream({
      body: (roll) => (roll === 3 ? synthetic(fixtureOf(3), 3).replace(/name-id="Z95\d{4}"/, 'name-id="Z959998"') : null),
    });
    await plan(s, server.fetch);
    let fired = false;
    const wrap = (c: Client): Client =>
      new Proxy(c, {
        get(target, prop) {
          if (prop !== 'query') {
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          }
          return async (...args: unknown[]) => {
            if (!fired && typeof args[0] === 'string' && args[0].includes('INSERT INTO voting.roll_calls')) {
              fired = true;
              await admin.query(`DELETE FROM members.members WHERE bioguide_id = 'Z959998'`);
            }
            return (target.query as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
    await drain(s, server.fetch, wrap);
    expect(await itemOf(s, 3)).toMatchObject({
      status: 'dead', attempts: 1, last_error: `HouseDataError: house/${CONGRESS}/1/3: unknown bioguides Z959998 at write time`,
    });
    // Never a partial roll call: roll 3 has no row at all; the other eleven are complete.
    expect((await rolls()).map((r) => [r.roll, r.votes])).toEqual(
      [1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((roll) => [roll, parseHouseRoll(new TextEncoder().encode(synthetic(fixtureOf(roll), roll))).recordedVotes])
    );
  });

  it('v2 of a roll with one member removed leaves exactly v2\'s rows', async () => {
    const s = await setup();
    let v = 1;
    // v2: the suspension vote (roll 2) without its first recorded vote (a Yea), and one Yea fewer in the totals.
    const v2 = (text: string) =>
      text.replace(/\s*<recorded-vote>\s*<legislator[^>]*>[^<]*<\/legislator>\s*<vote>Yea<\/vote>\s*<\/recorded-vote>/, '')
        .replace(/(<totals-by-vote>[\s\S]*?<yea-total>)(\d+)/, (_, a: string, n: string) => `${a}${Number(n) - 1}`);
    const server = upstream({ body: (roll) => (roll === 2 && v === 2 ? v2(synthetic(fixtureOf(2), 2)) : null) });
    expect(await fullRun(s, server)).toMatchObject({ status: 'succeeded' });
    const before = await votesOf(2);
    expect(before).toHaveLength(434);

    // Re-armed (as a re-check would), the Clerk now serving v2.
    v = 2;
    await admin.query(`UPDATE ops.work_items SET status = 'pending', version = 'it-v2', run_after = NOW() WHERE kind = $1 AND natural_key = $2`, [s.cfg.kind, `house/${CONGRESS}/1/2`]);
    await drain(s, server.fetch);
    expect(await itemOf(s, 2)).toMatchObject({ status: 'succeeded' });
    const after = await votesOf(2);
    const expected = parseHouseRoll(new TextEncoder().encode(v2(synthetic(fixtureOf(2), 2)))).votes.map((r) => r.bioguide).sort();
    expect(after.map((r) => r.bioguide)).toEqual(expected);
    expect(after).toHaveLength(433);
    expect(before.map((r) => r.bioguide).filter((b) => !expected.includes(b))).toEqual([Z.get('A000370')]);
    expect((await partyTotals(2)).find((t) => t.party === 'D')).toMatchObject({ yea: 208 });
    expect((await rollRow(2))!.yea_total).toBe(425);
  });

  it('a forced reparse that changes only positions rewrites those votes; the roll_calls row is untouched (xmin)', async () => {
    const s = await setup();
    const server = upstream();
    expect(await fullRun(s, server)).toMatchObject({ status: 'succeeded' });
    const rowBefore = (await rollRow(2))!;
    const votesBefore = await votesOf(2);

    // The same roll with two members' positions swapped (a Yea and a Not Voting): totals unchanged.
    const original = synthetic(fixtureOf(2), 2);
    const parsed = parseHouseRoll(new TextEncoder().encode(original));
    const yea = parsed.votes.find((v) => v.position === 'Yea')!.bioguide;
    const absent = parsed.votes.find((v) => v.position === 'Not Voting')!.bioguide;
    const swap = (text: string, bioguide: string, from: string, to: string) =>
      text.replace(new RegExp(`(name-id="${bioguide}"[^>]*>[^<]*</legislator>\\s*<vote>)${from}(</vote>)`), `$1${to}$2`);
    const swapped = swap(swap(original, yea, 'Yea', 'Not Voting'), absent, 'Not Voting', 'Yea');
    expect(swapped).not.toBe(original);
    const sha = await archive(swapped);
    const fetchesBefore = server.total();
    await admin.query(
      `UPDATE ops.work_items SET status = 'pending', version = 'it-reparse', payload = jsonb_build_object('force', true, 'sha256', $3::text),
              run_after = NOW() WHERE kind = $1 AND natural_key = $2`,
      [s.cfg.kind, `house/${CONGRESS}/1/2`, sha]
    );
    await drain(s, server.fetch);
    expect(await itemOf(s, 2)).toMatchObject({ status: 'succeeded' });
    expect(server.total()).toBe(fetchesBefore); // no upstream request

    const rowAfter = (await rollRow(2))!;
    expect(rowAfter.xmin).toBe(rowBefore.xmin);
    expect(rowAfter.src_sha256).toBe(rowBefore.src_sha256); // the row wasn't written, so it keeps the older file
    const votesAfter = await votesOf(2);
    const changed = votesAfter.filter((v, i) => v.xmin !== votesBefore[i].xmin).map((v) => [v.bioguide, v.position]);
    expect(changed.sort()).toEqual([[absent, 'Yea'], [yea, 'Not Voting']].sort());
    const { rows: [sf] } = await admin.query('SELECT current_sha256 FROM ops.source_files WHERE source = $1 AND natural_key = $2', [
      s.cfg.source, `house/${CONGRESS}/1/2`,
    ]);
    expect(sf.current_sha256).toBe(sha);
  });

  it('a reparse that changes the question drops the old vote type until the link phase maps the new one', async () => {
    const s = await setup();
    const server = upstream();
    expect(await fullRun(s, server)).toMatchObject({ status: 'succeeded' });
    expect((await rollRow(2))!.vote_type_code).toBe('passage');
    // Roll 2 now asks the amendment question (mechanically rewritten), replayed from R2.
    const sha = await archive(synthetic(fixtureOf(2), 2).replace(
      /<vote-question>[^<]*<\/vote-question>/, '<vote-question>On Agreeing to the Amendment</vote-question>'
    ));
    await admin.query(
      `UPDATE ops.work_items SET status = 'pending', version = 'it-question', payload = jsonb_build_object('force', true, 'sha256', $3::text),
              run_after = NOW() WHERE kind = $1 AND natural_key = $2`,
      [s.cfg.kind, `house/${CONGRESS}/1/2`, sha]
    );
    await drain(s, server.fetch);
    expect((await rollRow(2))!).toMatchObject({ vote_question: 'On Agreeing to the Amendment', vote_type_code: null });
    await linkVoteTypes(admin);
    expect((await rollRow(2))!.vote_type_code).toBe('amendment');
    // The link compares whitespace-collapsed and then trimmed, as the map's keys are: a stored question starting with
    // a line break or tab still matches (btrim alone removes only spaces).
    await admin.query(
      `UPDATE voting.roll_calls SET vote_question = E'\\n\\tOn Agreeing to the\\n Amendment ', vote_type_code = NULL
        WHERE chamber = 'house' AND congress = $1 AND roll_call_number = 2`, [CONGRESS]
    );
    expect(await linkVoteTypes(admin)).toBe(1);
    expect((await rollRow(2))!.vote_type_code).toBe('amendment');
  });

  it('a map addition fixes a NULL vote_type_code on the next link phase, without a reparse', async () => {
    const s = await setup();
    // Roll 5's question, mechanically rewritten to one no map knows, with a run of spaces and a line break inside
    // (the map's key is whitespace-collapsed; the stored question keeps what the XML says).
    const question = `it.${crypto.randomUUID()} On Agreeing to the Amendment`;
    const printed = question.replace(' On', '  On\r\n   ');
    const server = upstream({
      body: (roll) => (roll === 5 ? synthetic(fixtureOf(5), 5).replace(/<vote-question>[^<]*<\/vote-question>/, `<vote-question>${printed}</vote-question>`) : null),
    });
    const first = await fullRun(s, server);
    expect(first.status).toBe('failed');
    expect(first.error).toBe(`assertions failed: ${s.cfg.source}.unmapped_vote_types house/${CONGRESS}/1: expected 12, actual 11`);
    const { rows: [detail] } = await admin.query(
      `SELECT detail->'missing' AS missing FROM ops.count_assertions WHERE run_id = $1 AND check_name = $2`,
      [first.run_id, `${s.cfg.source}.unmapped_vote_types`]
    );
    expect(detail.missing).toEqual([`house/${CONGRESS}/1/5`]);
    const before = (await rollRow(5))!;
    expect(before.vote_type_code).toBeNull();
    expect(before.vote_question).toBe(printed.replace('\r\n', '\n'));
    const itemBefore = await itemOf(s, 5);

    // A reviewed addition; the next run's planner upserts it, and its link phase fixes the roll.
    testMap.house[question] = 'amendment';
    const second = await fullRun(s, server);
    expect([second.status, second.error]).toEqual(['succeeded', null]);
    expect((await rollRow(5))!.vote_type_code).toBe('amendment');
    // No reparse: the item wasn't re-armed and the roll was fetched only by the first run.
    const { secs: _before, ...armedBefore } = itemBefore;
    const { secs: _after, ...armedAfter } = await itemOf(s, 5);
    expect(armedAfter).toEqual(armedBefore);
    expect(server.fullFetches(5)).toBe(1);
  });

  it('the in-item assertion catches a dropped row: that roll dead-letters, the rest of the batch is written', async () => {
    // The parser's array for roll 6 (the 432-row roll) loses its last row.
    const full = REAL.indexOf(fullText) + 1;
    const s = await setup({
      parse: (bytes) => {
        const roll = parseHouseRoll(bytes);
        if (roll.rollCallNumber === full) roll.votes.pop();
        return roll;
      },
    });
    const server = upstream();
    await plan(s, server.fetch);
    await drain(s, server.fetch);
    expect(await itemOf(s, full)).toMatchObject({
      status: 'dead', attempts: 1,
      last_error: `HouseDataError: roll house/${CONGRESS}/1/${full}: 431 votes stored, 432 recorded-vote elements, totals sum 432`,
    });
    expect(await rollRow(full)).toBeUndefined();
    expect((await rolls()).map((r) => r.roll)).toEqual(Array.from({ length: SESSION_ROLLS }, (_, i) => i + 1).filter((r) => r !== full));
  });

  it('a listed roll answering the 65-byte body is retried, never stored; a roll whose XML is another roll dead-letters', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = await setup();
    const server = upstream({
      body: (roll, n) => {
        // Roll 7: the 65-byte body to its full GET (the probe found it). Roll 8 holds roll 9's XML.
        if (roll === 7 && n > 1) return roll999;
        if (roll === 8) return synthetic(fixtureOf(9), 9);
        return null;
      },
    });
    await plan(s, server.fetch);
    await drain(s, server.fetch);
    // Pending for a retry (the ledger's backoff has full jitter, so the drain may already have retried it once more).
    const seven = await itemOf(s, 7);
    expect(seven.status).toBe('pending');
    expect(seven.attempts).toBeGreaterThanOrEqual(1);
    expect((await itemOf(s, 7)).last_error).toMatch(/^ContentCheckError: content check rejected .*roll007\.xml \(HTTP 200, 65 B\) after 4 attempt/);
    // One log line per failure: the ledger's work_item_failed, not a second house_roll_fetch_failed beside it.
    const events = warn.mock.calls.map((c) => (JSON.parse(String(c[0])) as { event: string }).event);
    expect(events).toContain('work_item_failed');
    expect(events).not.toContain('house_roll_fetch_failed');
    expect(await itemOf(s, 8)).toMatchObject({
      status: 'dead',
      last_error: `HouseParseError: https://clerk.house.gov/evs/${YEAR}/roll008.xml holds congress ${CONGRESS} session 1 (year ${YEAR}) roll 9, not house/${CONGRESS}/1/8`,
    });
    expect((await rolls()).map((r) => r.roll)).toEqual([1, 2, 3, 4, 5, 6, 9, 10, 11, 12]);
  }, 20_000);

  it('Congress.gov counting more rolls than the probe found fails the run before anything is armed', async () => {
    const s = await setup();
    const server = upstream({ count: () => SESSION_ROLLS + 1 });
    const [result] = await plan(s, server.fetch);
    expect(result.failed).toBe(`house ${CONGRESS}/1: Congress.gov counts 13 roll calls, the probe found 12 (it stopped early)`);
    expect(await items(s)).toEqual([]);
  });

  it('re-checks: rolls voted in the last 14 days nightly, the whole current session on Sundays, everything on a parser bump', async () => {
    const s = await setup();
    const server = upstream();
    expect(await fullRun(s, server)).toMatchObject({ status: 'succeeded' });
    const fetched = () => Array.from({ length: SESSION_ROLLS }, (_, i) => server.fullFetches(i + 1));
    expect(fetched()).toEqual(Array(SESSION_ROLLS).fill(1));

    // 3589-04-04 (a Tuesday): rolls voted on or after 03-21 are due (the amendment vote of 03-27, rolls 5 and 11).
    // Unchanged bytes: fetched again, then skipped.
    const dates = new Map((await rolls()).map((r) => [r.roll, r.vote_date]));
    const tuesday = new Date(`${YEAR}-04-04T09:00:00Z`);
    expect(tuesday.getUTCDay()).toBe(2);
    expect(await fullRun(s, server, tuesday)).toMatchObject({ status: 'succeeded' });
    const due = [...dates].filter(([, d]) => d >= `${YEAR}-03-21`).map(([r]) => r);
    expect(due).toEqual([5, 11]);
    for (const i of await items(s)) {
      const roll = Number(i.natural_key.split('/')[3]);
      expect(i.version, i.natural_key).toBe(due.includes(roll) ? `${P}/recheck-${YEAR}-04-04` : P);
      if (due.includes(roll)) expect(i.result).toEqual({ skipped: 'unchanged' });
    }
    expect(fetched()).toEqual(Array.from({ length: SESSION_ROLLS }, (_, i) => (due.includes(i + 1) ? 2 : 1)));

    // A Sunday in the session's year: every roll of the current session, long voted or not.
    const sunday = new Date(`${YEAR}-03-05T09:00:00Z`);
    expect(sunday.getUTCDay()).toBe(0);
    expect(await fullRun(s, server, sunday)).toMatchObject({ status: 'succeeded' });
    expect((await items(s)).every((i) => i.version === `${P}/recheck-${YEAR}-03-05`)).toBe(true);
    expect(fetched()).toEqual(Array.from({ length: SESSION_ROLLS }, (_, i) => (due.includes(i + 1) ? 3 : 2)));

    // A parser bump: every roll re-armed forced from R2 and rewritten under the next version, with no upstream request.
    const next = PARSER_VERSION + 1;
    const bumped = { ...s, cfg: { ...s.cfg, parserVersion: next } };
    const bumpRegistry = new Registry({ stepKind: s.registry.stepKind, assertKind: s.registry.assertKind });
    bumpRegistry.defineGroup({ ...s.registry.group(s.cfg.group), phases: [
      { name: 'votes', enqueue: houseEnqueue(bumped.cfg) },
      { name: 'link', step: async (c) => void (await linkVoteTypes(c)) },
      { name: 'assert' },
    ] });
    registerHouse(bumpRegistry, bumped.cfg);
    const before = fetched();
    expect(await fullRun({ ...bumped, registry: bumpRegistry }, server)).toMatchObject({ status: 'succeeded' });
    expect(fetched()).toEqual(before);
    for (const i of await items(s)) {
      expect(i).toMatchObject({ status: 'succeeded', version: `p${next}`, payload: { force: true } });
    }
    const { rows } = await admin.query('SELECT DISTINCT parser_version FROM ops.source_files WHERE source = $1', [s.cfg.source]);
    expect(rows).toEqual([{ parser_version: next }]);
  });

  it('rolls written by parser 1 (no vote_desc) are rewritten under the shipped parser from R2: vote_desc filled, the rule re-linked', async () => {
    expect(PARSER_VERSION).toBe(2);
    // Parser 1 as it was before migration 018: no description.
    const s = await setup({ parserVersion: 1, parse: (bytes) => ({ ...parseHouseRoll(bytes), voteDesc: null }) });
    const server = upstream();
    expect(await fullRun(s, server)).toMatchObject({ status: 'succeeded' });
    const descs = async () =>
      (
        await admin.query<{ roll: number; vote_desc: string | null; vote_type_code: string | null }>(
          `SELECT roll_call_number AS roll, vote_desc, vote_type_code FROM voting.roll_calls
            WHERE chamber = 'house' AND congress = $1 ORDER BY roll_call_number`,
          [CONGRESS]
        )
      ).rows;
    const ayeNo = REAL.indexOf(ayeNoText) + 1; // H RES 53, a special rule
    expect((await descs()).every((r) => r.vote_desc === null)).toBe(true);
    expect((await descs()).find((r) => r.roll === ayeNo)!.vote_type_code).toBe('passage'); // no description, no refinement
    expect((await items(s)).every((i) => i.version === 'p1')).toBe(true);
    const fetched = () => Array.from({ length: SESSION_ROLLS }, (_, i) => server.fullFetches(i + 1));
    const before = fetched();

    // The shipped parser on the same items and source: every roll re-armed forced from its archived bytes.
    const { parserVersion: _p, parse: _parse, ...shippedCfg } = s.cfg;
    const shippedRegistry = new Registry({ stepKind: s.registry.stepKind, assertKind: s.registry.assertKind });
    shippedRegistry.defineGroup({ ...s.registry.group(s.cfg.group), phases: [
      { name: 'votes', enqueue: houseEnqueue(shippedCfg) },
      { name: 'link', step: async (c) => void (await linkVoteTypes(c)) },
      { name: 'assert' },
    ] });
    registerHouse(shippedRegistry, shippedCfg);
    expect(await fullRun({ ...s, cfg: shippedCfg, registry: shippedRegistry }, server)).toMatchObject({ status: 'succeeded' });
    expect(fetched()).toEqual(before); // no upstream request
    for (const i of await items(s)) expect(i).toMatchObject({ status: 'succeeded', version: 'p2', payload: { force: true } });
    const { rows } = await admin.query('SELECT DISTINCT parser_version FROM ops.source_files WHERE source = $1', [s.cfg.source]);
    expect(rows).toEqual([{ parser_version: 2 }]);
    for (const r of await descs()) {
      const parsed = parseHouseRoll(new TextEncoder().encode(synthetic(fixtureOf(r.roll), r.roll)));
      expect(r.vote_desc, `roll ${r.roll}`).toBe(parsed.voteDesc);
      expect(r.vote_type_code, `roll ${r.roll}`).toBe(CODES.get(fixtureOf(r.roll)));
    }
    expect((await descs()).find((r) => r.roll === ayeNo)).toMatchObject({
      vote_desc: expect.stringMatching(/^Providing for consideration of the bill \(H\.R\. 471\)/), vote_type_code: 'procedural',
    });
  });

  it('a roll with an impossible time of day (24:30) dead-letters before the batch statement; the batch is written without it', async () => {
    const s = await setup();
    const server = upstream({
      body: (roll) => (roll === 3 ? synthetic(fixtureOf(3), 3).replace(/time-etz="[^"]*"/, 'time-etz="24:30"') : null),
    });
    const { calls, wrap } = recorder();
    await plan(s, server.fetch);
    await drain(s, server.fetch, wrap);
    expect(await itemOf(s, 3)).toMatchObject({
      status: 'dead', attempts: 1, last_error: `HouseParseError: house/${CONGRESS}/1/3: action-time time-etz is not a time of day: "24:30"`,
    });
    expect((await rolls()).map((r) => r.roll)).toEqual([1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    // Never sent to the database: two batch statements, neither with roll 3.
    const batches = calls.filter((q) => q.text.includes('INSERT INTO voting.roll_calls'));
    const sent = batches.map((q) => q.params[2] as number[]);
    expect(sent).toHaveLength(2); // one per claimed batch (which batch roll 3 was claimed in is the ledger's choice)
    expect(sent.flat().sort((a, b) => a - b)).toEqual([1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('a class 22/23 refusal of the batch statement is isolated roll by roll (savepoints): only the bad roll dead-letters', async () => {
    // Roll 5's parsed time is made impossible after the parser's checks (the parser alone would refuse it), so the
    // database refuses the whole batch statement.
    const s = await setup({
      parse: (bytes) => {
        const roll = parseHouseRoll(bytes);
        if (roll.rollCallNumber === 5) roll.voteTime = '24:30';
        return roll;
      },
    });
    const server = upstream();
    await plan(s, server.fetch);
    await drain(s, server.fetch);
    const five = await itemOf(s, 5);
    expect(five).toMatchObject({ status: 'dead', attempts: 1 });
    expect(five.last_error).toMatch(new RegExp(`^HouseDataError: roll house/${CONGRESS}/1/5: SQLSTATE 22008: `));
    expect((await items(s)).filter((i) => i.status === 'succeeded')).toHaveLength(SESSION_ROLLS - 1);
    expect((await rolls()).map((r) => r.roll)).toEqual([1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('without a usable CONGRESS_API_KEY the enqueue fails the run before any Clerk request', async () => {
    const s = await setup();
    for (const key of [undefined, 'DEMO_KEY']) {
      const server = upstream();
      const [result] = await runPlanner(
        admin,
        deps({ fetch: server.fetch, env: { ...env, CONGRESS_API_KEY: key } as unknown as Env }),
        s.registry,
        { groups: [s.cfg.group] }
      );
      expect(result.failed).toBe(
        key ? 'CONGRESS_API_KEY is DEMO_KEY: never from Workers (Spike S1)' : 'CONGRESS_API_KEY is not set: the House count cross-check cannot run'
      );
      expect(server.total()).toBe(0);
      expect(server.apiCalls()).toBe(0);
    }
    expect(await items(s)).toEqual([]);
  });

  it('a roll larger than the per-roll ceiling dead-letters at once (ResponseTooLargeError is final), fetched once', async () => {
    const s = await setup();
    // Roll 6 padded past 2 MB with an XML comment (the real rolls are about 100 KB).
    const server = upstream({
      body: (roll) => (roll === 6 ? `${synthetic(fixtureOf(6), 6)}<!--${'x'.repeat(3 * 1024 * 1024)}-->` : null),
    });
    await plan(s, server.fetch);
    await drain(s, server.fetch);
    expect(await itemOf(s, 6)).toMatchObject({
      status: 'dead', attempts: 1,
      last_error: `ResponseTooLargeError: response from https://clerk.house.gov/evs/${YEAR}/roll006.xml is larger than 2097152 B`,
    });
    expect(server.fullFetches(6)).toBe(1);
    expect((await rolls()).map((r) => r.roll)).toEqual([1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12]);
  });

  it('the link and normalizeQuestion collapse the same whitespace: ASCII only, never U+00A0 or U+2003', async () => {
    const s = await setup();
    const server = upstream();
    expect(await fullRun(s, server)).toMatchObject({ status: 'succeeded' });
    // A question with an em space and a no-break space inside: the map's key keeps both (normalizeQuestion leaves
    // them), and so must the link, whatever the database's locale counts as \s.
    const question = `it.${crypto.randomUUID()} On Agreeing to the Amendment`;
    expect(normalizeQuestion(`  ${question}\n`)).toBe(question);
    testMap.house[question] = 'amendment';
    mapRows.push(...(await syncVoteTypes(admin, testMap)).inserted);
    await admin.query(
      `UPDATE voting.roll_calls SET vote_question = $2, vote_type_code = NULL WHERE chamber = 'house' AND congress = $1 AND roll_call_number = 2`,
      [CONGRESS, `\n ${question}\t`]
    );
    expect(await linkVoteTypes(admin)).toBe(1);
    expect((await rollRow(2))!.vote_type_code).toBe('amendment');
  });

  it('a batch fetches only while the lane has wall time left: the rest are deferred at once, their attempt given back', async () => {
    const s = await setup();
    const server = upstream();
    await plan(s, server.fetch);
    // The lane's clock: every full GET of a roll takes 100 s. The lane lease is 8 minutes, so the lane must be done
    // fetching by 6 minutes (2 minutes kept for the writes): rolls start at 0, 100, 200 and 300 s; at 400 s the 6
    // left are deferred, not failed.
    let clock = Date.parse(`${YEAR}-05-03T09:00:00Z`);
    const slow = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!new Headers(init?.headers).has('range')) clock += 100_000;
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
    // Which 10 of the 12 are claimed is the ledger's choice; the 2 left unclaimed are untouched.
    const after = await items(s);
    const written = after.filter((i) => i.status === 'succeeded');
    const deferred = after.filter((i) => i.last_error !== null);
    expect([written.length, deferred.length]).toEqual([4, 6]);
    expect(FETCH_DEADLINE_PASSED).toBe("the batch's fetch deadline passed before this roll was fetched");
    for (const i of deferred) {
      expect(i, i.natural_key).toMatchObject({ status: 'pending', attempts: 0, last_error: FETCH_DEADLINE_PASSED });
      expect(i.secs, i.natural_key).toBeLessThanOrEqual(1);
    }
    expect(after.filter((i) => i.status === 'pending' && i.last_error === null).map((i) => i.attempts)).toEqual([0, 0]);
    const rollOf = (key: string) => Number(key.split('/')[3]);
    expect((await rolls()).map((r) => r.roll)).toEqual(written.map((i) => rollOf(i.natural_key)));
    expect(Array.from({ length: SESSION_ROLLS }, (_, i) => server.fullFetches(i + 1)))
      .toEqual(Array.from({ length: SESSION_ROLLS }, (_, i) => (written.some((w) => rollOf(w.natural_key) === i + 1) ? 1 : 0)));
  });

  it('the link: a special rule is procedural, another resolution (a censure) stays passage; a new description re-links', async () => {
    const s = await setup();
    const server = upstream();
    expect(await fullRun(s, server)).toMatchObject({ status: 'succeeded' });
    // Roll 4 is 2025 roll 21: "On Agreeing to the Resolution" on H RES 53, "Providing for consideration of …".
    expect(await rollRow(4)).toMatchObject({ document_ref: `${CONGRESS}/hres/53`, vote_type_code: 'procedural' });
    const reparse = async (roll: number, text: string) => {
      const sha = await archive(text);
      await admin.query(
        `UPDATE ops.work_items SET status = 'pending', version = $3, payload = jsonb_build_object('force', true, 'sha256', $4::text),
                run_after = NOW() WHERE kind = $1 AND natural_key = $2`,
        [s.cfg.kind, `house/${CONGRESS}/1/${roll}`, `it-${sha}`, sha]
      );
      await drain(s, server.fetch);
      expect(await itemOf(s, roll)).toMatchObject({ status: 'succeeded' });
    };

    // Roll 2 replaced by 2025 roll 62 (the same question on H RES 189, censuring a member): passage.
    await reparse(2, synthetic(censureText, 2));
    expect(await rollRow(2)).toMatchObject({ document_ref: `${CONGRESS}/hres/189`, vote_type_code: null });
    await linkVoteTypes(admin);
    expect((await rollRow(2))!.vote_type_code).toBe('passage');

    // Roll 4 with only its description changed (mechanically, to the censure's): the code is dropped with the
    // upsert and the link makes it passage. The question alone never decides a resolution.
    const desc = /<vote-desc>[^<]*<\/vote-desc>/;
    await reparse(4, synthetic(fixtureOf(4), 4).replace(desc, censureText.match(desc)![0]));
    expect((await rollRow(4))!.vote_type_code).toBeNull();
    await linkVoteTypes(admin);
    expect((await rollRow(4))!.vote_type_code).toBe('passage');
    // ... and back: procedural again. A description with extra whitespace (normalized as questions are) still matches.
    await reparse(4, synthetic(fixtureOf(4), 4).replace('<vote-desc>Providing for consideration', '<vote-desc>\n Providing  for\tconsideration'));
    await linkVoteTypes(admin);
    expect((await rollRow(4))!.vote_type_code).toBe('procedural');
  });
});
