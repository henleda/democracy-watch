/**
 * Senate LIS roll-call XML, ported from the legacy `packages/ingestion/src/congress/senate-clerk.ts`. Pure: bytes in, a
 * vote (or a vote menu) out. Anything it can't read is a SenateParseError (the item dead-letters, or the menu fails
 * the run), never a guess: the legacy parser fell back to today's date, `0` for a vote number, `Not Voting` for an
 * empty position, and dropped members without an id. Vote types are not resolved here (see vote-types.ts).
 *
 * - A vote: `https://www.senate.gov/legislative/LIS/roll_call_votes/vote{c}{s}/vote_{c}_{s}_{NNNNN}.xml`
 *   (`<roll_call_vote>`). Members are identified by `<lis_member_id>` (members.members.lis_member_id), never by name.
 * - A menu: `https://www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_{c}_{s}.xml` (`<vote_summary>`), the
 *   session's index. Its `<vote_date>` has no year (`19-Dec`): the year is the menu's `<congress_year>`, or the next
 *   one for votes after the session stepped from December into January (a session can sit until noon on January 3:
 *   116/2 voted on January 1, 2021). Its vote numbers must be exactly 1..N.
 */
import { XMLParser } from 'fast-xml-parser';
import { xmlProblem } from './well-formed';

/** voting.votes.position. */
export type SenatePosition = 'Yea' | 'Nay' | 'Present' | 'Not Voting' | 'Guilty' | 'Not Guilty' | 'Other';

export interface SenateVoteRow {
  /** `<lis_member_id>`, e.g. `S428`. */
  lis: string;
  position: SenatePosition;
  /** `<vote_cast>` as printed. */
  positionRaw: string;
  /** `<party>` as printed: R, D, I. */
  party: string;
}

export interface SenateTotals {
  /**
   * `<count>`: yeas (Guilty on an article of impeachment), nays (Not Guilty), present, absent; an empty element is 0,
   * a missing one is a SenateParseError.
   */
  yea: number;
  nay: number;
  present: number;
  absent: number;
  sum: number;
}

export interface SenateVote {
  congress: number;
  session: 1 | 2;
  voteNumber: number;
  /** From `<vote_date>` (`February 28, 2023,  04:27 PM`): `YYYY-MM-DD`. */
  voteDate: string;
  /** Its time of day, `HH:MM` (24 h, Eastern as printed), or null when the vote date carries none. */
  voteTime: string | null;
  /** `<question>`: the vote-type map's key once normalized (`On the Cloture Motion`). */
  voteQuestion: string;
  /** `<vote_result>` (`Nomination Confirmed`), or null. */
  voteResult: string | null;
  /** `<majority_requirement>`: `1/2`, `3/5`, `2/3` …, or null. */
  majorityRequirement: string | null;
  /**
   * `<document>`'s `{document_congress}/{type}/{document_number}` (`119/s/5`, `118/pn/76`, `119/pn/12-1`); for an
   * amendment vote, the measure it amends (see documentRef); null for a vote about no document.
   */
  documentRef: string | null;
  totals: SenateTotals;
  /** The number of `<member>` elements. */
  members: number;
  votes: SenateVoteRow[];
}

export interface SenateMenuVote {
  voteNumber: number;
  /** `<vote_date>` (`19-Dec`) with the menu's congress_year (the next year after a December → January step): `YYYY-MM-DD`. */
  voteDate: string;
}

export interface SenateMenu {
  congress: number;
  session: 1 | 2;
  congressYear: number;
  votes: SenateMenuVote[];
}

export class SenateParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SenateParseError';
  }
}

/** Column widths in voting.roll_calls (004): a longer value is refused by the database, so refuse it here. */
const MAX_RESULT_CHARS = 50;
/** Postgres `integer`: a larger number is refused by the database (22003), so refuse it here. */
const MAX_INT = 2_147_483_647;

const MONTHS: Record<string, string> = {
  January: '01', February: '02', March: '03', April: '04', May: '05', June: '06',
  July: '07', August: '08', September: '09', October: '10', November: '11', December: '12',
};
const SHORT_MONTHS: Record<string, string> = {
  Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
  Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12',
};

const POSITIONS: Record<string, SenatePosition> = {
  Yea: 'Yea',
  Nay: 'Nay',
  Present: 'Present',
  'Not Voting': 'Not Voting',
  Guilty: 'Guilty',
  'Not Guilty': 'Not Guilty',
};

