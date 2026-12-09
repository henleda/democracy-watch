/**
 * congress-legislators (https://unitedstates.github.io/congress-legislators/): members, their terms and ID
 * crosswalk, committees and current committee assignments. Four JSON files, each its own index: the members phase's
 * enqueue fetches them (conditional GET on the ETag the item was last armed with), archives each body, arms one
 * `legis.file` item per file pinned to that body's sha256 (version = `p{PARSER_VERSION}:{ETag}`), and records the
 * run's manifests from the bodies the items are armed with. An item then writes its pinned body from R2, never
 * fetching it a second time.
 */
import {
  defer,
  failPermanent,
  succeedMany,
  type UpsertWorkItem,
  type WorkItem,
} from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { archiveBytes, readArchived, updateSourceFile } from '../archive';
import { inTransaction } from '../db';
import { checks, fetchSource } from '../fetch';
import type { Deps, KindHandler } from '../lanes';
import { JsonArrayStreamError, jsonArrayElements } from '../parse/json-array-stream';
import type { AssertCheck, PhaseDef, Registry } from '../registry';
import { putManifest, RunFailure, type Run } from '../runs';

export const LEGIS_BASE_URL = 'https://unitedstates.github.io/congress-legislators/';

export const LEGIS_FILES = {
  current: 'legislators-current.json',
  historical: 'legislators-historical.json',
  committees: 'committees-current.json',
  membership: 'committee-membership-current.json',
} as const;
export type LegisFile = (typeof LEGIS_FILES)[keyof typeof LEGIS_FILES];

/** The order a batch is processed in: the membership file last, after the files it depends on. */
const FILE_ORDER: LegisFile[] = [LEGIS_FILES.current, LEGIS_FILES.committees, LEGIS_FILES.historical, LEGIS_FILES.membership];

/**
 * Bump when the mapping changes. The version token carries it (`p{N}:{ETag}`), so the next members enqueue re-arms
 * all four items even on a 304, and skip rule 2 lets them through (ops.source_files.parser_version differs): each
 * rewrites its pinned body from R2 (Architecture › Skip rules, rule 3).
 */
export const PARSER_VERSION = 1;

/** Historical members are kept only if some term of theirs ends on or after this date. */
export const KEEP_TERMS_ENDING_FROM = '2023-01-03';

/** Each defer counts an attempt, and the membership file defers every minute until its dependencies succeed. */
export const LEGIS_MAX_ATTEMPTS = 20;
/** The membership file waits this long for the current-legislators and committees items. */
export const DEPENDENCY_DEFER_SECONDS = 60;
/**
 * An assignment naming a bioguide or committee code that isn't loaded although those items succeeded: upstream is
 * inconsistent until legislators-current.json catches up (the next planner run re-arms it). Architecture's default.
 */
export const UNKNOWN_REFERENCE_DEFER_SECONDS = 6 * 60 * 60;

export interface LegisConfig {
  /** 'legis.file'; tests use `it.<uuid>`. */
  kind: string;
  /** ops.source_files.source of the four files ('legis'); manifests use `{source}.members` and so on. */
  source: string;
  /** Rate-limit bucket ('unitedstates.github.io'); tests pass null. */
  bucket: string | null;
  /** The group and phase whose enqueue arms the items: 'congress', 'members'. */
  group: string;
  phase: string;
  /** The parser version the items are armed and written with; PARSER_VERSION unless a test bumps it. */
  parserVersion?: number;
}

const parserVersionOf = (cfg: LegisConfig): number => cfg.parserVersion ?? PARSER_VERSION;

export const LEGIS: LegisConfig = {
  kind: 'legis.file',
  source: 'legis',
  bucket: 'unitedstates.github.io',
  group: 'congress',
  phase: 'members',
};

/** What a legis.file item is armed with. `force` and `sha256` are also what IngestAdmin reparse merges in. */
export interface LegisPayload {
  /** The archived body this item writes. */
  sha256: string;
  /**
   * The membership file only: the congress its assignments belong to. Pinned when a body is first armed (the newest
   * of the run's congresses) and kept while the same body stays armed, so identical bytes re-armed after January 3
   * (a new ETag, a parser bump) are still the congress they were first written to.
   */
  congress?: number;
  force?: boolean;
}

/** The body can't be mapped: retrying won't help, so the item dead-letters at once. */
export class LegisParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LegisParseError';
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Parsing (pure: tests run it on the fixtures)

export interface TermRow {
  chamber: 'house' | 'senate';
  state: string;
  /** House only; 0 = at-large or delegate. */
  district: number | null;
  senateClass: number | null;
  party: string;
  start: string;
  end: string;
  how: string | null;
  partyAffiliations: unknown[] | null;
}

export interface MemberRow {
  bioguide: string;
  firstName: string;
  lastName: string;
  fullName: string;
  nickname: string | null;
  /** Every FEC candidate id; [] when the source has none. */
  fecIds: string[];
  lisMemberId: string | null;
  icpsrId: number | null;
  wikidataId: string | null;
  ballotpediaId: string | null;
  opensecretsId: string | null;
  govtrackId: number | null;
  thomasId: string | null;
  votesmartId: number | null;
  /** From the latest term. */
  party: string;
  stateCode: string;
  chamber: 'house' | 'senate';
  /** House only, as text. */
  district: string | null;
  currentTermStart: string;
  currentTermEnd: string;
  /** Present in legislators-current.json. */
  isActive: boolean;
  /** The latest term's url. */
  websiteUrl: string | null;
  terms: TermRow[];
}

