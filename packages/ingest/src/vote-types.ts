/**
 * Vote types are resolved in SQL, not at parse time, so fixing the map never needs a reparse. The planner upserts
 * voting.vote_types and then voting.vote_type_map from vote-type-map.json at the start of every run (no migration
 * window); the congress `link` phase sets each roll call's vote_type_code from the map, refined by the JSON's
 * `refinements` (a question whose meaning depends on the measure: a House special rule). An unmapped question leaves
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

export const VOTE_TYPE_MAP: VoteTypeMap = { house: mapJson.house, senate: mapJson.senate };

/**
 * A mapped question whose code depends on the measure: when the roll's document type (document_ref's middle part,
 * e.g. `hres`) and the start of its normalized description match, the link uses `code` instead of the map's. The
 * first matching refinement (in JSON order) wins. House "On Agreeing to the Resolution" on a special rule (an H RES
 * "Providing for consideration of …" another measure) is procedural; on any other resolution it stays passage.
 */
export interface VoteTypeRefinement {
  chamber: Chamber;
  /** A question the map has (normalized). */
  question: string;
  /** document_ref's type (`hres`), or null for any. */
  documentType: string | null;
  /** The description must start with this (normalized, case-sensitive). */
  descriptionPrefix: string;
  code: string;
}

export const VOTE_TYPE_REFINEMENTS: VoteTypeRefinement[] = mapJson.refinements as VoteTypeRefinement[];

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

/**
 * Throws for a key that isn't normalized, a code that isn't a vote type, or a refinement of a question the map
 * doesn't have (or with an empty or unnormalized prefix): a broken map must never ship.
 */
export function validateVoteTypeMap(
  map: VoteTypeMap,
  types: VoteType[] = VOTE_TYPES,
  refinements: VoteTypeRefinement[] = []
): void {
  const codes = new Set(types.map((t) => t.code));
  for (const chamber of ['house', 'senate'] as const) {
    for (const [question, code] of Object.entries(map[chamber] ?? {})) {
      if (question === '' || normalizeQuestion(question) !== question) {
        throw new Error(`vote-type map: ${chamber} question ${JSON.stringify(question)} is not normalized`);
      }
      if (!codes.has(code)) throw new Error(`vote-type map: ${chamber} ${JSON.stringify(question)} → unknown code ${code}`);
    }
  }
  for (const r of refinements) {
    const what = `vote-type refinement ${r.chamber} ${JSON.stringify(r.question)} / ${JSON.stringify(r.descriptionPrefix)}`;
    if (r.chamber !== 'house' && r.chamber !== 'senate') throw new Error(`${what}: unknown chamber`);
    if (!Object.hasOwn(map[r.chamber] ?? {}, r.question)) throw new Error(`${what}: the map has no such question`);
    if (r.descriptionPrefix === '' || normalizeQuestion(r.descriptionPrefix) !== r.descriptionPrefix) {
      throw new Error(`${what}: the prefix is empty or not normalized`);
    }
    if (r.documentType !== null && !/^[a-z]+$/.test(r.documentType)) throw new Error(`${what}: bad document type`);
    if (!codes.has(r.code)) throw new Error(`${what} → unknown code ${r.code}`);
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

/** SQL: a text expression normalized as normalizeQuestion does. */
const normalizedSql = (expr: string) => `btrim(regexp_replace(${expr}, '${QUESTION_WHITESPACE}+', ' ', 'g'), ' ')`;

/**
 * The congress link phase: every roll call whose (normalized) question the map knows gets that code, or the first
 * refinement's ($1–$5, one array per field of VoteTypeRefinement, in order) whose question, document type and
 * description prefix match. The plan's statement trimmed before collapsing; Postgres' btrim removes only spaces, so
 * a question starting with a newline would keep a leading space. Collapsing first makes it agree with
 * normalizeQuestion; the class is QUESTION_WHITESPACE, not `\s`, whose meaning depends on the database's locale.
 */
export const LINK_VOTE_TYPES_SQL = `
  WITH f AS (
    SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[]) WITH ORDINALITY
      AS f(chamber, question, document_type, description_prefix, code, ord)
  ), coded AS (
    SELECT r.id, r.vote_type_code AS old,
           COALESCE((SELECT f.code FROM f
                      WHERE f.chamber = r.chamber AND f.question = m.raw_value
                        AND (f.document_type IS NULL OR f.document_type = split_part(r.document_ref, '/', 2))
                        AND left(${normalizedSql("COALESCE(r.vote_desc, '')")}, length(f.description_prefix)) = f.description_prefix
                      ORDER BY f.ord LIMIT 1),
                    m.code) AS code
      FROM voting.roll_calls r
      JOIN voting.vote_type_map m ON m.chamber = r.chamber AND m.raw_value = ${normalizedSql('r.vote_question')}
  )
  UPDATE voting.roll_calls r SET vote_type_code = coded.code
    FROM coded
   WHERE r.id = coded.id AND coded.old IS DISTINCT FROM coded.code`;

/** Run the link statement; the number of roll calls whose code changed. */
export async function linkVoteTypes(c: Queryable, refinements: VoteTypeRefinement[] = VOTE_TYPE_REFINEMENTS): Promise<number> {
  const { rowCount } = await c.query(LINK_VOTE_TYPES_SQL, [
    refinements.map((r) => r.chamber), refinements.map((r) => r.question), refinements.map((r) => r.documentType),
    refinements.map((r) => r.descriptionPrefix), refinements.map((r) => r.code),
  ]);
  return rowCount ?? 0;
}