/**
 * `<document_type>` → document_ref's type: the bill types as the House's legis-num gives them (`hr`, `sjres` …), plus
 * `pn` (a nomination) and `treatydoc`.
 */
const DOCUMENT_TYPES: Record<string, string> = {
  'S.': 's',
  'S.Res.': 'sres',
  'S.J.Res.': 'sjres',
  'S.Con.Res.': 'sconres',
  'H.R.': 'hr',
  'H.Res.': 'hres',
  'H.J.Res.': 'hjres',
  'H.Con.Res.': 'hconres',
  PN: 'pn',
  'Treaty Doc.': 'treatydoc',
};

const parser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false, // keep every value a string: '00299', '12-1'
  isArray: (name, jpath) => jpath === 'roll_call_vote.members.member' || jpath === 'vote_summary.votes.vote',
});

type Node = Record<string, unknown>;

/**
 * An element's text (trimmed by the parser); '' when absent or empty. An element holding another element (the
 * parser gives an object, with or without `#text`) is a SenateParseError: reading only its leading text would drop
 * the rest silently. (The menus' `<question>On the Amendment <measure>…</measure></question>` is such an element;
 * nothing here reads it.)
 */
function text(node: unknown, what: string): string {
  if (node === undefined || node === null) return '';
  if (typeof node === 'object') throw new SenateParseError(`${what} holds an element, not text`);
  return String(node);
}

/** Every string bound for a text column: Postgres refuses U+0000 in text (22021). */
function noNul(value: string, what: string): string {
  if (value.includes('\u0000')) throw new SenateParseError(`${what} contains U+0000`);
  return value;
}

function integer(value: string, what: string): number {
  if (!/^\d+$/.test(value)) throw new SenateParseError(`${what} is not a number: ${JSON.stringify(value.slice(0, 40))}`);
  const n = Number(value);
  if (n > MAX_INT) throw new SenateParseError(`${what} is out of range: ${value.slice(0, 40)}`);
  return n;
}

/** A `<count>` field: an empty element (`<present/>`) is 0; a missing one is refused, never read as 0. */
function count(c: Node, field: 'yeas' | 'nays' | 'present' | 'absent'): number {
  if (!Object.hasOwn(c, field)) throw new SenateParseError(`count has no ${field}`);
  const value = text(c[field], `count ${field}`);
  return value === '' ? 0 : integer(value, `count ${field}`);
}

function session(value: string): 1 | 2 {
  if (value === '1' || value === '2') return Number(value) as 1 | 2;
  throw new SenateParseError(`session is neither 1 nor 2: ${JSON.stringify(value.slice(0, 20))}`);
}

function isoDate(year: string, month: string, day: string, printed: string): string {
  const iso = `${year}-${month}-${day.padStart(2, '0')}`;
  const date = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== iso) {
    throw new SenateParseError(`not a calendar date: ${JSON.stringify(printed.slice(0, 40))}`);
  }
  return iso;
}

/** `February 28, 2023,  04:27 PM` → `2023-02-28` and `16:27`; a date with no time gives a null time. */
export function voteDateTime(value: string): { date: string; time: string | null } {
  const m = /^([A-Z][a-z]+) (\d{1,2}), (\d{4})(?:,[ \t]+(\d{1,2}):(\d{2})[ \t]+(AM|PM))?$/.exec(value);
  const month = m ? MONTHS[m[1]] : undefined;
  if (!m || !month) throw new SenateParseError(`vote_date is not "Month D, YYYY, HH:MM AM": ${JSON.stringify(value.slice(0, 40))}`);
  const date = isoDate(m[3], month, m[2], value);
  if (m[4] === undefined) return { date, time: null };
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  if (hour < 1 || hour > 12 || minute > 59) throw new SenateParseError(`vote_date's time is not a time of day: ${JSON.stringify(value.slice(0, 40))}`);
  const h24 = (hour % 12) + (m[6] === 'PM' ? 12 : 0);
  return { date, time: `${String(h24).padStart(2, '0')}:${m[5]}` };
}

/** `{type}{number}` as document_ref's tail: the type mapped, leading zeros dropped per part (`12-01` → `12-1`). */
function measure(type: string, number: string, what: string): string {
  const mapped = DOCUMENT_TYPES[type];
  if (!mapped) throw new SenateParseError(`${what} type is not known: ${JSON.stringify(type.slice(0, 40))}`);
  if (!/^\d+(?:-\d+)?$/.test(number)) throw new SenateParseError(`${what} number is not a number: ${JSON.stringify(number.slice(0, 40))}`);
  return `${mapped}/${number.split('-').map(Number).join('-')}`;
}