export interface CommitteeRow {
  /** thomas_id; a subcommittee's is `{parent}{sub thomas_id}` ('SSAF13'). */
  code: string;
  name: string;
  chamber: 'house' | 'senate' | 'joint';
  url: string | null;
  parentCode: string | null;
}

export interface MembershipRow {
  code: string;
  bioguide: string;
  side: 'majority' | 'minority';
  rank: number | null;
  title: string | null;
}

interface RawTerm {
  type?: unknown; start?: unknown; end?: unknown; state?: unknown; district?: unknown; class?: unknown;
  party?: unknown; how?: unknown; url?: unknown; party_affiliations?: unknown;
}
interface RawPerson {
  id?: Record<string, unknown>;
  name?: Record<string, unknown>;
  terms?: RawTerm[];
}

const listed = (xs: string[]) => xs.slice(0, 10).join(', ') + (xs.length > 10 ? ` (and ${xs.length - 10} more)` : '');
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function need(v: unknown, what: string, who: string): string {
  const s = str(v);
  if (s === null) throw new LegisParseError(`${who}: ${what} is missing`);
  return s;
}

function term(raw: RawTerm, who: string): TermRow {
  const chamber = raw.type === 'rep' ? 'house' : raw.type === 'sen' ? 'senate' : null;
  if (!chamber) throw new LegisParseError(`${who}: term type ${JSON.stringify(raw.type)} is neither rep nor sen`);
  const start = need(raw.start, 'term start', who);
  const end = need(raw.end, 'term end', who);
  if (!DATE.test(start) || !DATE.test(end)) throw new LegisParseError(`${who}: term dates ${start}..${end} are not YYYY-MM-DD`);
  return {
    chamber,
    state: need(raw.state, 'term state', who),
    district: chamber === 'house' ? int(raw.district) : null,
    senateClass: chamber === 'senate' ? int(raw.class) : null,
    party: need(raw.party, `party of the term starting ${start}`, who),
    start,
    end,
    how: str(raw.how),
    partyAffiliations: Array.isArray(raw.party_affiliations) ? raw.party_affiliations : null,
  };
}

/** One person of legislators-current.json or legislators-historical.json. */
export function mapPerson(person: RawPerson, isActive: boolean): MemberRow {
  const id = person.id ?? {};
  const bioguide = need(id.bioguide, 'id.bioguide', 'a person');
  const name = person.name ?? {};
  const terms = (person.terms ?? []).map((t) => term(t, bioguide));
  if (terms.length === 0) throw new LegisParseError(`${bioguide}: no terms`);
  // The latest term by start date (the source lists them in order; this doesn't rely on it).
  const latestIndex = terms.reduce((best, t, i) => (t.start > terms[best].start ? i : best), 0);
  const latest = terms[latestIndex];
  const first = need(name.first, 'name.first', bioguide);
  const last = need(name.last, 'name.last', bioguide);
  const fullName = str(name.official_full)
    ?? [first, str(name.middle), last].filter(Boolean).join(' ') + (str(name.suffix) ? `, ${str(name.suffix)}` : '');
  const fec = Array.isArray(id.fec) ? id.fec.filter((f): f is string => typeof f === 'string' && f !== '') : [];
  return {
    bioguide,
    firstName: first,
    lastName: last,
    fullName,
    nickname: str(name.nickname),
    fecIds: fec,
    lisMemberId: str(id.lis),
    icpsrId: int(id.icpsr),
    wikidataId: str(id.wikidata),
    ballotpediaId: str(id.ballotpedia),
    opensecretsId: str(id.opensecrets),
    govtrackId: int(id.govtrack),
    thomasId: str(id.thomas),
    votesmartId: int(id.votesmart),
    party: latest.party,
    stateCode: latest.state,
    chamber: latest.chamber,
    district: latest.district === null ? null : String(latest.district),
    currentTermStart: latest.start,
    currentTermEnd: latest.end,
    isActive,
    websiteUrl: str((person.terms ?? [])[latestIndex]?.url),
    terms,
  };
}

/** Kept from the historical file: someone with any term ending on or after 2023-01-03. */
function keptHistorical(person: RawPerson): boolean {
  return (person.terms ?? []).some((t) => typeof t.end === 'string' && t.end >= KEEP_TERMS_ENDING_FROM);
}

/**
 * The people of a legislators file, element by element through the streaming splitter (the historical file is
 * 13.5 MB). The current file keeps everyone (active); the historical file only people with a term ending on or
 * after 2023-01-03 (inactive).
 */
export function parseLegislators(bytes: Uint8Array, file: typeof LEGIS_FILES.current | typeof LEGIS_FILES.historical): MemberRow[] {
  const active = file === LEGIS_FILES.current;
  const rows: MemberRow[] = [];
  const seen = new Set<string>();
  for (const text of elements(bytes, file)) {
    let person: RawPerson;
    try {
      person = JSON.parse(text) as RawPerson;
    } catch {
      throw new LegisParseError(`${file}: an element is not JSON`);
    }
    if (!active && !keptHistorical(person)) continue;
    const row = mapPerson(person, active);
    if (seen.has(row.bioguide)) throw new LegisParseError(`${file}: ${row.bioguide} appears twice`);
    seen.add(row.bioguide);
    rows.push(row);
  }
  return rows;
}

function* elements(bytes: Uint8Array, file: string): Generator<string> {
  try {
    yield* jsonArrayElements(bytes);
  } catch (e) {
    // Not one complete array, or not UTF-8 (the fatal decoder's TypeError).
    if (e instanceof JsonArrayStreamError) throw new LegisParseError(`${file}: ${e.message}`);
    if (e instanceof TypeError) throw new LegisParseError(`${file}: not UTF-8`);
    throw e;
  }
}

