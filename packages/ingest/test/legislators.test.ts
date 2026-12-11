import { env } from 'cloudflare:test';
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { guardRaw } from '../src/archive';
import { sha256Hex } from '../src/fetch';
import { runFinalizer } from '../src/finalizer';
import { runLaneTick, type Deps } from '../src/lanes';
import { runPlanner } from '../src/planner';
import { Registry } from '../src/registry';
import { failRun, getRun } from '../src/runs';
import {
  LEGIS_BASE_URL,
  LEGIS_MAX_ATTEMPTS,
  legisChecks,
  legisEnqueue,
  legisManifests,
  manifestKeys,
  PARSER_VERSION,
  registerLegislators,
  type LegisConfig,
} from '../src/sources/legislators';
import {
  ALSO_KEEP,
  historicalCutoff,
  LEGIS_FILES,
  LegisParseError,
  mapPerson,
  parseCommittees,
  parseLegislators,
  parseMemberships,
  rosterCongress,
  type LegisFile,
} from '../src/sources/legislators-parse';
import committeesText from './fixtures/unitedstates.github.io/congress-legislators/committees-current.json?raw';
import membershipText from './fixtures/unitedstates.github.io/congress-legislators/committee-membership-current.json?raw';
import currentText from './fixtures/unitedstates.github.io/congress-legislators/legislators-current.json?raw';
import historicalText from './fixtures/unitedstates.github.io/congress-legislators/legislators-historical.json?raw';
import { connect, DB_TESTS, endClient, fixtureServer, itName, testDeps } from './helpers';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('congress-legislators mapping (the fixtures: real files, trimmed)', () => {
  const current = parseLegislators(bytes(currentText), LEGIS_FILES.current);
  // The run's configured congresses before 2027-01-03: the 118th and 119th.
  const historical = parseLegislators(bytes(historicalText), LEGIS_FILES.historical, historicalCutoff([118, 119]));
  const byId = new Map([...current, ...historical].map((m) => [m.bioguide, m]));

  it('maps a current member: names, every id, the latest term, active, website', () => {
    expect(current).toHaveLength(20);
    const { terms, ...cantwell } = byId.get('C000127')!;
    expect(cantwell).toEqual({
      bioguide: 'C000127',
      firstName: 'Maria',
      lastName: 'Cantwell',
      fullName: 'Maria Cantwell',
      nickname: null,
      fecIds: ['S8WA00194', 'H2WA01054'], // two FEC candidate ids: House, then Senate
      lisMemberId: 'S275',
      icpsrId: 39310,
      wikidataId: 'Q22250',
      ballotpediaId: 'Maria Cantwell',
      opensecretsId: 'N00007836',
      govtrackId: 300018,
      thomasId: '00172',
      votesmartId: 27122,
      party: 'Democrat',
      stateCode: 'WA',
      chamber: 'senate',
      district: null,
      currentTermStart: '2025-01-03',
      currentTermEnd: '2031-01-03',
      isActive: true,
      websiteUrl: 'https://www.cantwell.senate.gov',
    });
    // The House-to-Senate switcher keeps every term: rep → house (with its district), sen → senate (with its class).
    expect(terms).toHaveLength(6);
    expect(terms[0]).toEqual({
      chamber: 'house', state: 'WA', district: 1, senateClass: null, party: 'Democrat',
      start: '1993-01-05', end: '1995-01-03', how: null, partyAffiliations: null,
    });
    expect(terms.slice(1).map((t) => [t.chamber, t.district, t.senateClass])).toEqual(Array(5).fill(['senate', null, 1]));
    expect(terms.every((t) => t.party === 'Democrat' && t.state === 'WA')).toBe(true);
  });

  it('a member with no fec id gets [] (stored as {}); one without icpsr gets null', () => {
    const graham = byId.get('G000608')!;
    expect(graham.fecIds).toEqual([]);
    expect(graham.icpsrId).toBeNull();
    expect(graham.thomasId).toBeNull();
    expect(byId.get('R000618')!.icpsrId).toBeNull();
    expect(current.filter((m) => m.fecIds.length === 0).map((m) => m.bioguide)).toEqual(['G000608']);
    expect(byId.get('C001096')!.fecIds).toEqual(['H0ND01026', 'H6ND00074', 'S8ND00120']);
  });

  it('a senator appointed mid-term: her one term, its start, and how she got it', () => {
    const graham = byId.get('G000608')!;
    expect(graham).toMatchObject({
      fullName: 'Darline Graham', firstName: 'Darline', lastName: 'Graham Nordone', chamber: 'senate', stateCode: 'SC',
      party: 'Republican', currentTermStart: '2026-07-14', currentTermEnd: '2027-01-03', district: null,
    });
    expect(graham.terms).toEqual([{
      chamber: 'senate', state: 'SC', district: null, senateClass: 2, party: 'Republican',
      start: '2026-07-14', end: '2027-01-03', how: 'appointment', partyAffiliations: null,
    }]);
  });

  it('a House member: district as text from the latest term; nicknames kept', () => {
    expect(byId.get('G000568')).toMatchObject({
      fullName: 'H. Morgan Griffith', chamber: 'house', stateCode: 'VA', district: '9', party: 'Republican',
      currentTermStart: '2025-01-03', currentTermEnd: '2027-01-03', websiteUrl: 'https://morgangriffith.house.gov',
    });
    expect(byId.get('C000880')).toMatchObject({ firstName: 'Michael', nickname: 'Mike', fullName: 'Mike Crapo' });
    // A special-election senator: the latest term's how.
    expect(byId.get('R000618')!.terms.at(-1)).toMatchObject({ how: 'special-election', start: '2024-11-05' });
  });

  it('keeps exactly the historical members with a term ending after the earliest configured congress began, as inactive', () => {
    // Everyone who served in the 118th or later: a term ending strictly after 2023-01-03 (Daniel, 2026-12-09).
    expect(historicalCutoff([118, 119])).toBe('2023-01-03');
    expect(historicalCutoff([119, 118, 120])).toBe('2023-01-03'); // the 120th joining changes nothing
    // The fixture: 12 people. S001197 (2023-01-08, five days into the 118th) is kept; S000320, ending on 2023-01-03
    // itself, and D000482 (2022-12-31) are not. McEachin (M001200, 2022-11-28) is kept by the exception list (next test).
    expect(historical.map((m) => [m.bioguide, m.currentTermEnd])).toEqual([
      ['M001200', '2022-11-28'],
      ['S001197', '2023-01-08'],
      ['S001191', '2025-01-03'],
      ['G000551', '2025-03-13'],
      ['M001190', '2026-03-23'],
    ]);
    expect(historical.every((m) => m.isActive === false)).toBe(true);
    expect(byId.get('G000551')!.fullName).toBe('Raúl M. Grijalva'); // \u escapes decoded
    // Mullin went from the House to the Senate: his latest term decides chamber.
    expect(byId.get('M001190')).toMatchObject({ chamber: 'senate', district: null });
    // Sinema's party switch rides on her last term.
    const switched = byId.get('S001191')!.terms.filter((t) => t.partyAffiliations !== null);
    expect(switched.map((t) => [t.start, t.party])).toEqual([['2019-01-03', 'Independent']]);
    expect(switched[0].partyAffiliations).toEqual([
      { start: '2019-01-03', end: '2022-12-08', party: 'Democrat' },
      { start: '2022-12-09', end: '2025-01-03', party: 'Independent', caucus: 'Democrat' },
    ]);
    // The cutoff follows the configured range: from the 119th on, Sasse and Sinema (ending on 2025-01-03) are dropped.
    expect(historicalCutoff([119, 120])).toBe('2025-01-03');
    expect(parseLegislators(bytes(historicalText), LEGIS_FILES.historical, historicalCutoff([119, 120])).map((m) => m.bioguide))
      .toEqual(['M001200', 'G000551', 'M001190']);
  });

  it('the exception list keeps a listed person whatever their terms; only them, and a listed person not in the file is no error', () => {
    // Today exactly McEachin: re-elected in Nov 2022, died 2022-11-28, listed by the Clerk on 2023 roll 1 (Not Voting).
    expect([...ALSO_KEEP.keys()]).toEqual(['M001200']);
    const cutoff = historicalCutoff([118, 119]);
    const kept = (alsoKeep: ReadonlyMap<string, string>) =>
      parseLegislators(bytes(historicalText), LEGIS_FILES.historical, cutoff, alsoKeep).map((m) => m.bioguide);
    // The rule alone drops him (his last term ends before the cutoff).
    expect(kept(new Map())).toEqual(['S001197', 'S001191', 'G000551', 'M001190']);
    // A list naming Doyle (2022-12-31) keeps Doyle and drops McEachin; Shelby (ending on the cutoff) stays dropped.
    expect(kept(new Map([['D000482', 'test']]))).toEqual(['D000482', 'S001197', 'S001191', 'G000551', 'M001190']);
    // A listed bioguide the file doesn't have is ignored: the list only widens the rule.
    expect(kept(new Map([['Z9ZZZZZ', 'test']]))).toEqual(kept(new Map()));
    // Kept like anyone else: inactive, his own terms (district and all), the latest one deciding chamber and seat.
    const mceachin = historical.find((m) => m.bioguide === 'M001200')!;
    expect(mceachin).toMatchObject({
      fullName: 'A. Donald McEachin', isActive: false, chamber: 'house', stateCode: 'VA', district: '4', party: 'Democrat',
      currentTermStart: '2021-01-03', currentTermEnd: '2022-11-28', fecIds: ['H6VA04061'],
    });
    expect(mceachin.terms.map((t) => [t.start, t.end, t.district])).toEqual([
      ['2017-01-03', '2019-01-03', 4], ['2019-01-03', '2021-01-03', 4], ['2021-01-03', '2022-11-28', 4],
    ]);
  });

  it('the roster congress: the newest configured congress in which some current term has started', () => {
    // (1) Before 2027-01-03 the configured congresses are the 118th and 119th; the file shows 119th terms.
    expect(rosterCongress(current, [118, 119])).toBe(119);
    // (2) After 2027-01-03 (the 120th configured) while the file still shows only 119th terms: still the 119th, so
    //     late edits to the 119th's rosters stay on it.
    expect(rosterCongress(current, [118, 119, 120])).toBe(119);
    // (3) The file shows 120th terms (mechanically: one senator's term starting 2027-01-03): the 120th.
    const sworn = JSON.parse(currentText) as { terms: Record<string, unknown>[] }[];
    sworn[0].terms.push({ ...sworn[0].terms.at(-1), start: '2027-01-03', end: '2033-01-03' });
    const sworn120 = parseLegislators(bytes(JSON.stringify(sworn, null, 2)), LEGIS_FILES.current);
    expect(rosterCongress(sworn120, [118, 119, 120])).toBe(120);
    // ... but not before the 120th is configured (members-elect listed early): refused, not the 119th (next test).
    expect(() => rosterCongress(sworn120, [118, 119])).toThrow(/unconfigured congress 120/);
    // (4) The membership bytes play no part: an early 120th roster while this file shows 119th terms is the 119th's.
    // A file with no term in any configured congress can't be filed anywhere.
    expect(() => rosterCongress(current, [901])).toThrow(/no term that started in a configured congress \(901\)/);
  });

  it('the roster congress: a file already showing a congress past the configured ones is refused, never filed under the newest', () => {
    // The file shows 120th terms (one senator's term starting 2027-01-03, the start of 119 + 1), but only the 118th
    // and the 119th are configured: the file is ahead of the configuration, and its rosters are not the 119th's.
    const sworn = JSON.parse(currentText) as { terms: Record<string, unknown>[] }[];
    sworn[0].terms.push({ ...sworn[0].terms.at(-1), start: '2027-01-03', end: '2033-01-03' });
    const sworn120 = parseLegislators(bytes(JSON.stringify(sworn, null, 2)), LEGIS_FILES.current);
    expect(() => rosterCongress(sworn120, [118, 119])).toThrow(LegisParseError);
    expect(() => rosterCongress(sworn120, [118, 119])).toThrow(/file reflects an unconfigured congress 120/);
    // A term starting later in the 120th (a special election in 2028) is just as far ahead.
    sworn[0].terms.at(-1)!.start = '2028-06-01';
    const late = parseLegislators(bytes(JSON.stringify(sworn, null, 2)), LEGIS_FILES.current);
    expect(() => rosterCongress(late, [118, 119])).toThrow(/unconfigured congress 120/);
    // One day before the 120th starts is still the 119th.
    sworn[0].terms.at(-1)!.start = '2027-01-02';
    const eve = parseLegislators(bytes(JSON.stringify(sworn, null, 2)), LEGIS_FILES.current);
    expect(rosterCongress(eve, [118, 119])).toBe(119);
  });

  it('committees: code = thomas_id; subcommittees {parent}{sub thomas_id} under their parent', () => {
    const rows = parseCommittees(bytes(committeesText));
    expect(rows.map((r) => [r.code, r.parentCode, r.chamber])).toEqual([
      ['HSHA', null, 'house'],
      ['JSTX', null, 'joint'],
      ['SSEV', null, 'senate'],
      ['HSHA08', 'HSHA', 'house'],
      ['HSHA27', 'HSHA', 'house'],
      ['SSEV10', 'SSEV', 'senate'],
      ['SSEV09', 'SSEV', 'senate'],
      ['SSEV08', 'SSEV', 'senate'],
      ['SSEV15', 'SSEV', 'senate'],
    ]);
    expect(rows[0]).toEqual({
      code: 'HSHA', name: 'House Committee on House Administration', chamber: 'house',
      url: 'https://cha.house.gov/', parentCode: null,
    });
    expect(rows.filter((r) => r.parentCode !== null).every((r) => r.url === null)).toBe(true);
  });

  it('memberships: side from party, rank and title', () => {
    const rows = parseMemberships(bytes(membershipText));
    expect(rows).toHaveLength(51);
    expect(rows.filter((r) => r.code === 'SSEV').slice(0, 2)).toEqual([
      { code: 'SSEV', bioguide: 'C001047', side: 'majority', rank: 1, title: 'Chairman' },
      { code: 'SSEV', bioguide: 'C001096', side: 'majority', rank: 2, title: null },
    ]);
    expect(new Set(rows.map((r) => r.side))).toEqual(new Set(['majority', 'minority']));
  });

  it('manifest keys: everyone kept, committees, subcommittees under parents, assignments of the congress', () => {
    const committees = parseCommittees(bytes(committeesText));
    expect(manifestKeys.members([...current, ...historical])).toHaveLength(25);
    expect(manifestKeys.committees(committees)).toEqual(['HSHA', 'JSTX', 'SSEV']);
    expect(manifestKeys.subcommittees(committees)).toEqual([
      'HSHA/HSHA08', 'HSHA/HSHA27', 'SSEV/SSEV10', 'SSEV/SSEV09', 'SSEV/SSEV08', 'SSEV/SSEV15',
    ]);
    expect(manifestKeys.assignments(parseMemberships(bytes(membershipText)), 119)[0]).toBe('119/SSEV/C001047');
  });

  it('a body it cannot map is a LegisParseError (the item dead-letters), never a crash or a silent skip', () => {
    expect(() => mapPerson({ id: { bioguide: 'X000001' }, name: { first: 'A', last: 'B' }, terms: [] }, true)).toThrow(LegisParseError);
    const person = JSON.parse(currentText)[0];
    expect(() => mapPerson({ ...person, terms: [{ ...person.terms[0], type: 'del' }] }, true)).toThrow(/neither rep nor sen/);
    expect(() => mapPerson({ ...person, terms: [{ ...person.terms[0], party: undefined }] }, true)).toThrow(/party of the term/);
    expect(() => parseLegislators(bytes(currentText.slice(0, -2)), LEGIS_FILES.current)).toThrow(LegisParseError);
    expect(() => parseMemberships(bytes(membershipText.replace('"majority"', '"plurality"')))).toThrow(/neither majority nor minority/);
  });
});