/**
 * `<document>` as voting.roll_calls.document_ref, `{document_congress}/{type}/{number}` (`119/s/5`, `118/pn/76`,
 * `119/pn/12-1`). A vote on an amendment names `S.Amdt.` with no number; its ref is the measure the amendment
 * amends, `<amendment><amendment_to_document_number>` (`H.R. 4366` → `118/hr/4366`), as the House's legis-num names
 * the bill an amendment vote is on. Null for a vote about no document (no type and no number). A type the map
 * doesn't know, half a document, or an amendment to nothing is a SenateParseError, so a new form is noticed rather
 * than dropped.
 */
export function documentRef(doc: unknown, amendment: unknown, voteCongress: number): string | null {
  if (doc === undefined || doc === null || doc === '') return null;
  if (typeof doc !== 'object') throw new SenateParseError('document is not an element');
  const d = doc as Node;
  const type = text(d.document_type, 'document_type');
  const number = text(d.document_number, 'document_number');
  if (type === '' && number === '') return null;
  const congressText = text(d.document_congress, 'document_congress');
  const congress = congressText === '' ? voteCongress : integer(congressText, 'document_congress');
  if (type === 'S.Amdt.' && number === '') {
    const amended = typeof amendment === 'object' && amendment !== null
      ? text((amendment as Node).amendment_to_document_number, 'amendment_to_document_number')
      : '';
    const m = /^(.+) (\S+)$/.exec(amended);
    if (!m) throw new SenateParseError(`an amendment vote names no amended measure: ${JSON.stringify(amended.slice(0, 40))}`);
    return `${congress}/${measure(m[1], m[2], 'amendment_to_document_number')}`;
  }
  return `${congress}/${measure(type, number, 'document')}`;
}

function parseXml(bytes: Uint8Array): Node {
  const xml = new TextDecoder().decode(bytes);
  const problem = xmlProblem(xml);
  if (problem !== null) throw new SenateParseError(problem);
  try {
    return parser.parse(xml) as Node;
  } catch (e) {
    throw new SenateParseError(`not well-formed XML (${e instanceof Error ? e.name : 'error'})`);
  }
}

/** Parse one vote. Throws SenateParseError for anything that isn't a complete, readable vote. */
export function parseSenateVote(bytes: Uint8Array): SenateVote {
  const root = parseXml(bytes).roll_call_vote as Node | undefined;
  if (!root || typeof root !== 'object') throw new SenateParseError('no <roll_call_vote> element');

  const congress = integer(text(root.congress, 'congress'), 'congress');
  const voteNumber = integer(text(root.vote_number, 'vote_number'), 'vote_number');
  const voteQuestion = noNul(text(root.question, 'question'), 'question');
  if (voteQuestion === '') throw new SenateParseError('no question');
  const voteResult = noNul(text(root.vote_result, 'vote_result'), 'vote_result') || null;
  if (voteResult !== null && voteResult.length > MAX_RESULT_CHARS) {
    throw new SenateParseError(`vote_result is longer than ${MAX_RESULT_CHARS} characters`);
  }
  const { date: voteDate, time: voteTime } = voteDateTime(text(root.vote_date, 'vote_date'));

  const c = root.count as Node | undefined;
  if (!c || typeof c !== 'object') throw new SenateParseError('no <count> element');
  const yea = count(c, 'yeas');
  const nay = count(c, 'nays');
  const present = count(c, 'present');
  const absent = count(c, 'absent');

  const members = ((root.members as Node | undefined)?.member as Node[] | undefined) ?? [];
  const seen = new Set<string>();
  const votes = members.map((m, i): SenateVoteRow => {
    const lis = noNul(text(m.lis_member_id, `member ${i + 1}'s lis_member_id`), `member ${i + 1}'s lis_member_id`);
    if (lis === '') throw new SenateParseError(`member ${i + 1} has no lis_member_id`);
    if (seen.has(lis)) throw new SenateParseError(`members list ${lis} twice`);
    seen.add(lis);
    const party = noNul(text(m.party, `member ${lis}'s party`), `member ${lis}'s party`);
    if (party === '') throw new SenateParseError(`member ${lis} has no party`);
    const positionRaw = noNul(text(m.vote_cast, `member ${lis}'s vote_cast`), `member ${lis}'s vote_cast`);
    if (positionRaw === '') throw new SenateParseError(`member ${lis} has no vote_cast`);
    return { lis, position: POSITIONS[positionRaw] ?? 'Other', positionRaw, party };
  });

  return {
    congress,
    session: session(text(root.session, 'session')),
    voteNumber,
    voteDate,
    voteTime,
    voteQuestion,
    voteResult,
    majorityRequirement: noNul(text(root.majority_requirement, 'majority_requirement'), 'majority_requirement') || null,
    documentRef: documentRef(root.document, root.amendment, congress),
    totals: { yea, nay, present, absent, sum: yea + nay + present + absent },
    members: members.length,
    votes,
  };
}