function parseWhole(bytes: Uint8Array, file: string): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch (e) {
    throw new LegisParseError(`${file}: not JSON (${e instanceof Error ? e.name : 'error'})`);
  }
}

const COMMITTEE_TYPES = new Set(['house', 'senate', 'joint']);

/** committees-current.json: committees, then their subcommittees coded `{parent}{sub thomas_id}`. */
export function parseCommittees(bytes: Uint8Array): CommitteeRow[] {
  const raw = parseWhole(bytes, LEGIS_FILES.committees);
  if (!Array.isArray(raw)) throw new LegisParseError(`${LEGIS_FILES.committees}: not an array`);
  const rows: CommitteeRow[] = [];
  const subs: CommitteeRow[] = [];
  for (const c of raw as Record<string, unknown>[]) {
    const code = need(c.thomas_id, 'thomas_id', 'a committee');
    if (typeof c.type !== 'string' || !COMMITTEE_TYPES.has(c.type)) {
      throw new LegisParseError(`committee ${code}: type ${JSON.stringify(c.type)} is not house, senate or joint`);
    }
    const chamber = c.type as CommitteeRow['chamber'];
    rows.push({ code, name: need(c.name, 'name', code), chamber, url: str(c.url), parentCode: null });
    for (const s of Array.isArray(c.subcommittees) ? (c.subcommittees as Record<string, unknown>[]) : []) {
      const subCode = `${code}${need(s.thomas_id, 'subcommittee thomas_id', code)}`;
      subs.push({ code: subCode, name: need(s.name, 'name', subCode), chamber, url: str(s.url), parentCode: code });
    }
  }
  const all = [...rows, ...subs];
  const codes = new Set<string>();
  for (const r of all) {
    if (codes.has(r.code)) throw new LegisParseError(`${LEGIS_FILES.committees}: committee code ${r.code} appears twice`);
    codes.add(r.code);
  }
  return all;
}

