/**
 * Vote types are resolved in SQL, not at parse time, so fixing the map never needs a reparse. The planner upserts
 * voting.vote_types and then voting.vote_type_map from vote-type-map.json at the start of every run (no migration
 * window); the congress `link` phase sets each roll call's vote_type_code from the map. An unmapped question leaves
 * the code NULL, which fails the run's unmapped-vote-types assertion until a reviewed addition to the JSON lands.
 */
import type { Queryable } from '@democracy-watch/shared/ledger';
import mapJson from './vote-type-map.json';

export interface VoteType {
  code: string;
  category: string;
  description: string;
}

/** voting.vote_types: the codes the map may use (the twelve migration 017 seeded). */
export const VOTE_TYPES: VoteType[] = [
  { code: 'passage', category: 'legislation', description: 'Passage of a bill or resolution' },
  { code: 'amendment', category: 'legislation', description: 'Amendment' },
  { code: 'veto_override', category: 'legislation', description: 'Veto override' },
  { code: 'cloture', category: 'procedural', description: 'Cloture' },
  { code: 'motion', category: 'procedural', description: 'Motion' },
  { code: 'procedural', category: 'procedural', description: 'Other procedural question' },
  { code: 'quorum', category: 'procedural', description: 'Quorum call' },
  { code: 'nomination', category: 'nomination', description: 'Nomination' },
  { code: 'conviction', category: 'impeachment', description: 'Impeachment conviction' },
  { code: 'treaty', category: 'treaty', description: 'Treaty ratification' },
  { code: 'election', category: 'election', description: 'Election, e.g. of the Speaker' },
  { code: 'other', category: 'other', description: 'Other' },
];

export type Chamber = 'house' | 'senate';

/** Per chamber: the vote question, whitespace-collapsed (normalizeQuestion), → a vote_types code. */
export type VoteTypeMap = Record<Chamber, Record<string, string>>;

export const VOTE_TYPE_MAP: VoteTypeMap = mapJson;

/**
 * The whitespace a question's normalization collapses, as an explicit class in both languages: ASCII space, tab, line
 * feed, carriage return, form feed and vertical tab, never U+00A0, U+2003 or any other Unicode space. Postgres' `\s`
 * is the locale's [[:space:]] (en_US.utf8 counts U+2003 and U+3000, C counts neither) and JavaScript's `\s` and
 * String.prototype.trim are Unicode-wide, so neither may be used on either side.
 */
const QUESTION_WHITESPACE = '[ \\t\\n\\r\\f\\v]';

/**
 * A question as the map keys it: runs of QUESTION_WHITESPACE collapsed to one space, then that space trimmed from
 * either end. LINK_VOTE_TYPES_SQL does exactly the same in Postgres.
 */
export function normalizeQuestion(question: string): string {
  return question.replace(new RegExp(`${QUESTION_WHITESPACE}+`, 'g'), ' ').replace(/^ | $/g, '');
}

/** Throws for a key that isn't normalized or a code that isn't a vote type: a broken map must never ship. */
export function validateVoteTypeMap(map: VoteTypeMap, types: VoteType[] = VOTE_TYPES): void {
  const codes = new Set(types.map((t) => t.code));
  for (const chamber of ['house', 'senate'] as const) {
    for (const [question, code] of Object.entries(map[chamber] ?? {})) {
      if (question === '' || normalizeQuestion(question) !== question) {
        throw new Error(`vote-type map: ${chamber} question ${JSON.stringify(question)} is not normalized`);
      }
      if (!codes.has(code)) throw new Error(`vote-type map: ${chamber} ${JSON.stringify(question)} → unknown code ${code}`);
    }
  }
}

export interface SyncResult {
  /** vote_types rows inserted or changed. */
  types: number;
  /** vote_type_map rows inserted (their keys) or changed (counted). */
  inserted: { chamber: Chamber; question: string }[];
  changed: number;
}

/**
 * Upsert voting.vote_types, then voting.vote_type_map. Only rows that differ are written. Nothing is deleted: a code
 * may be referenced, and a question once mapped stays mapped until the JSON maps it differently.
 */
export async function syncVoteTypes(c: Queryable, map: VoteTypeMap = VOTE_TYPE_MAP, types: VoteType[] = VOTE_TYPES): Promise<SyncResult> {
  validateVoteTypeMap(map, types);
  const { rowCount } = await c.query(
    `INSERT INTO voting.vote_types (code, category, description)
     SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[])
     ON CONFLICT (code) DO UPDATE SET category = EXCLUDED.category, description = EXCLUDED.description
       WHERE (voting.vote_types.category, voting.vote_types.description)
             IS DISTINCT FROM (EXCLUDED.category, EXCLUDED.description)`,
    [types.map((t) => t.code), types.map((t) => t.category), types.map((t) => t.description)]
  );
  const entries = (['house', 'senate'] as const).flatMap((chamber) =>
    Object.entries(map[chamber] ?? {}).map(([question, code]) => ({ chamber, question, code }))
  );
  const { rows } = await c.query<{ chamber: Chamber; raw_value: string; created: boolean }>(
    `INSERT INTO voting.vote_type_map (chamber, raw_value, code)
     SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[])
     ON CONFLICT (chamber, raw_value) DO UPDATE SET code = EXCLUDED.code
       WHERE voting.vote_type_map.code IS DISTINCT FROM EXCLUDED.code
     RETURNING chamber, raw_value, (xmax = 0) AS created`,
    [entries.map((e) => e.chamber), entries.map((e) => e.question), entries.map((e) => e.code)]
  );
  return {
    types: rowCount ?? 0,
    inserted: rows.filter((r) => r.created).map((r) => ({ chamber: r.chamber, question: r.raw_value })),
    changed: rows.filter((r) => !r.created).length,
  };
}

/**
 * The congress link phase: every roll call whose (normalized) question the map knows gets that code. The plan's
 * statement trimmed before collapsing; Postgres' btrim removes only spaces, so a question starting with a newline
 * would keep a leading space. Collapsing first makes it agree with normalizeQuestion; the class is
 * QUESTION_WHITESPACE, not `\s`, whose meaning depends on the database's locale.
 */
export const LINK_VOTE_TYPES_SQL = `
  UPDATE voting.roll_calls r SET vote_type_code = m.code
    FROM voting.vote_type_map m
   WHERE m.chamber = r.chamber
     AND m.raw_value = btrim(regexp_replace(r.vote_question, '${QUESTION_WHITESPACE}+', ' ', 'g'), ' ')
     AND r.vote_type_code IS DISTINCT FROM m.code`;

/** Run the link statement; the number of roll calls whose code changed. */
export async function linkVoteTypes(c: Queryable): Promise<number> {
  const { rowCount } = await c.query(LINK_VOTE_TYPES_SQL);
  return rowCount ?? 0;
}