/** `19-Dec` → month and day (`12`, `19`). */
function menuMonthDay(value: string): { month: string; day: string } {
  const m = /^(\d{1,2})-([A-Z][a-z]{2})$/.exec(value);
  const month = m ? SHORT_MONTHS[m[2]] : undefined;
  if (!m || !month) throw new SenateParseError(`menu vote_date is not D-Mon: ${JSON.stringify(value.slice(0, 20))}`);
  return { month, day: m[1].padStart(2, '0') };
}

/** The numbers missing from 1..max, listed (at most 20, then a count). */
function missingNumbers(numbers: number[], max: number): string {
  const have = new Set(numbers);
  const missing: number[] = [];
  for (let n = 1; n <= max; n++) if (!have.has(n)) missing.push(n);
  return missing.length > 20 ? `${missing.slice(0, 20).join(', ')} … (${missing.length} in all)` : missing.join(', ');
}

/**
 * Parse a session's vote menu: its congress, session and year, and each listed vote's number and date. Refused
 * (SenateParseError; the menu is the run's manifest, so the run fails): a vote number listed twice (it would hide a
 * missing vote); vote numbers that aren't exactly 1..N (a gap, or a body cut short, which loses the oldest votes:
 * the menu lists the newest first); dates that step backwards in vote order other than once from December into
 * January.
 *
 * Dates: in vote-number order, a vote dated earlier in the year than the one before it is in the next year (a
 * session sits until noon on January 3 at the latest, so the step can only be from December into January, once).
 */
export function parseSenateMenu(bytes: Uint8Array): SenateMenu {
  const root = parseXml(bytes).vote_summary as Node | undefined;
  if (!root || typeof root !== 'object') throw new SenateParseError('no <vote_summary> element');
  const congress = integer(text(root.congress, 'congress'), 'congress');
  const congressYear = integer(text(root.congress_year, 'congress_year'), 'congress_year');
  const listed = ((root.votes as Node | undefined)?.vote as Node[] | undefined) ?? [];
  const seen = new Set<number>();
  const entries = listed.map((v) => {
    const voteNumber = integer(text(v.vote_number, 'menu vote_number'), 'menu vote_number');
    if (voteNumber === 0) throw new SenateParseError('menu lists vote 0');
    if (seen.has(voteNumber)) throw new SenateParseError(`menu lists vote ${voteNumber} twice`);
    seen.add(voteNumber);
    const printed = text(v.vote_date, `vote ${voteNumber}'s vote_date`);
    const { month, day } = menuMonthDay(printed);
    // A real day of the session's year (a step into the next year only ever lands in January).
    isoDate(String(congressYear), month, day, printed);
    return { voteNumber, printed, month, day };
  });
  const max = Math.max(0, ...seen);
  if (seen.size !== max) {
    throw new SenateParseError(`menu lists ${seen.size} votes numbered up to ${max}: missing ${missingNumbers([...seen], max)}`);
  }

  // The year of each date, walking the votes in number order (the menu lists them newest first).
  const dates = new Map<number, string>();
  let year = congressYear;
  let prev: (typeof entries)[number] | null = null;
  for (const e of [...entries].sort((a, b) => a.voteNumber - b.voteNumber)) {
    if (prev && `${e.month}-${e.day}` < `${prev.month}-${prev.day}`) {
      if (year !== congressYear || e.month !== '01' || prev.month !== '12') {
        throw new SenateParseError(`menu dates go backwards at vote ${e.voteNumber} (${e.printed} after ${prev.printed})`);
      }
      year += 1;
    }
    dates.set(e.voteNumber, isoDate(String(year), e.month, e.day, e.printed));
    prev = e;
  }
  const votes = entries.map((e): SenateMenuVote => ({ voteNumber: e.voteNumber, voteDate: dates.get(e.voteNumber)! }));
  return { congress, session: session(text(root.session, 'session')), congressYear, votes };
}
