/**
 * congress-legislators parsing and mapping (pure: no I/O). The four files' bytes in, rows out: people with their terms
 * and ID crosswalk, committees and subcommittees, and committee assignments. `legislators.ts` arms and writes them;
 * later tasks (votes, the FEC scope) reuse the mapping.
 */
import { JsonArrayStreamError, jsonArrayElements } from '../parse/json-array-stream';

export const LEGIS_FILES = {
  current: 'legislators-current.json',
  historical: 'legislators-historical.json',
  committees: 'committees-current.json',
  membership: 'committee-membership-current.json',
} as const;
export type LegisFile = (typeof LEGIS_FILES)[keyof typeof LEGIS_FILES];

/** Historical members are kept only if some term of theirs ends on or after this date. */
export const KEEP_TERMS_ENDING_FROM = '2023-01-03';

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

export const listed = (xs: string[]) => xs.slice(0, 10).join(', ') + (xs.length > 10 ? ` (and ${xs.length - 10} more)` : '');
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