/** Synthetic congress 901 stands for the 119th: dates move forward by 2 years per congress. */
const YEAR_SHIFT = 2 * (901 - 119);
/** A real date as the synthetic fixtures have it ('2025-01-03' → '3589-01-03'). */
const shifted = (date: string) => `${Number(date.slice(0, 4)) + YEAR_SHIFT}${date.slice(4)}`;

/**
 * The fixtures with every bioguide rewritten to a synthetic Z9nnnnn and every committee code prefixed Z9, so the
 * rows are this suite's alone in a shared database; and every date in the legislators files moved forward by
 * YEAR_SHIFT years, so the synthetic congresses 900–902 stand for the 118th–120th (the historical cutoff and the
 * roster congress are taken from the dates).
 */
function syntheticFixtures() {
  const all = currentText + historicalText + membershipText;
  const real = [...new Set([...all.matchAll(/"bioguide": "([A-Z]\d{6})"/g)].map((m) => m[1]))].sort();
  const z = new Map(real.map((b, i) => [b, `Z9${String(i + 1).padStart(5, '0')}`]));
  const ids = (text: string) => text.replace(/"([A-Z]\d{6})"/g, (whole, b: string) => (z.has(b) ? `"${z.get(b)}"` : whole));
  const dates = (text: string) => text.replace(/"(\d{4}-\d{2}-\d{2})"/g, (_, d: string) => `"${shifted(d)}"`);
  return {
    z,
    files: {
      [LEGIS_FILES.current]: dates(ids(currentText)),
      [LEGIS_FILES.historical]: dates(ids(historicalText)),
      [LEGIS_FILES.committees]: committeesText.replace(/"thomas_id": "([A-Z]{4})"/g, '"thomas_id": "Z9$1"'),
      [LEGIS_FILES.membership]: ids(membershipText).replace(/^ {2}"([A-Z]{4}\d*)": \[/gm, '  "Z9$1": ['),
    } as Record<LegisFile, string>,
  };
}

describe.skipIf(!DB_TESTS)('congress-legislators against Postgres', () => {
  const CONGRESS = 901;
  /** The start of congress 900 (the 118th): historical people are kept if a term ends after it. */
  const CUTOFF = shifted('2023-01-03');
  const kinds: string[] = [];
  const groups: string[] = [];
  const sources: string[] = [];
  const pools: string[] = [];
  const shas = new Set<string>();
  const { z, files } = syntheticFixtures();
  let admin: Client;

  const deps = (overrides: Partial<Deps> = {}) => testDeps({ raw: guardRaw(env), ...overrides });

  /** A private group (members, assert) running the legislators source under it.<uuid> names. */
  async function setup(congresses: () => number[] = () => [CONGRESS - 1, CONGRESS]) {
    const cfg: LegisConfig = {
      kind: itName('legis'), source: itName('legis'), bucket: null, group: itName('congress'), phase: 'members',
    };
    const registry = new Registry({ stepKind: itName('step'), assertKind: itName('assert') });
    kinds.push(cfg.kind, registry.stepKind, registry.assertKind);
    groups.push(cfg.group);
    sources.push(cfg.source);
    registry.defineGroup({
      name: cfg.group,
      phases: [{ name: 'members', enqueue: legisEnqueue(cfg) }, { name: 'assert' }],
      config: () => ({ congresses: congresses() }),
      sources: [cfg.source],
    });
    registerLegislators(registry, cfg);
    registry.validate();
    const pool = itName('pool');
    pools.push(pool);
    await admin.query('INSERT INTO ops.drain_lanes (pool, lane) VALUES ($1, 1)', [pool]);
    return { cfg, registry, pool };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  /** The four files with their ETags; a request carrying the current ETag gets a 304. */
  function upstream(served: Record<LegisFile, { body: string; etag: string }>) {
    const routes = Object.fromEntries(
      (Object.keys(served) as LegisFile[]).map((file) => [
        `${LEGIS_BASE_URL}${file}`,
        (req: Request) => {
          const { body, etag } = served[file];
          if (req.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: { etag } });
          return new Response(body, { headers: { etag, 'content-type': 'application/json; charset=utf-8' } });
        },
      ])
    );
    return fixtureServer(routes);
  }
  const servedV1 = () =>
    Object.fromEntries(Object.values(LEGIS_FILES).map((f, i) => [f, { body: files[f], etag: `W/"v1-${i}"` }])) as Record<
      LegisFile,
      { body: string; etag: string }
    >;
  /**
   * An item's version: the parser version, then what the file's rows depend on besides its bytes (the historical
   * file: the cutoff; the membership file: its congress), then the ETag. Defaults: the run's congresses [900, 901].
   */
  const versionOf = (file: LegisFile, etag: string, o: { cutoff?: string; congress?: number; parser?: number } = {}) => {
    const qualifier =
      file === LEGIS_FILES.historical ? `/kept-after-${o.cutoff ?? CUTOFF}`
        : file === LEGIS_FILES.membership ? `/congress-${o.congress ?? CONGRESS}`
          : '';
    return `p${o.parser ?? PARSER_VERSION}${qualifier}:${etag}`;
  };
  async function track(served: Record<LegisFile, { body: string }>) {
    for (const { body } of Object.values(served)) shas.add(await sha256Hex(bytes(body)));
  }

  const plan = (s: Setup, fetchImpl: typeof fetch) => runPlanner(admin, deps({ fetch: fetchImpl }), s.registry, { groups: [s.cfg.group] });
  /** One lane tick; `wrap` can stand a proxy in for the lane's client. */
  async function tick(s: Setup, wrap: (c: Client) => Client = (c) => c) {
    const c = await connect();
    try {
      return await runLaneTick(wrap(c), env, {
        pool: s.pool, lanes: 1, reapKinds: [s.cfg.kind, s.registry.assertKind],
        handlersForLane: () => [s.registry.handler(s.cfg.kind), s.registry.handler(s.registry.assertKind)],
        fetch: () => Promise.reject(new Error('an item must not fetch: its body is pinned in R2')),
      });
    } finally {
      await endClient(c);
    }
  }
  async function drain(s: Setup) {
    for (let i = 0; i < 10; i++) if ((await tick(s)).items === 0) return;
    throw new Error('drain: still claiming after 10 ticks');
  }
  const finalize = (s: Setup) => runFinalizer(admin, deps(), s.registry, { reapKinds: [s.cfg.kind, s.registry.assertKind] });
  /** Plan, drain the members phase, then the assert phase; the run's final state. */
  async function fullRun(s: Setup, fetchImpl: typeof fetch) {
    const [{ runId }] = await plan(s, fetchImpl);
    await drain(s);
    await finalize(s); // members → assert, arming the chunks
    await drain(s);
    await finalize(s); // assert → done
    return (await getRun(admin, runId))!;
  }
  const items = async (s: Setup) =>
    (
      await admin.query<{ natural_key: string; status: string; version: string; attempts: number; max_attempts: number; payload: Record<string, unknown>; last_error: string | null; run_id: string; result: Record<string, unknown> | null; secs: number }>(
        `SELECT natural_key, status, version, attempts, max_attempts, payload, last_error, run_id, result,
                EXTRACT(EPOCH FROM run_after - NOW())::float AS secs
           FROM ops.work_items WHERE kind = $1 ORDER BY natural_key`,
        [s.cfg.kind]
      )
    ).rows;
  const item = async (s: Setup, file: LegisFile) => (await items(s)).find((i) => i.natural_key === file)!;
  const count = async (sql: string, params: unknown[] = []) => (await admin.query<{ n: number }>(sql, params)).rows[0].n;
  const memberCount = () => count(`SELECT count(*)::int AS n FROM members.members WHERE bioguide_id LIKE 'Z9%'`);
  const assignmentCount = () => count('SELECT count(*)::int AS n FROM members.committee_memberships WHERE congress = $1', [CONGRESS]);

  async function wipe() {
    await admin.query('DELETE FROM members.committee_memberships WHERE congress = ANY($1)', [[CONGRESS - 1, CONGRESS, CONGRESS + 1]]);
    await admin.query(`DELETE FROM members.members WHERE bioguide_id LIKE 'Z9%'`); // terms and assignments cascade
    await admin.query(`DELETE FROM members.committees WHERE code LIKE 'Z9%'`);
  }

  beforeAll(async () => {
    admin = await connect();
    await wipe();
  });

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await wipe();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      await wipe();
      await admin.query('DELETE FROM ops.work_items WHERE kind = ANY($1)', [kinds]);
      await admin.query('DELETE FROM ops.fetch_log WHERE kind = ANY($1)', [kinds]);
      await admin.query('DELETE FROM ops.ingest_runs WHERE source_group = ANY($1)', [groups]); // cascades
      await admin.query('DELETE FROM ops.source_files WHERE source = ANY($1)', [sources]);
      await admin.query('DELETE FROM ops.raw_objects WHERE sha256 = ANY($1)', [[...shas]]);
      await admin.query('DELETE FROM ops.drain_lanes WHERE pool = ANY($1)', [pools]);
    } finally {
      await endClient(admin);
    }
  });

  it('a run fetches each file once, writes members, terms, committees and assignments, and passes its assertions', async () => {
    const s = await setup();
    const served = servedV1();
    await track(served);
    const server = upstream(served);
    const [planned] = await plan(s, server.fetch);

    // Armed: one item per file, version = ETag, pinned to the body's sha256. The historical file carries the cutoff
    // (the start of the earliest congress, 900), the membership file the congress legislators-current.json reflects
    // (901: its terms started in 901, none in a later configured congress).
    const armed = await items(s);
    expect(armed.map((i) => [i.natural_key, i.status, i.version, i.max_attempts])).toEqual(
      Object.values(LEGIS_FILES).sort().map((f) => [f, 'pending', versionOf(f, served[f].etag), LEGIS_MAX_ATTEMPTS])
    );
    for (const i of armed) {
      expect(i.payload).toEqual({
        sha256: await sha256Hex(bytes(served[i.natural_key as LegisFile].body)),
        ...(i.natural_key === LEGIS_FILES.membership ? { congress: CONGRESS } : {}),
        ...(i.natural_key === LEGIS_FILES.historical ? { keepTermsEndingAfter: CUTOFF } : {}),
      });
    }
    const m = legisManifests(s.cfg);
    const { rows: manifests } = await admin.query<{ source: string; scope: string; expected_count: number }>(
      'SELECT source, scope, expected_count::int FROM ops.source_manifests WHERE run_id = $1 ORDER BY source',
      [planned.runId]
    );
    expect(manifests).toEqual([
      { source: m.assignments.source, scope: 'current', expected_count: 51 },
      { source: m.committees.source, scope: 'current', expected_count: 3 },
      { source: m.members.source, scope: 'kept', expected_count: 24 },
      { source: m.subcommittees.source, scope: 'current', expected_count: 6 },
    ]);

    await drain(s);
    expect((await items(s)).map((i) => i.status)).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded']);
    expect(server.total()).toBe(4); // the items read their pinned bodies from R2

    expect(await memberCount()).toBe(24);
    const { rows: [cantwell] } = await admin.query(
      `SELECT first_name, last_name, full_name, nickname, fec_ids, lis_member_id, icpsr_id, wikidata_id, ballotpedia_id,
              opensecrets_id, govtrack_id, thomas_id, votesmart_id, party, state_code, chamber, district,
              to_char(current_term_start, 'YYYY-MM-DD') AS start, to_char(current_term_end, 'YYYY-MM-DD') AS end,
              is_active, website_url, src_sha256
         FROM members.members WHERE bioguide_id = $1`,
      [z.get('C000127')]
    );
    expect(cantwell).toEqual({
      first_name: 'Maria', last_name: 'Cantwell', full_name: 'Maria Cantwell', nickname: null,
      fec_ids: ['S8WA00194', 'H2WA01054'], lis_member_id: 'S275', icpsr_id: 39310, wikidata_id: 'Q22250',
      ballotpedia_id: 'Maria Cantwell', opensecrets_id: 'N00007836', govtrack_id: 300018, thomas_id: '00172',
      votesmart_id: 27122, party: 'Democrat', state_code: 'WA', chamber: 'senate', district: null,
      start: shifted('2025-01-03'), end: shifted('2031-01-03'), is_active: true, website_url: 'https://www.cantwell.senate.gov',
      src_sha256: armed.find((i) => i.natural_key === LEGIS_FILES.current)!.payload.sha256,
    });
    // No FEC id: the empty array, never NULL.
    const { rows: [graham] } = await admin.query<{ fec_ids: string[]; empty: boolean }>(
      `SELECT fec_ids, fec_ids = '{}'::text[] AS empty FROM members.members WHERE bioguide_id = $1`,
      [z.get('G000608')]
    );
    expect(graham).toEqual({ fec_ids: [], empty: true });
    const { rows: active } = await admin.query<{ is_active: boolean; n: number }>(
      `SELECT is_active, count(*)::int AS n FROM members.members WHERE bioguide_id LIKE 'Z9%' GROUP BY 1 ORDER BY 1`
    );
    expect(active).toEqual([{ is_active: false, n: 4 }, { is_active: true, n: 20 }]);
    const { rows: [house] } = await admin.query(
      `SELECT chamber, district, state_code FROM members.members WHERE bioguide_id = $1`,
      [z.get('G000568')]
    );
    expect(house).toEqual({ chamber: 'house', district: '9', state_code: 'VA' });

    // Terms: every term of everyone kept (104 current + 24 historical), house/senate, with the file's sha256.
    expect(await count(`SELECT count(*)::int AS n FROM members.member_terms t JOIN members.members m ON m.id = t.member_id WHERE m.bioguide_id LIKE 'Z9%'`)).toBe(128);
    const { rows: terms } = await admin.query(
      `SELECT t.chamber, t.state_code, t.district, t.senate_class, t.party, to_char(t.start_date, 'YYYY-MM-DD') AS start,
              to_char(t.end_date, 'YYYY-MM-DD') AS end, t.how, t.party_affiliations
         FROM members.member_terms t JOIN members.members m ON m.id = t.member_id
        WHERE m.bioguide_id = ANY($1) ORDER BY m.bioguide_id, t.start_date`,
      [[z.get('G000608'), z.get('C000127')]]
    );
    expect(terms.slice(0, 2)).toEqual([
      { chamber: 'house', state_code: 'WA', district: 1, senate_class: null, party: 'Democrat', start: shifted('1993-01-05'), end: shifted('1995-01-03'), how: null, party_affiliations: null },
      { chamber: 'senate', state_code: 'WA', district: null, senate_class: 1, party: 'Democrat', start: shifted('2001-01-03'), end: shifted('2007-01-03'), how: null, party_affiliations: null },
    ]);
    expect(terms.at(-1)).toEqual({
      chamber: 'senate', state_code: 'SC', district: null, senate_class: 2, party: 'Republican',
      start: shifted('2026-07-14'), end: shifted('2027-01-03'), how: 'appointment', party_affiliations: null,
    });
    const { rows: [sinema] } = await admin.query(
      `SELECT t.party_affiliations FROM members.member_terms t JOIN members.members m ON m.id = t.member_id
        WHERE m.bioguide_id = $1 AND t.party_affiliations IS NOT NULL`,
      [z.get('S001191')]
    );
    expect(sinema.party_affiliations).toEqual([
      { start: shifted('2019-01-03'), end: shifted('2022-12-08'), party: 'Democrat' },
      { start: shifted('2022-12-09'), end: shifted('2025-01-03'), party: 'Independent', caucus: 'Democrat' },
    ]);
    // Kept: everyone with a term ending after the cutoff; not Shelby, whose last term ended on it.
    expect(await count('SELECT count(*)::int AS n FROM members.members WHERE bioguide_id = ANY($1)', [[z.get('S000320'), z.get('D000482')]])).toBe(0);

    // Committees, subcommittees under their parents, and the congress's assignments.
    const { rows: committees } = await admin.query(
      `SELECT c.code, c.name, c.chamber, c.url, p.code AS parent FROM members.committees c
         LEFT JOIN members.committees p ON p.id = c.parent_committee_id WHERE c.code LIKE 'Z9%' ORDER BY c.code`
    );
    expect(committees.map((c) => [c.code, c.parent, c.chamber])).toEqual([
      ['Z9HSHA', null, 'house'], ['Z9HSHA08', 'Z9HSHA', 'house'], ['Z9HSHA27', 'Z9HSHA', 'house'],
      ['Z9JSTX', null, 'joint'], ['Z9SSEV', null, 'senate'], ['Z9SSEV08', 'Z9SSEV', 'senate'],
      ['Z9SSEV09', 'Z9SSEV', 'senate'], ['Z9SSEV10', 'Z9SSEV', 'senate'], ['Z9SSEV15', 'Z9SSEV', 'senate'],
    ]);
    expect(committees[0]).toMatchObject({ name: 'House Committee on House Administration', url: 'https://cha.house.gov/' });
    expect(await assignmentCount()).toBe(51);
    const { rows: [chair] } = await admin.query(
      `SELECT cm.side, cm.rank, cm.title FROM members.committee_memberships cm
         JOIN members.committees c ON c.id = cm.committee_id JOIN members.members m ON m.id = cm.member_id
        WHERE c.code = 'Z9SSEV' AND m.bioguide_id = $1 AND cm.congress = $2`,
      [z.get('C001047'), CONGRESS]
    );
    expect(chair).toEqual({ side: 'majority', rank: 1, title: 'Chairman' });

    // ops.source_files: one row per file, at its sha256, the upstream ETag (no parser prefix) and the parser version.
    const { rows: sourceFiles } = await admin.query(
      'SELECT natural_key, current_sha256, upstream_version, parser_version FROM ops.source_files WHERE source = $1 ORDER BY natural_key',
      [s.cfg.source]
    );
    expect(sourceFiles).toEqual(armed.map((i) => ({
      natural_key: i.natural_key, current_sha256: i.payload.sha256,
      upstream_version: served[i.natural_key as LegisFile].etag, parser_version: PARSER_VERSION,
    })));

    // Each check finds every key it should and misses a wrong one (a subcommittee under another parent included).
    const [members, top, subs, assignments] = legisChecks(s.cfg);
    const missing = async (keyQuery: string, keys: string[]) =>
      (await admin.query<{ k: string }>(`SELECT k FROM UNNEST($1::text[]) k WHERE NOT EXISTS (${keyQuery}) ORDER BY k`, [keys])).rows.map((r) => r.k);
    // A member row without terms doesn't count as loaded.
    await admin.query(
      `INSERT INTO members.members (bioguide_id, first_name, last_name, full_name, party, state_code, chamber)
       VALUES ('Z9ZZZZY', 'No', 'Terms', 'No Terms', 'Democrat', 'WA', 'house')`
    );
    expect(await missing(members.keyQuery, [z.get('C000127')!, z.get('S001197')!, 'Z9ZZZZY', 'Z9ZZZZZ'])).toEqual(['Z9ZZZZY', 'Z9ZZZZZ']);
    await admin.query(`DELETE FROM members.members WHERE bioguide_id = 'Z9ZZZZY'`);
    expect(await missing(top.keyQuery, ['Z9SSEV', 'Z9SSEV08'])).toEqual(['Z9SSEV08']);
    expect(await missing(subs.keyQuery, ['Z9SSEV/Z9SSEV08', 'Z9HSHA/Z9SSEV08'])).toEqual(['Z9HSHA/Z9SSEV08']);
    expect(await missing(assignments.keyQuery, [`${CONGRESS}/Z9SSEV/${z.get('C001047')}`, `${CONGRESS - 1}/Z9SSEV/${z.get('C001047')}`]))
      .toEqual([`${CONGRESS - 1}/Z9SSEV/${z.get('C001047')}`]);

    // The assert phase: 4 checks, all passing; the run finishes.
    await finalize(s);
    await drain(s);
    await finalize(s);
    expect(await getRun(admin, planned.runId)).toMatchObject({ status: 'succeeded', phase: 'done' });
    const { rows: assertions } = await admin.query(
      'SELECT check_name, expected::int, actual::int, passed FROM ops.count_assertions WHERE run_id = $1 ORDER BY check_name',
      [planned.runId]
    );
    expect(assertions).toEqual([
      { check_name: m.assignments.source, expected: 51, actual: 51, passed: true },
      { check_name: m.committees.source, expected: 3, actual: 3, passed: true },
      { check_name: m.members.source, expected: 24, actual: 24, passed: true },
      { check_name: m.subcommittees.source, expected: 6, actual: 6, passed: true },
    ]);
  });

  it('the membership file waits (60 s) for the other three items without spending attempts', async () => {
    const s = await setup();
    const served = servedV1();
    await track(served);
    await plan(s, upstream(served).fetch);
    // Only the membership file is eligible.
    await admin.query(
      `UPDATE ops.work_items SET run_after = NOW() + interval '1 hour' WHERE kind = $1 AND natural_key <> $2`,
      [s.cfg.kind, LEGIS_FILES.membership]
    );
    expect(await tick(s)).toMatchObject({ items: 1 });
    const deferred = await item(s, LEGIS_FILES.membership);
    expect(deferred).toMatchObject({
      status: 'pending', attempts: 0, max_attempts: 20, // the wait gave its attempt back
      last_error: 'waiting for committees-current.json, legislators-current.json, legislators-historical.json to succeed',
    });
    expect(deferred.secs).toBeGreaterThan(50);
    expect(deferred.secs).toBeLessThanOrEqual(60);
    expect(await assignmentCount()).toBe(0);

    // The others run; the membership file is still waiting out its minute.
    await admin.query(`UPDATE ops.work_items SET run_after = NOW() WHERE kind = $1 AND natural_key <> $2`, [s.cfg.kind, LEGIS_FILES.membership]);
    await drain(s);
    expect((await items(s)).map((i) => [i.natural_key, i.status])).toEqual([
      [LEGIS_FILES.membership, 'pending'],
      [LEGIS_FILES.committees, 'succeeded'],
      [LEGIS_FILES.current, 'succeeded'],
      [LEGIS_FILES.historical, 'succeeded'],
    ]);
    await admin.query('UPDATE ops.work_items SET run_after = NOW() WHERE kind = $1', [s.cfg.kind]);
    await drain(s);
    expect(await item(s, LEGIS_FILES.membership)).toMatchObject({ status: 'succeeded', attempts: 1 });
    expect(await assignmentCount()).toBe(51);
  });

  it('dependency waits cost no attempt for 6 h from the run start; after that they count, so an outage still ends', async () => {
    const s = await setup();
    const served = servedV1();
    await track(served);
    const [planned] = await plan(s, upstream(served).fetch);
    // The other three items are held back (their lane is busy, or upstream is down): only the membership file runs.
    await admin.query(
      `UPDATE ops.work_items SET run_after = NOW() + interval '1 day' WHERE kind = $1 AND natural_key <> $2`,
      [s.cfg.kind, LEGIS_FILES.membership]
    );
    const waitOnce = async () => {
      await admin.query('UPDATE ops.work_items SET run_after = NOW() WHERE kind = $1 AND natural_key = $2', [s.cfg.kind, LEGIS_FILES.membership]);
      expect(await tick(s)).toMatchObject({ items: 1 });
      return item(s, LEGIS_FILES.membership);
    };
    // More waits than max_attempts (20): with each counting, the 20th would dead-letter it after ~20 minutes.
    for (let i = 0; i < LEGIS_MAX_ATTEMPTS + 5; i++) {
      expect(await waitOnce()).toMatchObject({ status: 'pending', attempts: 0 });
    }
    // Six hours into the run, the waits count again: an outage that long ends in the dead list and fails the run.
    await admin.query(`UPDATE ops.ingest_runs SET started_at = started_at - interval '6 hours 1 minute' WHERE run_id = $1`, [planned.runId]);
    const counted = await waitOnce();
    expect(counted).toMatchObject({ status: 'pending', attempts: 1 });
    expect(counted.last_error).toMatch(/^waiting for .* to succeed \(the 6 h wait budget is spent: waits now count\)$/);
    await admin.query('UPDATE ops.work_items SET attempts = max_attempts - 1 WHERE kind = $1 AND natural_key = $2', [s.cfg.kind, LEGIS_FILES.membership]);
    expect(await waitOnce()).toMatchObject({ status: 'dead', attempts: LEGIS_MAX_ATTEMPTS });
    expect(await assignmentCount()).toBe(0);
  });

  it('an unknown bioguide or committee code defers the whole membership file (6 h): no assignment is written', async () => {
    const s = await setup();
    const served = servedV1();
    // Mechanical rewrite: one assignment names a bioguide no file has, another a committee code no file has.
    const first = z.get('C001047')!;
    served[LEGIS_FILES.membership].body = files[LEGIS_FILES.membership]
      .replace(`"bioguide": "${first}"`, '"bioguide": "Z9ZZZZZ"')
      .replace('"Z9HSHA08": [', '"Z9HSHA99": [');
    await track(served);
    await plan(s, upstream(served).fetch);
    await drain(s);
    const deferred = await item(s, LEGIS_FILES.membership);
    expect(deferred).toMatchObject({
      status: 'pending', attempts: 1,
      last_error: 'committee-membership-current.json: unknown bioguides Z9ZZZZZ; unknown committee codes Z9HSHA99',
    });
    expect(deferred.secs).toBeGreaterThan(6 * 3600 - 60);
    expect(await assignmentCount()).toBe(0);
    // The rest of the file was loaded.
    expect(await memberCount()).toBe(24);
  });

  it('a changed file rewrites only the rows whose data changed; assignments it no longer lists are deleted', async () => {
    const s = await setup();
    const served = servedV1();
    await track(served);
    expect((await fullRun(s, upstream(served).fetch)).status).toBe('succeeded');
    const xmins = async () =>
      new Map((await admin.query<{ bioguide_id: string; xmin: string }>(
        `SELECT bioguide_id, xmin::text FROM members.members WHERE bioguide_id LIKE 'Z9%'`
      )).rows.map((r) => [r.bioguide_id, r.xmin]));
    const before = await xmins();

    // v2, mechanical rewrites of the real files: Cantwell's website moves; one assignment to HSHA08 is gone and
    // the second on SSEV changes rank.
    served[LEGIS_FILES.current] = {
      body: files[LEGIS_FILES.current].replaceAll('"url": "https://www.cantwell.senate.gov"', '"url": "https://www.cantwell.senate.gov/v2"'),
      etag: 'W/"v2-current"',
    };
    const membership = JSON.parse(files[LEGIS_FILES.membership]) as Record<string, { bioguide: string; rank: number }[]>;
    const gone = membership.Z9HSHA08.shift()!;
    membership.Z9SSEV[1].rank = 7;
    served[LEGIS_FILES.membership] = { body: JSON.stringify(membership, null, 2), etag: 'W/"v2-membership"' };
    await track(served);
    expect((await fullRun(s, upstream(served).fetch)).status).toBe('succeeded');

    const cantwell = z.get('C000127')!;
    const after = await xmins();
    expect([...after].filter(([b, x]) => before.get(b) !== x).map(([b]) => b)).toEqual([cantwell]);
    const { rows: [row] } = await admin.query('SELECT website_url FROM members.members WHERE bioguide_id = $1', [cantwell]);
    expect(row.website_url).toBe('https://www.cantwell.senate.gov/v2');

    expect(await assignmentCount()).toBe(50);
    const assignment = (code: string, bioguide: string) =>
      admin.query(
        `SELECT cm.rank FROM members.committee_memberships cm JOIN members.committees c ON c.id = cm.committee_id
           JOIN members.members m ON m.id = cm.member_id WHERE c.code = $1 AND m.bioguide_id = $2 AND cm.congress = $3`,
        [code, bioguide, CONGRESS]
      );
    expect((await assignment('Z9HSHA08', gone.bioguide)).rows).toEqual([]);
    expect((await assignment('Z9SSEV', membership.Z9SSEV[1].bioguide)).rows).toEqual([{ rank: 7 }]);
  });

  it('a second run: 304s still give manifests, a member gone from both files keeps its last state, a new ETag on the same bytes writes nothing', async () => {
    const s = await setup();
    const served = servedV1();
    await track(served);
    const first = await fullRun(s, upstream(served).fetch);
    expect(first.status).toBe('succeeded');
    const dropped = z.get('J000310')!; // Julie Johnson: one term; still listed on a committee
    const before = (await admin.query('SELECT * FROM members.members WHERE bioguide_id = $1', [dropped])).rows[0];
    const committeesBefore = (await admin.query(`SELECT code, xmin::text FROM members.committees WHERE code LIKE 'Z9%' ORDER BY code`)).rows;

    // v2: legislators-current.json without her (the real file, trimmed one person further); committees under a new
    // ETag with the same bytes; the other two unchanged.
    const people = JSON.parse(files[LEGIS_FILES.current]) as { id: { bioguide: string } }[];
    served[LEGIS_FILES.current] = {
      body: JSON.stringify(people.filter((p) => p.id.bioguide !== dropped), null, 2),
      etag: 'W/"v2-current"',
    };
    served[LEGIS_FILES.committees] = { body: served[LEGIS_FILES.committees].body, etag: 'W/"v2-committees"' };
    await track(served);
    const server = upstream(served);
    const second = await fullRun(s, server.fetch);
    expect(second).toMatchObject({ status: 'succeeded', phase: 'done' });
    expect(server.inits.map((i) => new Headers(i.headers).get('if-none-match')).sort()).toEqual(
      Object.values(servedV1()).map((f) => f.etag).sort()
    );

    const after = await items(s);
    const byFile = new Map(after.map((i) => [i.natural_key, i]));
    expect(byFile.get(LEGIS_FILES.current)).toMatchObject({ run_id: second.run_id, version: versionOf(LEGIS_FILES.current, 'W/"v2-current"'), result: { members: 19, terms: 103 } });
    expect(byFile.get(LEGIS_FILES.committees)).toMatchObject({ run_id: second.run_id, result: { skipped: 'unchanged' } });
    expect(byFile.get(LEGIS_FILES.historical)).toMatchObject({ run_id: first.run_id, version: versionOf(LEGIS_FILES.historical, servedV1()[LEGIS_FILES.historical].etag) });
    expect(byFile.get(LEGIS_FILES.membership)).toMatchObject({ run_id: first.run_id });
    expect((await admin.query(`SELECT code, xmin::text FROM members.committees WHERE code LIKE 'Z9%' ORDER BY code`)).rows).toEqual(committeesBefore);

    // The 304'd and unchanged files still gave this run its manifests.
    const { rows: manifests } = await admin.query<{ source: string; expected_count: number }>(
      'SELECT source, expected_count::int FROM ops.source_manifests WHERE run_id = $1 ORDER BY source',
      [second.run_id]
    );
    const m = legisManifests(s.cfg);
    expect(manifests).toEqual([
      { source: m.assignments.source, expected_count: 51 },
      { source: m.committees.source, expected_count: 3 },
      { source: m.members.source, expected_count: 23 },
      { source: m.subcommittees.source, expected_count: 6 },
    ]);

    // Never deleted: she keeps her last state, terms included.
    expect((await admin.query('SELECT * FROM members.members WHERE bioguide_id = $1', [dropped])).rows[0]).toEqual(before);
    expect(await count(
      'SELECT count(*)::int AS n FROM members.member_terms t JOIN members.members m ON m.id = t.member_id WHERE m.bioguide_id = $1',
      [dropped]
    )).toBe(1);
    expect(await memberCount()).toBe(24);
  });

  /**
   * legislators-current.json once the next congress is sworn in, mechanically: the first person gets a term starting
   * on the start of congress 902 (the 120th's 2027-01-03, shifted).
   */
  const sworn902 = (body: string) => {
    const people = JSON.parse(body) as { terms: Record<string, unknown>[] }[];
    people[0].terms.push({ ...people[0].terms.at(-1), start: shifted('2027-01-03'), end: shifted('2033-01-03') });
    return JSON.stringify(people, null, 2);
  };

  it('assignments are filed under the congress legislators-current.json reflects, not the calendar', async () => {
    let congresses = [CONGRESS - 1, CONGRESS]; // before January 3: 900 and 901 (the 118th and 119th)
    const s = await setup(() => congresses);
    const served = servedV1();
    await track(served);
    const assignmentsIn = (congress: number) =>
      count('SELECT count(*)::int AS n FROM members.committee_memberships WHERE congress = $1', [congress]);
    const manifestCount = async (runId: string) =>
      (await admin.query<{ expected_count: number; keys_r2_key: string }>(
        'SELECT expected_count::int FROM ops.source_manifests WHERE run_id = $1 AND source = $2',
        [runId, legisManifests(s.cfg).assignments.source]
      )).rows[0].expected_count;

    // (1) Before January 3, the file shows 901's terms: 901.
    const first = await fullRun(s, upstream(served).fetch);
    expect(first.status).toBe('succeeded');
    expect(await item(s, LEGIS_FILES.membership)).toMatchObject({ payload: { congress: CONGRESS }, result: { congress: CONGRESS, assignments: 51 } });

    // (2) January 3: 902 is configured, but legislators-current.json still shows only 901's terms. Upstream edits the
    // 901 rosters (mechanically: one assignment fewer). They are 901's: 901 has 50, 902 nothing.
    congresses = [CONGRESS - 1, CONGRESS, CONGRESS + 1];
    const membership = JSON.parse(files[LEGIS_FILES.membership]) as Record<string, unknown[]>;
    membership.Z9HSHA08.shift();
    served[LEGIS_FILES.membership] = { body: JSON.stringify(membership, null, 2), etag: 'W/"v2-membership"' };
    await track(served);
    const second = await fullRun(s, upstream(served).fetch);
    expect(second).toMatchObject({ status: 'succeeded', phase: 'done' });
    expect(await item(s, LEGIS_FILES.membership)).toMatchObject({
      run_id: second.run_id, version: versionOf(LEGIS_FILES.membership, 'W/"v2-membership"'),
      payload: { congress: CONGRESS }, result: { congress: CONGRESS, assignments: 50 },
    });
    expect([await assignmentsIn(CONGRESS), await assignmentsIn(CONGRESS + 1)]).toEqual([50, 0]);
    expect(await manifestCount(second.run_id)).toBe(50);

    // (3) legislators-current.json shows 902's terms; the membership bytes are unchanged. The same bytes are now
    // 902's: the item is re-armed (its version names the congress) and writes them, although ops.source_files
    // already has them (from 901). 901 keeps its rows.
    served[LEGIS_FILES.current] = { body: sworn902(files[LEGIS_FILES.current]), etag: 'W/"v2-current"' };
    await track(served);
    const third = await fullRun(s, upstream(served).fetch);
    expect(third).toMatchObject({ status: 'succeeded', phase: 'done' });
    expect(await item(s, LEGIS_FILES.membership)).toMatchObject({
      run_id: third.run_id, version: versionOf(LEGIS_FILES.membership, 'W/"v2-membership"', { congress: CONGRESS + 1 }),
      payload: { congress: CONGRESS + 1 }, result: { congress: CONGRESS + 1, assignments: 50 },
    });
    expect([await assignmentsIn(CONGRESS), await assignmentsIn(CONGRESS + 1)]).toEqual([50, 50]);
    expect(await manifestCount(third.run_id)).toBe(50);

    // Nothing changed: nothing is re-armed.
    const fourth = await fullRun(s, upstream(served).fetch);
    expect(fourth.status).toBe('succeeded');
    expect((await items(s)).map((i) => i.run_id)).toEqual(
      Object.values(LEGIS_FILES).sort().map((f) => (f === LEGIS_FILES.current || f === LEGIS_FILES.membership ? third.run_id : first.run_id))
    );
  });

  it('a body that comes back after a newer one died is written to the newer congress, not skipped', async () => {
    let congresses = [CONGRESS - 1, CONGRESS];
    const s = await setup(() => congresses);
    const served = servedV1();
    await track(served);
    expect((await fullRun(s, upstream(served).fetch)).status).toBe('succeeded'); // bytes A on 901

    // After the rollover legislators-current.json shows 902's terms, and bytes B (mechanically: one unknown
    // bioguide) are armed for 902 and never written: the item dies and the run is failed.
    congresses = [CONGRESS - 1, CONGRESS, CONGRESS + 1];
    served[LEGIS_FILES.current] = { body: sworn902(files[LEGIS_FILES.current]), etag: 'W/"v2-current"' };
    const original = served[LEGIS_FILES.membership].body;
    served[LEGIS_FILES.membership] = {
      body: original.replace(`"bioguide": "${z.get('C001047')}"`, '"bioguide": "Z9ZZZZZ"'), etag: 'W/"v2-membership"',
    };
    await track(served);
    const [second] = await plan(s, upstream(served).fetch);
    await drain(s);
    expect(await item(s, LEGIS_FILES.membership)).toMatchObject({ status: 'pending', payload: { congress: CONGRESS + 1 } });
    await admin.query(`UPDATE ops.work_items SET status = 'dead' WHERE kind = $1 AND natural_key = $2`, [s.cfg.kind, LEGIS_FILES.membership]);
    await failRun(admin, second.runId, 'test: the membership item died');

    // Upstream goes back to bytes A. ops.source_files still has A, but 902 has none of its rows: it must write.
    served[LEGIS_FILES.membership] = { body: original, etag: 'W/"v3-membership"' };
    const third = await fullRun(s, upstream(served).fetch);
    expect(third).toMatchObject({ status: 'succeeded', phase: 'done' });
    expect(await item(s, LEGIS_FILES.membership)).toMatchObject({
      status: 'succeeded', payload: { congress: CONGRESS + 1 }, result: { congress: CONGRESS + 1, assignments: 51 },
    });
  });

  /**
   * The membership body with one assignment moved to a committee its member isn't on (mechanically), so it lists a
   * key the original body doesn't: a stale roster is then missing a manifest key, not just off by a count.
   */
  const movedAssignment = (body: string) => {
    const m = JSON.parse(body) as Record<string, { bioguide: string; rank: number }[]>;
    for (const to of Object.keys(m)) {
      for (const from of Object.keys(m)) {
        if (from === to) continue;
        const entry = m[from].find((e) => !m[to].some((t) => t.bioguide === e.bioguide));
        if (!entry) continue;
        m[from] = m[from].filter((e) => e !== entry);
        m[to].push({ ...entry, rank: m[to].length + 1 });
        return { body: JSON.stringify(m, null, 2), key: `${to}/${entry.bioguide}` };
      }
    }
    throw new Error('movedAssignment: no assignment to move');
  };

  it('the roster congress moving back: the membership file is rewritten to the older congress, never skipped as unchanged', async () => {
    // After January 3 (900–902 configured). A on 901; legislators-current.json shows 902's terms and B is written to
    // 902; then it shows only 901's terms again (upstream reverted). B is now 901's: 901 must hold B, not keep A.
    const s = await setup(() => [CONGRESS - 1, CONGRESS, CONGRESS + 1]);
    const served = servedV1();
    const original = served[LEGIS_FILES.current].body;
    await track(served);
    const assignmentKeys = async (congress: number) =>
      (await admin.query<{ k: string }>(
        `SELECT c.code || '/' || m.bioguide_id AS k FROM members.committee_memberships cm
           JOIN members.committees c ON c.id = cm.committee_id JOIN members.members m ON m.id = cm.member_id
          WHERE cm.congress = $1 ORDER BY 1`,
        [congress]
      )).rows.map((r) => r.k);
    expect((await fullRun(s, upstream(served).fetch)).status).toBe('succeeded'); // A on 901
    const a901 = await assignmentKeys(CONGRESS);
    expect(a901).toHaveLength(51);

    const b = movedAssignment(files[LEGIS_FILES.membership]);
    served[LEGIS_FILES.current] = { body: sworn902(original), etag: 'W/"v2-current"' };
    served[LEGIS_FILES.membership] = { body: b.body, etag: 'W/"v2-membership"' };
    await track(served);
    expect((await fullRun(s, upstream(served).fetch)).status).toBe('succeeded'); // B on 902
    expect(await assignmentKeys(CONGRESS + 1)).toContain(b.key);

    served[LEGIS_FILES.current] = { body: original, etag: 'W/"v3-current"' }; // back to 901's terms; B unchanged (304)
    await track(served);
    const third = await fullRun(s, upstream(served).fetch);
    expect(third).toMatchObject({ status: 'succeeded', phase: 'done' });
    expect(await item(s, LEGIS_FILES.membership)).toMatchObject({
      run_id: third.run_id, version: versionOf(LEGIS_FILES.membership, 'W/"v2-membership"', { congress: CONGRESS }),
      result: { congress: CONGRESS, assignments: 51 },
    });
    const b901 = await assignmentKeys(CONGRESS);
    expect(b901).toContain(b.key);
    expect(b901).toEqual(await assignmentKeys(CONGRESS + 1));
  });

  it('a dead dependency dead-letters the membership file at once, naming it; a new version of it re-arms both', async () => {
    const s = await setup();
    const served = servedV1();
    await track(served);
    const [planned] = await plan(s, upstream(served).fetch);
    // legislators-current.json died (here: marked dead); the other two are still to run.
    await admin.query(`UPDATE ops.work_items SET status = 'dead' WHERE kind = $1 AND natural_key = $2`, [s.cfg.kind, LEGIS_FILES.current]);
    await admin.query(
      `UPDATE ops.work_items SET run_after = NOW() + interval '1 hour' WHERE kind = $1 AND natural_key <> $2`,
      [s.cfg.kind, LEGIS_FILES.membership]
    );
    expect(await tick(s)).toMatchObject({ items: 1 });
    const membership = await item(s, LEGIS_FILES.membership);
    expect(membership).toMatchObject({ status: 'dead', attempts: 1 });
    expect(membership.last_error).toBe(
      'LegisDependencyError: committee-membership-current.json: a dependency is dead: legislators-current.json ' +
        '(re-armed with it: a new version or a redrive)'
    );
    expect(await assignmentCount()).toBe(0);

    // The run fails. Upstream publishes a new legislators-current.json: the next run re-arms it, and the membership
    // file with it (its own version is unchanged), so both are written.
    await failRun(admin, planned.runId, 'test: dead items');
    await admin.query('UPDATE ops.work_items SET run_after = NOW() WHERE kind = $1', [s.cfg.kind]); // no longer held
    served[LEGIS_FILES.current] = { body: served[LEGIS_FILES.current].body, etag: 'W/"v2-current"' };
    const next = await fullRun(s, upstream(served).fetch);
    expect(next).toMatchObject({ status: 'succeeded', phase: 'done' });
    expect(await item(s, LEGIS_FILES.membership)).toMatchObject({ status: 'succeeded', run_id: next.run_id, attempts: 1 });
    expect(await assignmentCount()).toBe(51);
  });

  it('dependency waits count once the run that armed the item is no longer running, however recent it is', async () => {
    const s = await setup();
    const served = servedV1();
    await track(served);
    const [planned] = await plan(s, upstream(served).fetch);
    await admin.query(
      `UPDATE ops.work_items SET run_after = NOW() + interval '1 day' WHERE kind = $1 AND natural_key <> $2`,
      [s.cfg.kind, LEGIS_FILES.membership]
    );
    await failRun(admin, planned.runId, 'test: the run was failed');
    expect(await tick(s)).toMatchObject({ items: 1 });
    const counted = await item(s, LEGIS_FILES.membership);
    expect(counted).toMatchObject({ status: 'pending', attempts: 1 });
    expect(counted.last_error).toMatch(/^waiting for .* to succeed \(the run that armed it is no longer running: waits now count\)$/);
  });

  it('the historical cutoff follows the configured congresses: extending them back re-arms the file and writes the people it now keeps', async () => {
    // Congresses 901 and 902 only: the cutoff is 901's start, so Sasse (out five days into 900) and Sinema (out on
    // 901's first day) aren't kept.
    let congresses = [CONGRESS, CONGRESS + 1];
    const s = await setup(() => congresses);
    const served = servedV1();
    await track(served);
    expect((await fullRun(s, upstream(served).fetch)).status).toBe('succeeded');
    expect(await item(s, LEGIS_FILES.historical)).toMatchObject({
      version: versionOf(LEGIS_FILES.historical, served[LEGIS_FILES.historical].etag, { cutoff: shifted('2025-01-03') }),
      result: { members: 2 },
    });
    expect(await memberCount()).toBe(22);

    // The range is extended back to 900: same bytes, same ETag. The item is re-armed with the new cutoff, forced
    // (skip rule 2 would see unchanged bytes). This run dies before the item runs (held back here).
    congresses = [CONGRESS - 1, CONGRESS, CONGRESS + 1];
    const [second] = await plan(s, upstream(served).fetch);
    expect(await item(s, LEGIS_FILES.historical)).toMatchObject({
      status: 'pending', run_id: second.runId, version: versionOf(LEGIS_FILES.historical, served[LEGIS_FILES.historical].etag),
      payload: { keepTermsEndingAfter: CUTOFF, force: true },
    });
    // The other three files were not re-armed.
    expect((await items(s)).filter((i) => i.run_id === second.runId).map((i) => i.natural_key)).toEqual([LEGIS_FILES.historical]);
    await failRun(admin, second.runId, 'test: the run died');

    // The next run sees the same bytes under a new ETag: the item is re-armed again with the same cutoff, and keeps the
    // force it never used. It rewrites the file, so the run's 24-person manifest is met.
    served[LEGIS_FILES.historical] = { body: served[LEGIS_FILES.historical].body, etag: 'W/"v2-historical"' };
    const third = await fullRun(s, upstream(served).fetch);
    expect(third).toMatchObject({ status: 'succeeded', phase: 'done' });
    expect(await item(s, LEGIS_FILES.historical)).toMatchObject({
      status: 'succeeded', run_id: third.run_id, version: versionOf(LEGIS_FILES.historical, 'W/"v2-historical"'),
      payload: { keepTermsEndingAfter: CUTOFF, force: true }, result: { members: 4 },
    });
    expect(await memberCount()).toBe(24);

    // Once it has run, a new ETag on the same bytes is not forced again: it skips.
    served[LEGIS_FILES.historical] = { body: served[LEGIS_FILES.historical].body, etag: 'W/"v3-historical"' };
    expect((await fullRun(s, upstream(served).fetch)).status).toBe('succeeded');
    expect(await item(s, LEGIS_FILES.historical)).toMatchObject({ payload: { keepTermsEndingAfter: CUTOFF }, result: { skipped: 'unchanged' } });
    expect((await item(s, LEGIS_FILES.historical)).payload.force).toBeUndefined();
  });

  it('a PARSER_VERSION bump re-arms all four items, which rewrite from R2 with no new download; the next run skips them', async () => {
    const s = await setup();
    const served = servedV1();
    await track(served);
    const first = await fullRun(s, upstream(served).fetch);
    expect(first.status).toBe('succeeded');
    const termXmins = async () =>
      new Set((await admin.query<{ x: string }>(
        `SELECT DISTINCT t.xmin::text AS x FROM members.member_terms t JOIN members.members m ON m.id = t.member_id
          WHERE m.bioguide_id LIKE 'Z9%'`
      )).rows.map((r) => r.x));
    const before = await termXmins();

    // The constant bumped: the handler and the enqueue read it through the config object they were built with.
    const bumped = PARSER_VERSION + 1;
    s.cfg.parserVersion = bumped;
    const server = upstream(served); // the same bodies under the same ETags
    const second = await fullRun(s, server.fetch);
    expect(second).toMatchObject({ status: 'succeeded', phase: 'done' });
    // Still conditional on the stored ETags: four 304s, nothing downloaded again; the items read R2.
    expect(server.inits.map((i) => new Headers(i.headers).get('if-none-match')).sort()).toEqual(
      Object.values(served).map((f) => f.etag).sort()
    );
    const after = await items(s);
    expect(after.map((i) => [i.natural_key, i.status, i.run_id, i.version, 'skipped' in (i.result ?? {})])).toEqual(
      Object.values(LEGIS_FILES).sort().map((f) => [f, 'succeeded', second.run_id, versionOf(f, served[f].etag, { parser: bumped }), false])
    );
    // Every term rewritten by the new parser; ops.source_files at the new version.
    const rewritten = await termXmins();
    expect([...rewritten].filter((x) => before.has(x))).toEqual([]);
    expect((await admin.query('SELECT DISTINCT parser_version FROM ops.source_files WHERE source = $1', [s.cfg.source])).rows)
      .toEqual([{ parser_version: bumped }]);

    // The next run at that version re-arms nothing.
    const third = await fullRun(s, upstream(served).fetch);
    expect(third.status).toBe('succeeded');
    expect((await items(s)).map((i) => i.run_id)).toEqual(Array(4).fill(second.run_id));
  });

  it('the exception list with a parser bump: unchanged files (304s) re-arm, McEachin is written with his terms, the members assertion counts him', async () => {
    const s = await setup();
    // The synthetic stand-in for McEachin (M001200): re-elected in Nov 2022, died 2022-11-28, on the Clerk's 2023 roll 1.
    const mceachin = z.get('M001200')!;
    // Before the fix: the rule alone (the default list names M001200, which the synthetic file doesn't have).
    const served = servedV1();
    await track(served);
    const first = await fullRun(s, upstream(served).fetch);
    expect(first.status).toBe('succeeded');
    expect(await memberCount()).toBe(24);
    expect(await count('SELECT count(*)::int AS n FROM members.members WHERE bioguide_id = $1', [mceachin])).toBe(0);

    // The fix as deployed: the list names him and the parser version is bumped; upstream hasn't changed.
    s.cfg.alsoKeep = new Map([[mceachin, 'test: the synthetic McEachin']]);
    s.cfg.parserVersion = PARSER_VERSION + 1;
    const server = upstream(served);
    const second = await fullRun(s, server.fetch);
    expect([second.status, second.error]).toEqual(['succeeded', null]);
    expect(server.inits).toHaveLength(4); // four conditional GETs, all 304
    expect((await items(s)).map((i) => [i.natural_key, i.run_id])).toEqual(
      Object.values(LEGIS_FILES).sort().map((f) => [f, second.run_id])
    );
    expect(await item(s, LEGIS_FILES.historical)).toMatchObject({ result: { members: 5, terms: 27 } });

    const { rows: [row] } = await admin.query(
      `SELECT full_name, is_active, chamber, state_code, district, to_char(current_term_end, 'YYYY-MM-DD') AS end
         FROM members.members WHERE bioguide_id = $1`,
      [mceachin]
    );
    expect(row).toEqual({ full_name: 'A. Donald McEachin', is_active: false, chamber: 'house', state_code: 'VA', district: '4', end: shifted('2022-11-28') });
    const { rows: terms } = await admin.query(
      `SELECT t.chamber, t.state_code, t.district, to_char(t.start_date, 'YYYY-MM-DD') AS start, to_char(t.end_date, 'YYYY-MM-DD') AS end
         FROM members.member_terms t JOIN members.members m ON m.id = t.member_id WHERE m.bioguide_id = $1 ORDER BY t.start_date`,
      [mceachin]
    );
    expect(terms.map((t) => [t.start, t.end, t.district, t.state_code, t.chamber])).toEqual([
      [shifted('2017-01-03'), shifted('2019-01-03'), 4, 'VA', 'house'],
      [shifted('2019-01-03'), shifted('2021-01-03'), 4, 'VA', 'house'],
      [shifted('2021-01-03'), shifted('2022-11-28'), 4, 'VA', 'house'],
    ]);
    expect(await memberCount()).toBe(25);

    // The members manifest and assertion count him: 25 expected, 25 found.
    const m = legisManifests(s.cfg);
    const { rows: [assertion] } = await admin.query(
      'SELECT expected::int, actual::int, passed FROM ops.count_assertions WHERE run_id = $1 AND check_name = $2',
      [second.run_id, m.members.source]
    );
    expect(assertion).toEqual({ expected: 25, actual: 25, passed: true });
  });

  it('the membership file also waits for legislators-historical.json (members who left at the rollover move there)', async () => {
    const s = await setup();
    const served = servedV1();
    // Mechanical rewrite: one assignment names a member who is only in the historical file, as on January 3 when
    // the membership file still lists someone who just left.
    const departed = z.get('G000551')!;
    served[LEGIS_FILES.membership].body = files[LEGIS_FILES.membership].replace(`"bioguide": "${z.get('C001047')}"`, `"bioguide": "${departed}"`);
    await track(served);
    await plan(s, upstream(served).fetch);
    // The historical item is held back (another lane has it, or it failed transiently).
    await admin.query(
      `UPDATE ops.work_items SET run_after = NOW() + interval '1 hour' WHERE kind = $1 AND natural_key = $2`,
      [s.cfg.kind, LEGIS_FILES.historical]
    );
    await drain(s);
    const waiting = await item(s, LEGIS_FILES.membership);
    expect(waiting).toMatchObject({ status: 'pending', attempts: 0, last_error: 'waiting for legislators-historical.json to succeed' });
    expect(waiting.secs).toBeLessThanOrEqual(60);
    expect(await assignmentCount()).toBe(0);

    await admin.query('UPDATE ops.work_items SET run_after = NOW() WHERE kind = $1 AND natural_key = $2', [s.cfg.kind, LEGIS_FILES.historical]);
    await drain(s);
    await admin.query('UPDATE ops.work_items SET run_after = NOW() WHERE kind = $1', [s.cfg.kind]);
    await drain(s);
    expect(await item(s, LEGIS_FILES.membership)).toMatchObject({ status: 'succeeded', attempts: 1 });
    expect(await assignmentCount()).toBe(51);
  });

  /** Mechanical rewrites of one person in the synthetic legislators-current.json that the database refuses. */
  const refused: { name: string; rewrite: (person: { id: { bioguide: string }; name: Record<string, unknown>; terms: Record<string, unknown>[] }) => void; error: RegExp }[] = [
    {
      name: 'an unknown state code (23503, a foreign key)',
      rewrite: (p) => { for (const t of p.terms) t.state = 'ZZ'; },
      error: /writing members\.members: SQLSTATE 23503, constraint members_state_code_fkey: .*\(Key \(state_code\)=\(ZZ\) is not present in table "states"\.\); bioguide Z9\d{5}$/,
    },
    {
      name: 'a negative district on an earlier term (23514, a check)',
      rewrite: (p) => { p.terms[0].district = -1; },
      error: /writing members\.member_terms: SQLSTATE 23514, constraint member_terms_district_check: .*; bioguide Z9\d{5}$/,
    },
    {
      name: 'a term listed twice (23505, a unique key)',
      rewrite: (p) => { p.terms.push({ ...p.terms[0] }); },
      error: /writing members\.member_terms: SQLSTATE 23505, constraint member_terms_member_id_chamber_start_date_key: .*; bioguide Z9\d{5}$/,
    },
    {
      name: 'a nickname longer than its column (22001, a data exception)',
      rewrite: (p) => { p.name.nickname = 'N'.repeat(51); },
      error: /writing members\.members: SQLSTATE 22001: value too long for type character varying\(50\)$/,
    },
  ];

  it.each(refused)('a body the database refuses for its data dead-letters on the first attempt, naming why: $name', async ({ rewrite, error }) => {
    const s = await setup();
    const served = servedV1();
    const people = JSON.parse(files[LEGIS_FILES.current]) as Parameters<typeof rewrite>[0][];
    const culprit = people.find((p) => p.id.bioguide === z.get('G000568'))!; // a House member with eight terms
    rewrite(culprit);
    served[LEGIS_FILES.current] = { body: JSON.stringify(people, null, 2), etag: 'W/"v1-refused"' };
    await track(served);
    await plan(s, upstream(served).fetch);
    // Only the current file runs.
    await admin.query(`UPDATE ops.work_items SET run_after = NOW() + interval '1 day' WHERE kind = $1 AND natural_key <> $2`, [s.cfg.kind, LEGIS_FILES.current]);
    expect(await tick(s)).toMatchObject({ items: 1 });
    const dead = await item(s, LEGIS_FILES.current);
    expect(dead).toMatchObject({ status: 'dead', attempts: 1 });
    expect(dead.last_error).toMatch(/^LegisDataError: legislators-current\.json: /);
    expect(dead.last_error).toMatch(error);
    if (/bioguide/.test(error.source)) expect(dead.last_error!.endsWith(`bioguide ${culprit.id.bioguide}`)).toBe(true);
    expect(await memberCount()).toBe(0); // the transaction rolled back
  });

  it('a post-write count that does not match the file dead-letters the membership file at once', async () => {
    const s = await setup();
    const served = servedV1();
    await track(served);
    await plan(s, upstream(served).fetch);
    // The three others succeed first.
    await admin.query(`UPDATE ops.work_items SET run_after = NOW() + interval '1 day' WHERE kind = $1 AND natural_key = $2`, [s.cfg.kind, LEGIS_FILES.membership]);
    await drain(s);
    // The assignments count after the write comes back one short (injected: a client whose count query lies).
    const lying = (c: Client) =>
      new Proxy(c, {
        get(target, prop, receiver) {
          if (prop !== 'query') return Reflect.get(target, prop, receiver);
          return async (...args: Parameters<Client['query']>) => {
            const result = await (target.query as (...a: unknown[]) => Promise<{ rows: { n?: number }[] }>)(...args);
            if (typeof args[0] === 'string' && args[0].includes('count(*)::int AS n FROM members.committee_memberships')) {
              return { ...result, rows: [{ n: result.rows[0].n! - 1 }] };
            }
            return result;
          };
        },
      });
    await admin.query('UPDATE ops.work_items SET run_after = NOW() WHERE kind = $1', [s.cfg.kind]);
    expect(await tick(s, lying)).toMatchObject({ items: 1 });
    expect(await item(s, LEGIS_FILES.membership)).toMatchObject({
      status: 'dead', attempts: 1,
      last_error: `LegisDataError: committee-membership-current.json: congress ${CONGRESS} has 50 assignments, the file 51`,
    });
    expect(await assignmentCount()).toBe(0); // rolled back
  });

  it('a bioguide in both the current and the historical file fails the run before any item is armed', async () => {
    const s = await setup();
    const served = servedV1();
    // Mechanical rewrite: the historical file also lists a sitting member (as when the two files are fetched across
    // a Pages rebuild that moves someone from one to the other).
    const people = JSON.parse(files[LEGIS_FILES.current]) as { id: { bioguide: string } }[];
    const both = people.find((p) => p.id.bioguide === z.get('J000310'))!;
    const historical = JSON.parse(files[LEGIS_FILES.historical]) as unknown[];
    served[LEGIS_FILES.historical] = { body: JSON.stringify([...historical, both], null, 2), etag: 'W/"v1-both"' };
    await track(served);
    const [planned] = await plan(s, upstream(served).fetch);
    expect(planned.failed).toBe(`legislators manifest: ${both.id.bioguide} is in both legislators-current.json and legislators-historical.json`);
    expect(await getRun(admin, planned.runId)).toMatchObject({ status: 'failed' });
    expect(await items(s)).toEqual([]);
    expect(await memberCount()).toBe(0);
  });
});