/** committee-membership-current.json: `{code: [{bioguide, party: majority|minority, rank, title?}]}`. */
export function parseMemberships(bytes: Uint8Array): MembershipRow[] {
  const raw = parseWhole(bytes, LEGIS_FILES.membership);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new LegisParseError(`${LEGIS_FILES.membership}: not an object`);
  const rows: MembershipRow[] = [];
  const seen = new Set<string>();
  for (const [code, entries] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(entries)) throw new LegisParseError(`${LEGIS_FILES.membership}: ${code} is not a list`);
    for (const e of entries as Record<string, unknown>[]) {
      const bioguide = need(e.bioguide, 'bioguide', `an assignment to ${code}`);
      if (e.party !== 'majority' && e.party !== 'minority') {
        throw new LegisParseError(`${code}/${bioguide}: party ${JSON.stringify(e.party)} is neither majority nor minority`);
      }
      const key = `${code}/${bioguide}`;
      if (seen.has(key)) throw new LegisParseError(`${LEGIS_FILES.membership}: ${key} appears twice`);
      seen.add(key);
      rows.push({ code, bioguide, side: e.party, rank: int(e.rank), title: str(e.title) });
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------------------------------------------
// Manifests and assertions

/** ops.source_manifests sources (and check names) of a config, and their scopes. */
export function legisManifests(cfg: Pick<LegisConfig, 'source'>) {
  return {
    members: { source: `${cfg.source}.members`, scope: 'kept' },
    committees: { source: `${cfg.source}.committees`, scope: 'current' },
    subcommittees: { source: `${cfg.source}.subcommittees`, scope: 'current' },
    assignments: { source: `${cfg.source}.assignments`, scope: 'current' },
  };
}

/** Manifest keys: bioguides; committee codes; `{parent}/{code}` for subcommittees; `{congress}/{code}/{bioguide}`. */
export const manifestKeys = {
  members: (rows: MemberRow[]) => rows.map((r) => r.bioguide),
  committees: (rows: CommitteeRow[]) => rows.filter((r) => r.parentCode === null).map((r) => r.code),
  subcommittees: (rows: CommitteeRow[]) => rows.filter((r) => r.parentCode !== null).map((r) => `${r.parentCode}/${r.code}`),
  assignments: (rows: MembershipRow[], congress: number) => rows.map((r) => `${congress}/${r.code}/${r.bioguide}`),
};

/** The key-set checks: everyone kept (with terms), every committee and subcommittee (under its parent), every assignment. */
export function legisChecks(cfg: Pick<LegisConfig, 'source'>): AssertCheck[] {
  const m = legisManifests(cfg);
  return [
    {
      name: m.members.source,
      source: m.members.source,
      keyQuery: `SELECT 1 FROM members.members m WHERE m.bioguide_id = k
                   AND EXISTS (SELECT 1 FROM members.member_terms t WHERE t.member_id = m.id)`,
    },
    {
      name: m.committees.source,
      source: m.committees.source,
      keyQuery: 'SELECT 1 FROM members.committees c WHERE c.code = k AND c.parent_committee_id IS NULL',
    },
    {
      name: m.subcommittees.source,
      source: m.subcommittees.source,
      keyQuery: `SELECT 1 FROM members.committees c JOIN members.committees p ON p.id = c.parent_committee_id
                  WHERE p.code = split_part(k, '/', 1) AND c.code = split_part(k, '/', 2)`,
    },
    {
      name: m.assignments.source,
      source: m.assignments.source,
      keyQuery: `SELECT 1 FROM members.committee_memberships cm
                   JOIN members.committees c ON c.id = cm.committee_id
                   JOIN members.members m ON m.id = cm.member_id
                  WHERE cm.congress = split_part(k, '/', 1)::int AND c.code = split_part(k, '/', 2)
                    AND m.bioguide_id = split_part(k, '/', 3)`,
    },
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// The enqueue step (planner / finalizer, outside any transaction)

/** The congress a run's assignments belong to: the newest of its pinned congresses. */
function runCongress(run: Run): number {
  const congresses = run.config.congresses;
  if (!Array.isArray(congresses) || congresses.length === 0 || !congresses.every((c) => Number.isInteger(c))) {
    throw new RunFailure(`run ${run.run_id} has no pinned congresses; the legislators enqueue needs them`);
  }
  return Math.max(...(congresses as number[]));
}

/** A stored ETag, strong or weak, as opposed to a `reparse-…` or `sha256:…` version. */
const ETAG = /^(W\/)?"/;

/** An item's version: the parser version and the upstream's (the ETag, or `sha256:{sha}` if the host sends none). */
export const legisVersion = (parserVersion: number, upstream: string): string => `p${parserVersion}:${upstream}`;

/** The upstream part of an item's version (`reparse-…` and other foreign versions are returned whole). */
export function upstreamVersion(version: string): string {
  const m = /^p\d+:(.*)$/s.exec(version);
  return m ? m[1] : version;
}

interface Fetched {
  /** `p{parser version}:{ETag}` (or `…:sha256:{sha}`). */
  version: string;
  sha256: string;
  bytes: Uint8Array;
  /** The congress the item is armed with now, if it is armed with this same body (the membership file). */
  armedCongress: number | null;
}

/**
 * One file as the source has it now: a conditional GET with the ETag its item was last armed with (whatever parser
 * version that was: a 304 still means the archived body is current). On a 304 the armed body is read back from R2.
 * A 200 is archived (raw/sha256/…, ops.raw_objects); ops.source_files is left to the item, which updates it in its
 * data transaction. The version always carries this parser version, so a bump re-arms the item.
 */
async function fetchFile(deps: Deps, c: Client, cfg: LegisConfig, file: LegisFile, runId: string): Promise<Fetched> {
  const { rows: [armed] } = await c.query<{ version: string | null; sha256: string | null; congress: unknown }>(
    `SELECT version, payload->>'sha256' AS sha256, payload->'congress' AS congress
       FROM ops.work_items WHERE kind = $1 AND natural_key = $2`,
    [cfg.kind, file]
  );
  const stored = armed?.version ? upstreamVersion(armed.version) : null;
  const etag = armed?.sha256 && stored && ETAG.test(stored) ? stored : null;
  const congressIf = (sha256: string) =>
    armed?.sha256 === sha256 && Number.isInteger(armed.congress) ? (armed.congress as number) : null;
  const version = (upstream: string) => legisVersion(parserVersionOf(cfg), upstream);
  const url = `${LEGIS_BASE_URL}${file}`;
  const res = await fetchSource(deps, c, {
    url, bucket: cfg.bucket, kind: cfg.kind, naturalKey: file, runId, check: checks.json,
    conditional: etag ? { etag } : undefined,
  });
  if (res.status === 'not-modified') {
    const sha256 = armed!.sha256!;
    return { version: version(etag!), sha256, bytes: await readArchived(deps, c, sha256), armedCongress: congressIf(sha256) };
  }
  if (res.status !== 'ok') throw new Error(`legislators: ${file} answered HTTP ${res.httpStatus}`);
  const bytes = res.bytes!;
  const newEtag = res.headers.get('etag');
  const { sha256 } = await archiveBytes(deps, c, {
    bytes, url, contentType: res.headers.get('content-type'), etag: newEtag, lastModified: res.headers.get('last-modified'),
    source: cfg.source, naturalKey: file, parserVersion: parserVersionOf(cfg),
  });
  return { version: version(newEtag ?? `sha256:${sha256}`), sha256, bytes, armedCongress: congressIf(sha256) };
}

/**
 * The manifest keys of four bodies, or RunFailure if they can't be mapped. Each body is parsed once per enqueue (the
 * historical file is 13.5 MB).
 */
function manifestParser() {
  const memo = new Map<string, unknown>();
  const once = <T>(file: LegisFile, sha256: string, parse: () => T): T => {
    const key = `${file}:${sha256}`;
    if (!memo.has(key)) memo.set(key, parse());
    return memo.get(key) as T;
  };
  type Body = { sha256: string; bytes: Uint8Array };
  const manifestOf = (bodies: Record<LegisFile, Body>, congress: number) => {
    const people = (file: typeof LEGIS_FILES.current | typeof LEGIS_FILES.historical) =>
      once(file, bodies[file].sha256, () => manifestKeys.members(parseLegislators(bodies[file].bytes, file)));
    const current = people(LEGIS_FILES.current);
    const historical = people(LEGIS_FILES.historical);
    // The historical write runs after the current one and would mark a sitting member inactive.
    const sitting = new Set(current);
    const inBoth = historical.filter((b) => sitting.has(b)).sort();
    if (inBoth.length > 0) {
      const are = inBoth.length === 1 ? 'is' : 'are';
      throw new LegisParseError(`${listed(inBoth)} ${are} in both ${LEGIS_FILES.current} and ${LEGIS_FILES.historical}`);
    }
    const committees = bodies[LEGIS_FILES.committees];
    const committeeRows = once(LEGIS_FILES.committees, committees.sha256, () => parseCommittees(committees.bytes));
    const membership = bodies[LEGIS_FILES.membership];
    const assignmentRows = once(LEGIS_FILES.membership, membership.sha256, () => parseMemberships(membership.bytes));
    return {
      members: [...current, ...historical],
      committees: manifestKeys.committees(committeeRows),
      subcommittees: manifestKeys.subcommittees(committeeRows),
      assignments: manifestKeys.assignments(assignmentRows, congress),
      committeesSha: committees.sha256,
      membershipSha: membership.sha256,
    };
  };
  return (bodies: Record<LegisFile, Body>, congress: number): ReturnType<typeof manifestOf> => {
    try {
      return manifestOf(bodies, congress);
    } catch (e) {
      // The same bytes would fail the same way on every retry.
      if (e instanceof LegisParseError) throw new RunFailure(`legislators manifest: ${e.message}`);
      throw e;
    }
  };
}

/**
 * The members phase's enqueue: fetch the four files, check them together (every body maps; no bioguide in both
 * legislators files), arm one item per file (version = `p{N}:{ETag}`, payload = the body's sha256, and the congress
 * for the membership file), then record the run's manifests from the bodies the items are armed with. An item that
 * stays armed on an older body (same version, or claimed right now) gives its manifest from that body, so the
 * manifest always describes what the run writes. Bodies that fail the check fail the run before anything is armed.
 */
export function legisEnqueue(cfg: LegisConfig): NonNullable<PhaseDef['enqueue']> {
  return async (c, run, ctx) => {
    const congress = runCongress(run);
    const fetched = new Map<LegisFile, Fetched>();
    for (const file of FILE_ORDER) fetched.set(file, await fetchFile(ctx.deps, c, cfg, file, run.run_id));
    const manifestOf = manifestParser();
    const membershipCongress = fetched.get(LEGIS_FILES.membership)!.armedCongress ?? congress;
    manifestOf(Object.fromEntries(fetched) as Record<LegisFile, Fetched>, membershipCongress); // the check only
    const items: UpsertWorkItem[] = FILE_ORDER.map((file) => {
      const got = fetched.get(file)!;
      const payload: LegisPayload =
        file === LEGIS_FILES.membership ? { sha256: got.sha256, congress: membershipCongress } : { sha256: got.sha256 };
      return { naturalKey: file, version: got.version, payload: { ...payload } }; // a plain record for upsertWork
    });
    await ctx.upsertWork(cfg.kind, items, { maxAttempts: LEGIS_MAX_ATTEMPTS });

    const { rows } = await c.query<{ natural_key: LegisFile; payload: LegisPayload }>(
      'SELECT natural_key, payload FROM ops.work_items WHERE kind = $1 AND natural_key = ANY($2::text[])',
      [cfg.kind, FILE_ORDER]
    );
    const armed = new Map(rows.map((r) => [r.natural_key, r.payload]));
    const body = async (file: LegisFile): Promise<{ sha256: string; bytes: Uint8Array }> => {
      const sha256 = armed.get(file)?.sha256;
      if (typeof sha256 !== 'string') throw new Error(`legislators: ${file} is not armed with a body`);
      const got = fetched.get(file)!;
      return got.sha256 === sha256 ? got : { sha256, bytes: await readArchived(ctx.deps, c, sha256) };
    };

    const bodies = {} as Record<LegisFile, { sha256: string; bytes: Uint8Array }>;
    for (const file of FILE_ORDER) bodies[file] = await body(file);
    const parsed = manifestOf(bodies, armed.get(LEGIS_FILES.membership)?.congress ?? membershipCongress);
    fetched.clear();

    const m = legisManifests(cfg);
    const put = (which: keyof typeof m, keys: string[], rawSha256: string | null) =>
      putManifest(c, ctx.deps, { runId: run.run_id, source: m[which].source, scope: m[which].scope, keys, rawSha256 });
    await put('members', parsed.members, null); // two bodies: current and historical
    await put('committees', parsed.committees, parsed.committeesSha);
    await put('subcommittees', parsed.subcommittees, parsed.committeesSha);
    await put('assignments', parsed.assignments, parsed.membershipSha);
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The item (lanes 1–4)

const membersSql = `
  INSERT INTO members.members (
    bioguide_id, first_name, last_name, full_name, nickname, fec_ids, lis_member_id, icpsr_id, wikidata_id,
    ballotpedia_id, opensecrets_id, govtrack_id, thomas_id, votesmart_id, party, state_code, chamber, district,
    current_term_start, current_term_end, is_active, website_url, src_sha256)
  SELECT t.bioguide, t.first_name, t.last_name, t.full_name, t.nickname,
         ARRAY(SELECT jsonb_array_elements_text(t.fec_ids)), t.lis, t.icpsr, t.wikidata, t.ballotpedia,
         t.opensecrets, t.govtrack, t.thomas, t.votesmart, t.party, t.state_code, t.chamber, t.district,
         t.term_start, t.term_end, t.is_active, t.website_url, $23
    FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::jsonb[], $7::text[], $8::int[],
                $9::text[], $10::text[], $11::text[], $12::int[], $13::text[], $14::int[], $15::text[], $16::text[],
                $17::text[], $18::text[], $19::date[], $20::date[], $21::boolean[], $22::text[])
      AS t(bioguide, first_name, last_name, full_name, nickname, fec_ids, lis, icpsr, wikidata, ballotpedia,
           opensecrets, govtrack, thomas, votesmart, party, state_code, chamber, district, term_start, term_end,
           is_active, website_url)
  ON CONFLICT (bioguide_id) DO UPDATE SET
    first_name = EXCLUDED.first_name, last_name = EXCLUDED.last_name, full_name = EXCLUDED.full_name,
    nickname = EXCLUDED.nickname, fec_ids = EXCLUDED.fec_ids, lis_member_id = EXCLUDED.lis_member_id,
    icpsr_id = EXCLUDED.icpsr_id, wikidata_id = EXCLUDED.wikidata_id, ballotpedia_id = EXCLUDED.ballotpedia_id,
    opensecrets_id = EXCLUDED.opensecrets_id, govtrack_id = EXCLUDED.govtrack_id, thomas_id = EXCLUDED.thomas_id,
    votesmart_id = EXCLUDED.votesmart_id, party = EXCLUDED.party, state_code = EXCLUDED.state_code,
    chamber = EXCLUDED.chamber, district = EXCLUDED.district, current_term_start = EXCLUDED.current_term_start,
    current_term_end = EXCLUDED.current_term_end, is_active = EXCLUDED.is_active, website_url = EXCLUDED.website_url,
    src_sha256 = EXCLUDED.src_sha256, updated_at = NOW()
  -- src_sha256 isn't compared: a row whose data didn't change keeps the (older) file it was last written from.
  WHERE (members.members.first_name, members.members.last_name, members.members.full_name, members.members.nickname,
         members.members.fec_ids, members.members.lis_member_id, members.members.icpsr_id, members.members.wikidata_id,
         members.members.ballotpedia_id, members.members.opensecrets_id, members.members.govtrack_id,
         members.members.thomas_id, members.members.votesmart_id, members.members.party, members.members.state_code,
         members.members.chamber, members.members.district, members.members.current_term_start,
         members.members.current_term_end, members.members.is_active, members.members.website_url)
        IS DISTINCT FROM
        (EXCLUDED.first_name, EXCLUDED.last_name, EXCLUDED.full_name, EXCLUDED.nickname, EXCLUDED.fec_ids,
         EXCLUDED.lis_member_id, EXCLUDED.icpsr_id, EXCLUDED.wikidata_id, EXCLUDED.ballotpedia_id,
         EXCLUDED.opensecrets_id, EXCLUDED.govtrack_id, EXCLUDED.thomas_id, EXCLUDED.votesmart_id, EXCLUDED.party,
         EXCLUDED.state_code, EXCLUDED.chamber, EXCLUDED.district, EXCLUDED.current_term_start,
         EXCLUDED.current_term_end, EXCLUDED.is_active, EXCLUDED.website_url)`;

const deleteTermsSql = `
  DELETE FROM members.member_terms t USING members.members m
   WHERE t.member_id = m.id AND m.bioguide_id = ANY($1::text[])`;

const insertTermsSql = `
  INSERT INTO members.member_terms (member_id, chamber, state_code, district, senate_class, party, start_date, end_date,
                                    how, party_affiliations, src_sha256)
  SELECT m.id, t.chamber, t.state_code, t.district, t.senate_class, t.party, t.start_date, t.end_date, t.how, t.pa, $11
    FROM UNNEST($1::text[], $2::text[], $3::text[], $4::int[], $5::int[], $6::text[], $7::date[], $8::date[],
                $9::text[], $10::jsonb[])
      AS t(bioguide, chamber, state_code, district, senate_class, party, start_date, end_date, how, pa)
    JOIN members.members m ON m.bioguide_id = t.bioguide`;

/** Members upserted on bioguide_id; each member's terms replaced (DELETE by member, then one INSERT). */
async function writeMembers(c: Client, deps: Deps, rows: MemberRow[], sha256: string): Promise<{ terms: number }> {
  const col = <T>(f: (r: MemberRow) => T) => rows.map(f);
  await c.query(membersSql, [
    col((r) => r.bioguide), col((r) => r.firstName), col((r) => r.lastName), col((r) => r.fullName),
    col((r) => r.nickname), col((r) => JSON.stringify(r.fecIds)), col((r) => r.lisMemberId), col((r) => r.icpsrId),
    col((r) => r.wikidataId), col((r) => r.ballotpediaId), col((r) => r.opensecretsId), col((r) => r.govtrackId),
    col((r) => r.thomasId), col((r) => r.votesmartId), col((r) => r.party), col((r) => r.stateCode),
    col((r) => r.chamber), col((r) => r.district), col((r) => r.currentTermStart), col((r) => r.currentTermEnd),
    col((r) => r.isActive), col((r) => r.websiteUrl), sha256,
  ]);
  deps.faultPoint();
  await c.query(deleteTermsSql, [col((r) => r.bioguide)]);
  const terms = rows.flatMap((r) => r.terms.map((t) => ({ bioguide: r.bioguide, ...t })));
  const tcol = <T>(f: (t: (typeof terms)[number]) => T) => terms.map(f);
  const { rowCount } = await c.query(insertTermsSql, [
    tcol((t) => t.bioguide), tcol((t) => t.chamber), tcol((t) => t.state), tcol((t) => t.district),
    tcol((t) => t.senateClass), tcol((t) => t.party), tcol((t) => t.start), tcol((t) => t.end), tcol((t) => t.how),
    tcol((t) => (t.partyAffiliations === null ? null : JSON.stringify(t.partyAffiliations))), sha256,
  ]);
  if ((rowCount ?? 0) !== terms.length) throw new Error(`legislators: wrote ${rowCount} of ${terms.length} terms`);
  return { terms: terms.length };
}

/** Committees upserted on code; subcommittees after their parents, linked by parent code. Never deleted. */
async function writeCommittees(c: Client, deps: Deps, rows: CommitteeRow[]): Promise<void> {
  const upsert = (parents: boolean) => `
    INSERT INTO members.committees (code, name, chamber, url, parent_committee_id)
    SELECT t.code, t.name, t.chamber, t.url, ${parents ? 'NULL::uuid' : 'p.id'}
      FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[]) AS t(code, name, chamber, url, parent)
      ${parents ? '' : 'JOIN members.committees p ON p.code = t.parent'}
    ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, chamber = EXCLUDED.chamber, url = EXCLUDED.url,
      parent_committee_id = EXCLUDED.parent_committee_id, updated_at = NOW()
    WHERE (members.committees.name, members.committees.chamber, members.committees.url, members.committees.parent_committee_id)
          IS DISTINCT FROM (EXCLUDED.name, EXCLUDED.chamber, EXCLUDED.url, EXCLUDED.parent_committee_id)`;
  const params = (rs: CommitteeRow[]) => [
    rs.map((r) => r.code), rs.map((r) => r.name), rs.map((r) => r.chamber), rs.map((r) => r.url), rs.map((r) => r.parentCode),
  ];
  // Every subcommittee comes from its parent's entry in the same file, so the join drops none.
  await c.query(upsert(true), params(rows.filter((r) => r.parentCode === null)));
  deps.faultPoint();
  await c.query(upsert(false), params(rows.filter((r) => r.parentCode !== null)));
}

/**
 * The congress's assignments replaced by the file's: upserted on (member, committee, congress), then the congress's
 * rows the file no longer lists deleted. The row count is checked against the file before COMMIT.
 */
async function writeMemberships(c: Client, deps: Deps, rows: MembershipRow[], congress: number): Promise<void> {
  const codes = rows.map((r) => r.code);
  const bioguides = rows.map((r) => r.bioguide);
  await c.query(
    `INSERT INTO members.committee_memberships (member_id, committee_id, congress, side, rank, title)
     SELECT m.id, c.id, $1, t.side, t.rank, t.title
       FROM UNNEST($2::text[], $3::text[], $4::text[], $5::int[], $6::text[]) AS t(code, bioguide, side, rank, title)
       JOIN members.members m ON m.bioguide_id = t.bioguide
       JOIN members.committees c ON c.code = t.code
     ON CONFLICT (member_id, committee_id, congress) DO UPDATE
       SET side = EXCLUDED.side, rank = EXCLUDED.rank, title = EXCLUDED.title, updated_at = NOW()
       WHERE (members.committee_memberships.side, members.committee_memberships.rank, members.committee_memberships.title)
             IS DISTINCT FROM (EXCLUDED.side, EXCLUDED.rank, EXCLUDED.title)`,
    [congress, codes, bioguides, rows.map((r) => r.side), rows.map((r) => r.rank), rows.map((r) => r.title)]
  );
  deps.faultPoint();
  await c.query(
    `DELETE FROM members.committee_memberships cm
      WHERE cm.congress = $1
        AND NOT EXISTS (SELECT 1 FROM UNNEST($2::text[], $3::text[]) AS t(code, bioguide)
                          JOIN members.members m ON m.bioguide_id = t.bioguide
                          JOIN members.committees c ON c.code = t.code
                         WHERE m.id = cm.member_id AND c.id = cm.committee_id)`,
    [congress, codes, bioguides]
  );
  const { rows: [{ n }] } = await c.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM members.committee_memberships WHERE congress = $1',
    [congress]
  );
  if (n !== rows.length) throw new Error(`legislators: congress ${congress} has ${n} assignments, the file ${rows.length}`);
}

/**
 * The files the membership file waits for, among those that haven't succeeded at their current version. The
 * historical file too: at the rollover, members who just left move there while the membership file still lists them.
 */
async function unmetDependencies(c: Client, kind: string): Promise<string[]> {
  const { rows } = await c.query<{ f: string }>(
    `SELECT f FROM UNNEST($2::text[]) f
      WHERE NOT EXISTS (SELECT 1 FROM ops.work_items w WHERE w.kind = $1 AND w.natural_key = f AND w.status = 'succeeded')
      ORDER BY f`,
    [kind, [LEGIS_FILES.current, LEGIS_FILES.committees, LEGIS_FILES.historical]]
  );
  return rows.map((r) => r.f);
}

/** Bioguides and committee codes the assignments name that aren't loaded (queried before BEGIN). */
async function unknownReferences(c: Client, rows: MembershipRow[]): Promise<{ bioguides: string[]; codes: string[] }> {
  const { rows: [r] } = await c.query<{ bioguides: string[]; codes: string[] }>(
    `SELECT ARRAY(SELECT DISTINCT b FROM UNNEST($1::text[]) b
                   WHERE NOT EXISTS (SELECT 1 FROM members.members m WHERE m.bioguide_id = b) ORDER BY b) AS bioguides,
            ARRAY(SELECT DISTINCT k FROM UNNEST($2::text[]) k
                   WHERE NOT EXISTS (SELECT 1 FROM members.committees c WHERE c.code = k) ORDER BY k) AS codes`,
    [rows.map((m) => m.bioguide), rows.map((m) => m.code)]
  );
  return r;
}

async function isUnchanged(c: Client, cfg: LegisConfig, file: string, sha256: string): Promise<boolean> {
  const { rows: [row] } = await c.query<{ current_sha256: string | null; parser_version: number }>(
    'SELECT current_sha256, parser_version FROM ops.source_files WHERE source = $1 AND natural_key = $2',
    [cfg.source, file]
  );
  return !!row && row.current_sha256 === sha256 && row.parser_version === parserVersionOf(cfg);
}

/**
 * The membership file's bytes are applied to one congress, so its skip key includes that congress. The enqueue keeps
 * a body on the congress it was first armed for, so this normally holds already; it matters when a body comes back
 * after a different one was armed but never written (dead), and is then armed for a newer congress that has no
 * rows yet: skipping would leave the run's `{congress}/…` manifest unmet. A congress counts as written once it holds
 * any assignment (an item's congress never goes back, so those rows came from these bytes). A file listing no
 * assignments is never skipped; writing it again changes nothing.
 */
async function congressWritten(c: Client, congress: unknown): Promise<boolean> {
  if (typeof congress !== 'number' || !Number.isInteger(congress)) return false; // dead-lettered below
  const { rows: [row] } = await c.query<{ written: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM members.committee_memberships WHERE congress = $1) AS written',
    [congress]
  );
  return row.written;
}

async function processFile(cfg: LegisConfig, item: WorkItem, c: Client, deps: Deps): Promise<void> {
  const file = item.natural_key as LegisFile;
  const payload = item.payload as Partial<LegisPayload>;
  const permanent = (message: string) => failPermanent(c, item.id, deps.workerId, new LegisParseError(message), { log: deps.log });
  if (!FILE_ORDER.includes(file)) return void (await permanent(`unknown legislators file ${file}`));
  if (typeof payload.sha256 !== 'string') return void (await permanent(`${file}: the item is not armed with a body`));
  const sha256 = payload.sha256;

  if (file === LEGIS_FILES.membership) {
    const waiting = await unmetDependencies(c, cfg.kind);
    if (waiting.length > 0) {
      await defer(c, item.id, deps.workerId, `waiting for ${waiting.join(', ')} to succeed`, DEPENDENCY_DEFER_SECONDS, { log: deps.log });
      return;
    }
  }

  // Skip rule 2: these bytes are already applied with this parser (the membership file: to this congress), unless
  // the item was forced (reparse, rebuild).
  if (
    !payload.force &&
    (await isUnchanged(c, cfg, file, sha256)) &&
    (file !== LEGIS_FILES.membership || (await congressWritten(c, payload.congress)))
  ) {
    await inTransaction(c, async () => {
      if ((await succeedMany(c, [item.id], deps.workerId, { skipped: 'unchanged' })) !== 1) {
        throw new Error(`lost the lease on ${item.kind} ${file}`);
      }
    });
    return;
  }

  const bytes = await readArchived(deps, c, sha256);
  let write: () => Promise<Record<string, unknown>>;
  try {
    if (file === LEGIS_FILES.current || file === LEGIS_FILES.historical) {
      const rows = parseLegislators(bytes, file);
      write = async () => ({ members: rows.length, ...(await writeMembers(c, deps, rows, sha256)) });
    } else if (file === LEGIS_FILES.committees) {
      const rows = parseCommittees(bytes);
      write = async () => (await writeCommittees(c, deps, rows), { committees: rows.length });
    } else {
      const congress = payload.congress;
      if (typeof congress !== 'number' || !Number.isInteger(congress)) {
        return void (await permanent(`${file}: the item has no congress`));
      }
      const rows = parseMemberships(bytes);
      const unknown = await unknownReferences(c, rows);
      if (unknown.bioguides.length > 0 || unknown.codes.length > 0) {
        const parts = [
          unknown.bioguides.length ? `unknown bioguides ${listed(unknown.bioguides)}` : '',
          unknown.codes.length ? `unknown committee codes ${listed(unknown.codes)}` : '',
        ].filter(Boolean);
        await defer(c, item.id, deps.workerId, `${file}: ${parts.join('; ')}`, UNKNOWN_REFERENCE_DEFER_SECONDS, { log: deps.log });
        return;
      }
      write = async () => (await writeMemberships(c, deps, rows, congress), { congress, assignments: rows.length });
    }
  } catch (e) {
    if (e instanceof LegisParseError) return void (await permanent(e.message));
    throw e;
  }

  await inTransaction(c, async () => {
    const result = await write();
    await updateSourceFile(c, {
      source: cfg.source, naturalKey: file, sha256, parserVersion: parserVersionOf(cfg),
      upstreamVersion: item.version === null ? null : upstreamVersion(item.version), // the ETag, without `p{N}:`
    });
    if ((await succeedMany(c, [item.id], deps.workerId, result)) !== 1) throw new Error(`lost the lease on ${item.kind} ${file}`);
  });
}

/** legis.file: one transaction per file; a batch is processed with the membership file last. */
export function legisHandler(cfg: LegisConfig): KindHandler {
  return {
    kind: cfg.kind,
    group: cfg.group,
    phase: cfg.phase,
    bucket: cfg.bucket,
    batch: 4,
    leaseSeconds: 720,
    async process(items, c, deps) {
      const ordered = [...items].sort(
        (a, b) => FILE_ORDER.indexOf(a.natural_key as LegisFile) - FILE_ORDER.indexOf(b.natural_key as LegisFile)
      );
      for (const item of ordered) await processFile(cfg, item, c, deps);
    },
  };
}

/** The kind and its four checks. The group's phase takes `legisEnqueue(cfg)` as its enqueue. */
export function registerLegislators(registry: Registry, cfg: LegisConfig): void {
  registry.registerKind(legisHandler(cfg));
  for (const check of legisChecks(cfg)) registry.registerCheck(check);
}
