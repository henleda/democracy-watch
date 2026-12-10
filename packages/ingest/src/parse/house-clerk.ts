/**
 * House Clerk roll-call XML (`https://clerk.house.gov/evs/{year}/roll{NNN}.xml`), ported from the legacy
 * `packages/ingestion/src/congress/house-clerk.ts`. Pure: bytes in, a roll out. Anything it can't read is a
 * HouseParseError (the item dead-letters), never a guess: the legacy parser fell back to today's date, `'1'` for a
 * session and `0` for a congress or roll number. Vote types are not resolved here (see vote-types.ts).
 */
import { XMLParser } from 'fast-xml-parser';
import { xmlProblem } from './well-formed';

/** voting.votes.position. */
export type Position = 'Yea' | 'Nay' | 'Present' | 'Not Voting' | 'Other';

export interface HouseVoteRow {
  /** legislator/@name-id. */
  bioguide: string;
  position: Position;
  /** The `<vote>` text as printed: `Aye`, `No`, or a Speaker candidate's name. */
  positionRaw: string;
  /** legislator/@party as printed: R, D, I. */
  party: string;
}

export interface HouseTotals {
  /** totals-by-vote; null for a roll with totals by candidate (the Speaker election). */
  yea: number | null;
  nay: number | null;
  present: number | null;
  notVoting: number | null;
  /** Every member counted: the four totals, or every candidate's total (Present and Not Voting included). */
  sum: number;
}

export interface HouseRoll {
  congress: number;
  session: 1 | 2;
  rollCallNumber: number;
  /** action-date as `YYYY-MM-DD`. */
  voteDate: string;
  /** action-time/@time-etz (`HH:MM`, Eastern), or null. */
  voteTime: string | null;
  voteQuestion: string;
  /**
   * vote-desc as printed (the measure's title, or for a special rule "Providing for consideration of …"), or null.
   * The link phase reads it: see vote-type-map.json's refinements.
   */
  voteDesc: string | null;
  /** The raw vote-type: `YEA-AND-NAY`, `2/3 YEA-AND-NAY`, `RECORDED VOTE`, `QUORUM` … */
  voteType: string | null;
  voteResult: string | null;
  /** legis-num as `{congress}/{type}/{number}` (`119/hr/1`), or null for a roll about no measure. */
  documentRef: string | null;
  totals: HouseTotals;
  /** The number of `<recorded-vote>` elements. */
  recordedVotes: number;
  votes: HouseVoteRow[];
}

export class HouseParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HouseParseError';
  }
}

/** Column widths in voting.roll_calls (004): a longer value is refused by the database, so refuse it here. */
const MAX_CHARS = { voteType: 50, voteResult: 50 } as const;
/** Postgres `integer`: a larger number is refused by the database (22003), so refuse it here. */
const MAX_INT = 2_147_483_647;

const MONTHS: Record<string, string> = {
  Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
  Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12',
};

const POSITIONS: Record<string, Position> = {
  Yea: 'Yea',
  Aye: 'Yea',
  Nay: 'Nay',
  No: 'Nay',
  Present: 'Present',
  'Not Voting': 'Not Voting',
};

/** legis-num values that name no measure. */
const NO_MEASURE = new Set(['QUORUM', 'JOURNAL', 'ADJOURN', 'MOTION']);
/** `H R 153`, `H RES 5`, `H J RES 7`, `H CON RES 14`, `S 5`, `S J RES 11`, `S CON RES 7`, `S RES 1`. */
const MEASURE = /^(H|S)(?: (R|RES|J RES|CON RES))? (\d+)$/;
const MEASURE_TYPE: Record<string, string> = { R: 'r', RES: 'res', 'J RES': 'jres', 'CON RES': 'conres' };

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false, // keep every value a string: '010', '1st'
  isArray: (name) => name === 'recorded-vote' || name === 'totals-by-candidate' || name === 'totals-by-party',
});

type Node = Record<string, unknown>;

