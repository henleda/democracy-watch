/**
 * congress-legislators parsing and mapping (pure: no I/O). The four files' bytes in, rows out: people with their terms
 * and ID crosswalk, committees and subcommittees, and committee assignments. `legislators.ts` arms and writes them;
 * later tasks (votes, the FEC scope) reuse the mapping.
 */
import { congressStart } from '../calendar';
import { JsonArrayStreamError, jsonArrayElements } from '../parse/json-array-stream';

export const LEGIS_FILES = {
  current: 'legislators-current.json',
  historical: 'legislators-historical.json',
  committees: 'committees-current.json',
  membership: 'committee-membership-current.json',
} as const;
export type LegisFile = (typeof LEGIS_FILES)[keyof typeof LEGIS_FILES];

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

/**
 * The historical file keeps people with a term ending strictly after this date: the start of the earliest
 * configured congress (2023-01-03, the 118th, while the 118th is the first). Everyone who served in that congress or
 * later; the 117th's terms, which end on 2023-01-03 itself, are not (Daniel, 2026-12-09). Plus an explicit exception
 * list, ALSO_KEEP: today only M001200 (McEachin), whom the Clerk lists on 2023 roll 1 although he died before it.
 */
export function historicalCutoff(congresses: readonly number[]): string {
  if (congresses.length === 0) throw new LegisParseError('no configured congresses to take the historical cutoff from');
  return congressStart(Math.min(...congresses));
}

/**
 * The historical file's exception list (bioguide → why): people kept whatever their terms, because a configured
 * congress's roll calls list them although no term of theirs ends after the cutoff. A listed bioguide the file
 * doesn't have is ignored, not an error: the list only widens the rule, the manifest and the write both come from
 * the same parse, and a vote naming someone missing still dead-letters (the alarm that found this case). Changing
 * the list changes the mapping: bump legislators.ts's PARSER_VERSION with it.
 */
export const ALSO_KEEP: ReadonlyMap<string, string> = new Map([
  ['M001200', 'A. Donald McEachin (VA-4): re-elected Nov 2022, died 2022-11-28 before the 118th convened; the Clerk lists him on 2023 roll 1 (Not Voting)'],
]);

function keptHistorical(person: RawPerson, keepTermsEndingAfter: string, alsoKeep: ReadonlyMap<string, string>): boolean {
  const bioguide = person.id?.bioguide;
  if (typeof bioguide === 'string' && alsoKeep.has(bioguide)) return true;
  return (person.terms ?? []).some((t) => typeof t.end === 'string' && t.end > keepTermsEndingAfter);
}

/**
 * The people of a legislators file, element by element through the streaming splitter (the historical file is
 * 13.5 MB). The current file keeps everyone (active); the historical file only people with a term ending after
 * `keepTermsEndingAfter` (inactive; see historicalCutoff), plus anyone on `alsoKeep` (ALSO_KEEP unless a test
 * passes its own).
 */
export function parseLegislators(bytes: Uint8Array, file: typeof LEGIS_FILES.current): MemberRow[];
export function parseLegislators(
  bytes: Uint8Array,
  file: typeof LEGIS_FILES.historical,
  keepTermsEndingAfter: string,
  alsoKeep?: ReadonlyMap<string, string>
): MemberRow[];
export function parseLegislators(
  bytes: Uint8Array,
  file: typeof LEGIS_FILES.current | typeof LEGIS_FILES.historical,
  keepTermsEndingAfter?: string,
  alsoKeep?: ReadonlyMap<string, string>
): MemberRow[];
export function parseLegislators(
  bytes: Uint8Array,
  file: typeof LEGIS_FILES.current | typeof LEGIS_FILES.historical,
  keepTermsEndingAfter?: string,
  alsoKeep: ReadonlyMap<string, string> = ALSO_KEEP
): MemberRow[] {
  const active = file === LEGIS_FILES.current;
  if (!active && (keepTermsEndingAfter === undefined || !DATE.test(keepTermsEndingAfter))) {
    throw new LegisParseError(`${file}: no cutoff date to keep people by`);
  }
  const rows: MemberRow[] = [];
  const seen = new Set<string>();
  for (const text of elements(bytes, file)) {
    let person: RawPerson;
    try {
      person = JSON.parse(text) as RawPerson;
    } catch {
      throw new LegisParseError(`${file}: an element is not JSON`);
    }
    if (!active && !keptHistorical(person, keepTermsEndingAfter!, alsoKeep)) continue;
    const row = mapPerson(person, active);
    if (seen.has(row.bioguide)) throw new LegisParseError(`${file}: ${row.bioguide} appears twice`);
    seen.add(row.bioguide);
    rows.push(row);
  }
  return rows;
}

/**
 * The congress legislators-current.json reflects, which its committee assignments are filed under: the newest
 * configured congress in which some current member's term has started. Before 2027-01-03 only the 118th and 119th
 * are configured, so the 119th; afterwards the 120th once the file shows terms starting on or after 2027-01-03,
 * and the 119th until then (late edits to the 119th's rosters stay on it). The membership bytes play no part.
 * A file showing a term that starts on or after the start of (newest configured congress + 1) reflects a congress
 * the run doesn't plan (members-elect listed early, or a clock behind the source): refused, never filed under the
 * newest configured congress, whose rosters these are not.
 */
export function rosterCongress(current: readonly MemberRow[], congresses: readonly number[]): number {
  let latestStart = '';
  for (const m of current) for (const t of m.terms) if (t.start > latestStart) latestStart = t.start;
  if (congresses.length > 0) {
    const next = Math.max(...congresses) + 1;
    if (latestStart >= congressStart(next)) {
      let ahead = next;
      while (latestStart >= congressStart(ahead + 1)) ahead++;
      throw new LegisParseError(
        `${LEGIS_FILES.current}: file reflects an unconfigured congress ${ahead} (a term starts ${latestStart})`
      );
    }
  }
  const started = congresses.filter((c) => congressStart(c) <= latestStart);
  if (started.length === 0) {
    throw new LegisParseError(
      `${LEGIS_FILES.current} has no term that started in a configured congress (${[...congresses].sort((a, b) => a - b).join(', ')})`
    );
  }
  return Math.max(...started);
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