/** An element's text (trimmed by the parser), whether or not it has attributes; '' when absent. */
function text(node: unknown): string {
  if (node === undefined || node === null) return '';
  if (typeof node === 'object') return String((node as Node)['#text'] ?? '');
  return String(node);
}

function integer(value: string, what: string): number {
  if (!/^\d+$/.test(value)) throw new HouseParseError(`${what} is not a number: ${JSON.stringify(value.slice(0, 40))}`);
  const n = Number(value);
  if (n > MAX_INT) throw new HouseParseError(`${what} is out of range: ${value.slice(0, 40)}`);
  return n;
}

/**
 * action-time/@time-etz as `HH:MM`: hours 00–23 and minutes 00–59, or a HouseParseError (Postgres would refuse
 * '24:30' for the whole batch). No action-time or no time-etz is null.
 */
function timeOfDay(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const m = typeof value === 'string' ? /^(\d{1,2}):(\d{2})$/.exec(value) : null;
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) {
    throw new HouseParseError(`action-time time-etz is not a time of day: ${JSON.stringify(String(value).slice(0, 20))}`);
  }
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}

/**
 * Every string bound for a text column: Postgres refuses U+0000 in text (22021), and an XML character reference
 * can produce one, so refuse it here rather than in the batch statement.
 */
function noNul(value: string, what: string): string {
  if (value.includes('\u0000')) throw new HouseParseError(`${what} contains U+0000`);
  return value;
}

/** `3-Jan-2025` → `2025-01-03`. */
function actionDate(value: string): string {
  const m = /^(\d{1,2})-([A-Z][a-z]{2})-(\d{4})$/.exec(value);
  const month = m ? MONTHS[m[2]] : undefined;
  if (!m || !month) throw new HouseParseError(`action-date is not D-Mon-YYYY: ${JSON.stringify(value.slice(0, 40))}`);
  const day = m[1].padStart(2, '0');
  const iso = `${m[3]}-${month}-${day}`;
  const date = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== iso) {
    throw new HouseParseError(`action-date is not a calendar date: ${value}`);
  }
  return iso;
}

/**
 * legis-num as voting.roll_calls.document_ref: `{congress}/{type}/{number}`, the type lowercased without spaces
 * (`H R 153` → `119/hr/153`). Null when there is none or it names no measure (QUORUM, JOURNAL …); any other value
 * is a HouseParseError, so a new form is noticed rather than dropped.
 */
export function parseLegisNum(value: string | null, congress: number): string | null {
  const v = (value ?? '').replace(/\s+/g, ' ').trim();
  if (v === '' || NO_MEASURE.has(v)) return null;
  const m = MEASURE.exec(v);
  if (!m) throw new HouseParseError(`legis-num names no known measure: ${JSON.stringify(v.slice(0, 40))}`);
  const type = m[1].toLowerCase() + (m[2] ? MEASURE_TYPE[m[2]] : '');
  return `${congress}/${type}/${Number(m[3])}`;
}

/** An optional value that must fit its column. */
function bounded(value: string, what: keyof typeof MAX_CHARS, element: string): string | null {
  if (value === '') return null;
  noNul(value, element);
  if (value.length > MAX_CHARS[what]) throw new HouseParseError(`${element} is longer than ${MAX_CHARS[what]} characters`);
  return value;
}

function totalsOf(totals: Node | undefined, recorded: number): HouseTotals {
  const candidates = totals?.['totals-by-candidate'] as Node[] | undefined;
  if (candidates) {
    const byName = new Map(candidates.map((c) => [text(c.candidate), integer(text(c['candidate-total']), 'candidate-total')]));
    const sum = [...byName.values()].reduce((a, b) => a + b, 0);
    return { yea: null, nay: null, present: byName.get('Present') ?? null, notVoting: byName.get('Not Voting') ?? null, sum };
  }
  const byVote = totals?.['totals-by-vote'] as Node | undefined;
  if (!byVote) {
    if (recorded === 0) throw new HouseParseError('no vote-totals and no recorded votes');
    throw new HouseParseError('no totals-by-vote or totals-by-candidate');
  }
  const yea = integer(text(byVote['yea-total']), 'yea-total');
  const nay = integer(text(byVote['nay-total']), 'nay-total');
  const present = integer(text(byVote['present-total']), 'present-total');
  const notVoting = integer(text(byVote['not-voting-total']), 'not-voting-total');
  return { yea, nay, present, notVoting, sum: yea + nay + present + notVoting };
}

/** Parse one roll. Throws HouseParseError for anything that isn't a complete, readable roll. */
export function parseHouseRoll(bytes: Uint8Array): HouseRoll {
  const xml = new TextDecoder().decode(bytes);
  const problem = xmlProblem(xml);
  if (problem !== null) throw new HouseParseError(problem);
  let doc: Node;
  try {
    doc = parser.parse(xml) as Node;
  } catch (e) {
    throw new HouseParseError(`not well-formed XML (${e instanceof Error ? e.name : 'error'})`);
  }
  const root = doc['rollcall-vote'] as Node | undefined;
  if (!root || typeof root !== 'object') throw new HouseParseError('no <rollcall-vote> element');
  const meta = root['vote-metadata'] as Node | undefined;
  if (!meta || typeof meta !== 'object') throw new HouseParseError('no <vote-metadata> element');

  const congress = integer(text(meta.congress), 'congress');
  const sessionText = text(meta.session);
  const session = sessionText === '1st' ? 1 : sessionText === '2nd' ? 2 : null;
  if (session === null) throw new HouseParseError(`session is neither 1st nor 2nd: ${JSON.stringify(sessionText.slice(0, 20))}`);
  const rollCallNumber = integer(text(meta['rollcall-num']), 'rollcall-num');
  const voteQuestion = noNul(text(meta['vote-question']), 'vote-question');
  if (voteQuestion === '') throw new HouseParseError('no vote-question');
  const actionTime = meta['action-time'];
  const voteTime = timeOfDay(typeof actionTime === 'object' && actionTime !== null ? (actionTime as Node)['@_time-etz'] : undefined);

  const recorded = ((root['vote-data'] as Node | undefined)?.['recorded-vote'] as Node[] | undefined) ?? [];
  const seen = new Set<string>();
  const votes = recorded.map((rv, i): HouseVoteRow => {
    const legislator = rv.legislator as Node | undefined;
    const bioguide = noNul(String(legislator?.['@_name-id'] ?? '').trim(), `recorded vote ${i + 1}'s name-id`);
    if (bioguide === '') throw new HouseParseError(`recorded vote ${i + 1} has no legislator name-id`);
    if (seen.has(bioguide)) throw new HouseParseError(`recorded votes list ${bioguide} twice`);
    seen.add(bioguide);
    const party = noNul(String(legislator?.['@_party'] ?? '').trim(), `recorded vote of ${bioguide}'s party`);
    if (party === '') throw new HouseParseError(`recorded vote of ${bioguide} has no party`);
    const positionRaw = noNul(text(rv.vote), `recorded vote of ${bioguide}`);
    if (positionRaw === '') throw new HouseParseError(`recorded vote of ${bioguide} has no vote`);
    return { bioguide, position: POSITIONS[positionRaw] ?? 'Other', positionRaw, party };
  });

  return {
    congress,
    session,
    rollCallNumber,
    voteDate: actionDate(text(meta['action-date'])),
    voteTime,
    voteQuestion,
    voteDesc: noNul(text(meta['vote-desc']), 'vote-desc') || null,
    voteType: bounded(text(meta['vote-type']), 'voteType', 'vote-type'),
    voteResult: bounded(text(meta['vote-result']), 'voteResult', 'vote-result'),
    documentRef: parseLegisNum(text(meta['legis-num']), congress),
    totals: totalsOf(meta['vote-totals'] as Node | undefined, recorded.length),
    recordedVotes: recorded.length,
    votes,
  };
}
