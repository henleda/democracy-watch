/**
 * Senate roll calls from LIS. The index is each session's vote menu
 * (`https://www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_{c}_{s}.xml`): the votes phase's enqueue fetches
 * it with a conditional GET (a 304 reads the stored body back from R2), records the manifest `senate/{c}/{s}/{n}` of
 * its vote numbers and arms one `vote.senate` item per vote. An item is the shared roll pipeline
 * (sources/roll-pipeline.ts, as the House's) with the Senate's parser and SQL: it fetches its vote with
 * `redirect: 'manual'` (a missing vote is a 301 to an HTML page), archives it, skips it if unchanged (rule 2), parses it
 * outside any transaction, and writes a batch of votes in one transaction: roll_calls upserted, ids read back by
 * natural key, each vote's member rows upserted in one statement (members matched by `lis_member_id`), unlisted
 * members pruned, party totals replaced, the in-item count assertion, ops.source_files, succeedMany.
 */
import type { UpsertWorkItem } from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { sessionScopeEmptyIsOk } from '../assert';
import { emptyIsOk, sessionsToPlan } from '../calendar';
import { checks } from '../fetch';
import type { Deps, KindHandler } from '../lanes';
import { parseSenateMenu, parseSenateVote, SenateParseError, type SenateMenu, type SenateVote } from '../parse/senate-lis';
import { fetchIndex } from '../planner';
import type { AssertCheck, PhaseDef, Registry } from '../registry';
import { putManifest, RunFailure } from '../runs';
import { listed } from './legislators-parse';
import {
  armState,
  RECHECK_DAYS,
  rollHandler,
  RollDataError,
  rollVersion,
  runCongresses,
  type Loaded,
  type RollChamber,
  type RollConfig,
  type RollPayload,
} from './roll-pipeline';

export const LIS_BASE_URL = 'https://www.senate.gov/legislative/LIS/';

/**
 * Bump when the mapping changes. The planner then re-arms every vote whose applied parser version differs, forced
 * from its archived bytes (no upstream request; Architecture › Skip rules, rule 3).
 */
export const PARSER_VERSION = 1;
/** Attempts per vote (transient fetch failures, a 301 for a listed vote). An unknown member dead-letters at once. */
export const SENATE_MAX_ATTEMPTS = 10;
/** Votes per batch (the roll pipeline's). */
export { ROLL_BATCH as SENATE_BATCH } from './roll-pipeline';
/** A vote is about 30 KB; a body past this is not a vote (and is never buffered further). */
export const VOTE_MAX_BYTES = 2 * 1024 * 1024;
/** A menu is about 190 KB for 300 votes; a body past this is not a menu. */
export const MENU_MAX_BYTES = 8 * 1024 * 1024;

/**
 * `kind` 'vote.senate' (tests use `it.<uuid>`); `source` 'senate.lis', the vote files' ops.source_files.source (the
 * manifests use `{source}.votes`); `bucket` 'senate.gov' (tests pass null); `group` and `phase` 'congress', 'votes';
 * `parserVersion` PARSER_VERSION and `parse` parseSenateVote unless a test says otherwise.
 */
export interface SenateConfig extends RollConfig<SenateVote> {
  /** ops.source_files.source of the vote menus (the index, read back from R2 on a 304). */
  menuSource: string;
}

export const SENATE: SenateConfig = {
  kind: 'vote.senate',
  source: 'senate.lis',
  menuSource: 'senate.lis.menu',
  bucket: 'senate.gov',
  group: 'congress',
  phase: 'votes',
};

const parserVersionOf = (cfg: SenateConfig): number => cfg.parserVersion ?? PARSER_VERSION;

/** What a vote.senate item is armed with. `force` and `sha256` are also what IngestAdmin reparse merges in. */
export type SenatePayload = RollPayload;

export interface VoteId {
  congress: number;
  session: 1 | 2;
  vote: number;
}

/** The item's natural key, the manifest's key and ops.source_files' natural key. */
export const voteKey = ({ congress, session, vote }: VoteId): string => `senate/${congress}/${session}/${vote}`;

export function parseVoteKey(key: string): VoteId | null {
  const m = /^senate\/(\d+)\/([12])\/(\d+)$/.exec(key);
  return m ? { congress: Number(m[1]), session: Number(m[2]) as 1 | 2, vote: Number(m[3]) } : null;
}

export const voteUrl = ({ congress, session, vote }: VoteId): string =>
  `${LIS_BASE_URL}roll_call_votes/vote${congress}${session}/vote_${congress}_${session}_${String(vote).padStart(5, '0')}.xml`;

export const menuUrl = (congress: number, session: 1 | 2): string =>
  `${LIS_BASE_URL}roll_call_lists/vote_menu_${congress}_${session}.xml`;

// ---------------------------------------------------------------------------------------------------------------
// Manifests and assertions

/** The manifest source and scope of a session: `{source}.votes`, `senate/{c}/{s}`. */
export function senateManifest(cfg: Pick<SenateConfig, 'source'>, congress: number, session: 1 | 2) {
  return { source: `${cfg.source}.votes`, scope: `senate/${congress}/${session}` };
}

const VOTE_BY_KEY = `voting.roll_calls r WHERE r.chamber = 'senate' AND r.congress = split_part(k, '/', 2)::int
                      AND r.session = split_part(k, '/', 3)::int AND r.roll_call_number = split_part(k, '/', 4)::int`;

/**
 * Every menu vote is stored, and every one has a vote type (a question the map doesn't know leaves the code NULL).
 * An empty session passes only while emptyIsOk allows it.
 */
export function senateChecks(cfg: Pick<SenateConfig, 'source'>): AssertCheck[] {
  const source = `${cfg.source}.votes`;
  return [
    { name: source, source, keyQuery: `SELECT 1 FROM ${VOTE_BY_KEY}`, emptyIsOk: sessionScopeEmptyIsOk },
    {
      name: `${cfg.source}.unmapped_vote_types`,
      source,
      keyQuery: `SELECT 1 FROM ${VOTE_BY_KEY} AND r.vote_type_code IS NOT NULL`,
      emptyIsOk: sessionScopeEmptyIsOk,
    },
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// The enqueue step: menu, arm, manifest (planner / finalizer, outside any transaction)

/**
 * A session's menu, fetched conditionally (on a 304, the stored body from R2), or null for "zero so far": a 301 while
 * emptyIsOk allows it. A 301 after the session's window, a menu that can't be read, or one for another session fails
 * the run: the menu is the manifest, so there is nothing to plan from. A refused menu never becomes the stored one
 * (fetchIndex parses before it moves the current pointer), so the next run asks again with the last good validators.
 */
export async function loadMenu(
  deps: Deps,
  c: Client,
  cfg: SenateConfig,
  runId: string,
  congress: number,
  session: 1 | 2
): Promise<{ menu: SenateMenu; sha256: string } | null> {
  const url = menuUrl(congress, session);
  const parse = (bytes: Uint8Array): SenateMenu => {
    let menu: SenateMenu;
    try {
      menu = parseSenateMenu(bytes);
    } catch (e) {
      if (!(e instanceof SenateParseError)) throw e;
      throw new RunFailure(`vote_menu_${congress}_${session}.xml: ${e.message}`);
    }
    if (menu.congress !== congress || menu.session !== session) {
      throw new RunFailure(`vote_menu_${congress}_${session}.xml lists congress ${menu.congress} session ${menu.session}`);
    }
    return menu;
  };
  const index = await fetchIndex(deps, c, {
    url, bucket: cfg.bucket, kind: cfg.kind, source: cfg.menuSource, naturalKey: `senate/${congress}/${session}`, runId,
    check: checks.senate, maxBytes: MENU_MAX_BYTES,
  }, parse);
  if (index.status === 'missing') {
    if (emptyIsOk(congress, session, deps.now())) {
      deps.log.warn('senate_menu_zero_so_far', { congress, session });
      return null;
    }
    throw new RunFailure(
      `vote_menu_${congress}_${session}.xml answered 301 (no menu) after the session's empty-is-OK window closed`
    );
  }
  return { menu: index.parsed, sha256: index.sha256 };
}

/**
 * Arm the menu's votes per rollVersion (the House's re-check policy): a vote the menu dates within RECHECK_DAYS of
 * `today`, dead or not, and on `weekly` (a Sunday in the session's year) every vote of the session, gets a new
 * version each day. The menu dates every listed vote, so a dead vote is re-armed like the others.
 */
async function armSession(
  c: Client,
  upsertWork: (kind: string, items: UpsertWorkItem[], options: { maxAttempts: number }) => Promise<unknown>,
  cfg: SenateConfig,
  keys: { key: string; voteDate: string }[],
  today: string,
  weekly: boolean
): Promise<void> {
  if (keys.length === 0) return;
  const { armed, applied } = await armState(c, cfg, keys.map((k) => k.key));
  const since = new Date(Date.parse(`${today}T00:00:00Z`) - RECHECK_DAYS * 86_400_000).toISOString().slice(0, 10);
  const items: UpsertWorkItem[] = keys.map(({ key, voteDate }) => {
    const { version, payload } = rollVersion(
      parserVersionOf(cfg), armed.get(key) ?? null, applied.get(key) ?? null, weekly || voteDate >= since ? today : null
    );
    return { naturalKey: key, version, payload: { ...payload } };
  });
  await upsertWork(cfg.kind, items, { maxAttempts: SENATE_MAX_ATTEMPTS });
}

/**
 * The votes phase's Senate enqueue: per configured congress and planned session, read the menu, arm its votes and
 * record the manifest `senate/{c}/{s}/{n}` (from the stored body on a 304, so every run has one). A session with no
 * menu yet records an empty manifest, which passes while emptyIsOk allows.
 */
export function senateEnqueue(cfg: SenateConfig): NonNullable<PhaseDef['enqueue']> {
  return async (c, run, ctx) => {
    const now = ctx.deps.now();
    const today = now.toISOString().slice(0, 10);
    const sunday = now.getUTCDay() === 0;
    for (const congress of runCongresses(run)) {
      for (const session of sessionsToPlan(congress, now)) {
        const loaded = await loadMenu(ctx.deps, c, cfg, run.run_id, congress, session);
        const keys = (loaded?.menu.votes ?? []).map((v) => ({
          key: voteKey({ congress, session, vote: v.voteNumber }), voteDate: v.voteDate,
        }));
        // The whole current session (its year is the run's year) is re-checked on Sundays.
        const weekly = sunday && loaded?.menu.congressYear === now.getUTCFullYear();
        await armSession(c, ctx.upsertWork, cfg, keys, today, weekly);
        await putManifest(c, ctx.deps, {
          runId: run.run_id, ...senateManifest(cfg, congress, session), keys: keys.map((k) => k.key),
          rawSha256: loaded?.sha256 ?? null,
        });
      }
    }
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The item (lanes 1–4): the shared roll pipeline (sources/roll-pipeline.ts) with the Senate's parser, members and SQL

type SenateLoaded = Loaded<VoteId, SenateVote>;

/**
 * One vote the database can't take as it is (see RollDataError): it names a member who isn't loaded (or an
 * lis_member_id two members hold), the database refused its data, or the in-item count assertion failed.
 */
export class SenateDataError extends RollDataError {
  constructor(loaded: SenateLoaded, message: string) {
    super(loaded, message);
    this.name = 'SenateDataError';
  }
}

/** A vote the menu lists answered the 301 of a missing vote: transient (the menu can run ahead of the file). */
export class SenateVoteMissingError extends Error {
  constructor(url: string) {
    super(`${url} answered 301 (not available), though the menu lists it`);
    this.name = 'SenateVoteMissingError';
  }
}

const upsertRollCallsSql = `
  INSERT INTO voting.roll_calls (
    congress, chamber, session, roll_call_number, vote_date, vote_time, vote_question, vote_result,
    yea_total, nay_total, present_total, not_voting_total, document_ref, majority_requirement, source_url, src_sha256)
  SELECT t.congress, 'senate', t.session, t.vote, t.vote_date, t.vote_time, t.question, t.result,
         t.yea, t.nay, t.present, t.absent, t.document_ref, t.majority, t.url, t.sha256
    FROM UNNEST($1::int[], $2::int[], $3::int[], $4::date[], $5::time[], $6::text[], $7::text[],
                $8::int[], $9::int[], $10::int[], $11::int[], $12::text[], $13::text[], $14::text[], $15::text[])
      AS t(congress, session, vote, vote_date, vote_time, question, result, yea, nay, present, absent,
           document_ref, majority, url, sha256)
  ON CONFLICT (congress, chamber, session, roll_call_number) DO UPDATE SET
    vote_date = EXCLUDED.vote_date, vote_time = EXCLUDED.vote_time, vote_question = EXCLUDED.vote_question,
    vote_result = EXCLUDED.vote_result, yea_total = EXCLUDED.yea_total, nay_total = EXCLUDED.nay_total,
    present_total = EXCLUDED.present_total, not_voting_total = EXCLUDED.not_voting_total,
    document_ref = EXCLUDED.document_ref, majority_requirement = EXCLUDED.majority_requirement,
    source_url = EXCLUDED.source_url, src_sha256 = EXCLUDED.src_sha256, updated_at = NOW(),
    -- What the link phase reads changed: never keep the old code; the link sets it again.
    vote_type_code = CASE WHEN (voting.roll_calls.vote_question, voting.roll_calls.document_ref)
                               IS DISTINCT FROM (EXCLUDED.vote_question, EXCLUDED.document_ref)
                          THEN NULL ELSE voting.roll_calls.vote_type_code END
  -- src_sha256 isn't compared: a vote whose data didn't change keeps the (older) file it was last written from.
  WHERE (voting.roll_calls.vote_date, voting.roll_calls.vote_time, voting.roll_calls.vote_question,
         voting.roll_calls.vote_result, voting.roll_calls.yea_total, voting.roll_calls.nay_total,
         voting.roll_calls.present_total, voting.roll_calls.not_voting_total, voting.roll_calls.document_ref,
         voting.roll_calls.majority_requirement, voting.roll_calls.source_url)
        IS DISTINCT FROM
        (EXCLUDED.vote_date, EXCLUDED.vote_time, EXCLUDED.vote_question, EXCLUDED.vote_result, EXCLUDED.yea_total,
         EXCLUDED.nay_total, EXCLUDED.present_total, EXCLUDED.not_voting_total, EXCLUDED.document_ref,
         EXCLUDED.majority_requirement, EXCLUDED.source_url)`;

/** One vote's member rows in one statement, and how many of its lis_member_ids aren't loaded. */
export const upsertSenateVotesSql = `
  WITH v AS (
    SELECT * FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[]) AS t(lis, position, position_raw, party)
  ), unmatched AS (
    SELECT count(*) AS n FROM v LEFT JOIN members.members m ON m.lis_member_id = v.lis WHERE m.id IS NULL
  ), ins AS (
    INSERT INTO voting.votes (roll_call_id, member_id, position, position_raw, party_at_vote, vote_date)
    SELECT $1, m.id, v.position, v.position_raw, v.party, $6 FROM v JOIN members.members m ON m.lis_member_id = v.lis
    ON CONFLICT (roll_call_id, member_id) DO UPDATE
      SET position = EXCLUDED.position, position_raw = EXCLUDED.position_raw, party_at_vote = EXCLUDED.party_at_vote,
          vote_date = EXCLUDED.vote_date
      WHERE (voting.votes.position, voting.votes.position_raw, voting.votes.party_at_vote, voting.votes.vote_date)
            IS DISTINCT FROM (EXCLUDED.position, EXCLUDED.position_raw, EXCLUDED.party_at_vote, EXCLUDED.vote_date)
    RETURNING 1
  )
  SELECT (SELECT n FROM unmatched)::int AS unmatched, (SELECT count(*) FROM ins)::int AS written`;

const pruneVotesSql = `
  DELETE FROM voting.votes WHERE roll_call_id = $1 AND member_id NOT IN (
    SELECT m.id FROM UNNEST($2::text[]) l JOIN members.members m ON m.lis_member_id = l)`;

/**
 * Party totals from the stored rows. Guilty counts as yea and Not Guilty as nay, as the XML's own `<count>` block
 * counts them on an article of impeachment (yeas = guilty).
 */
const partyTotalsSql = `
  INSERT INTO voting.roll_call_party_totals (roll_call_id, party, yea, nay, present, not_voting, other)
  SELECT roll_call_id, party_at_vote,
         count(*) FILTER (WHERE position IN ('Yea', 'Guilty')), count(*) FILTER (WHERE position IN ('Nay', 'Not Guilty')),
         count(*) FILTER (WHERE position = 'Present'), count(*) FILTER (WHERE position = 'Not Voting'),
         count(*) FILTER (WHERE position NOT IN ('Yea', 'Nay', 'Present', 'Not Voting', 'Guilty', 'Not Guilty'))
    FROM voting.votes WHERE roll_call_id = $1 GROUP BY roll_call_id, party_at_vote
  ON CONFLICT (roll_call_id, party) DO UPDATE
    SET yea = EXCLUDED.yea, nay = EXCLUDED.nay, present = EXCLUDED.present, not_voting = EXCLUDED.not_voting,
        other = EXCLUDED.other
    WHERE (voting.roll_call_party_totals.yea, voting.roll_call_party_totals.nay, voting.roll_call_party_totals.present,
           voting.roll_call_party_totals.not_voting, voting.roll_call_party_totals.other)
          IS DISTINCT FROM (EXCLUDED.yea, EXCLUDED.nay, EXCLUDED.present, EXCLUDED.not_voting, EXCLUDED.other)`;

interface SenateMembers {
  unknown: Set<string>;
  ambiguous: Set<string>;
}

/**
 * The lis_member_ids among these that no member holds, and those more than one member holds (members.members has no
 * unique constraint on it; one XML member must be one row). One query, before BEGIN.
 */
async function unmatchedMembers(c: Client, lis: string[]): Promise<SenateMembers> {
  const { rows } = await c.query<{ l: string; n: number }>(
    `SELECT l, count(m.id)::int AS n FROM UNNEST($1::text[]) l LEFT JOIN members.members m ON m.lis_member_id = l
      GROUP BY l HAVING count(m.id) <> 1`,
    [[...new Set(lis)]]
  );
  return {
    unknown: new Set(rows.filter((r) => r.n === 0).map((r) => r.l)),
    ambiguous: new Set(rows.filter((r) => r.n > 1).map((r) => r.l)),
  };
}

/** Why a vote can't be written for its members, or null. */
function memberProblem(l: SenateLoaded, m: SenateMembers, suffix: string): string | null {
  const lis = [...new Set(l.doc.votes.map((v) => v.lis))];
  const unknown = lis.filter((x) => m.unknown.has(x)).sort();
  const ambiguous = lis.filter((x) => m.ambiguous.has(x)).sort();
  const parts = [
    ...(unknown.length ? [`unknown lis_member_ids ${listed(unknown)}`] : []),
    ...(ambiguous.length ? [`lis_member_ids held by more than one member ${listed(ambiguous)}`] : []),
  ];
  return parts.length ? `${voteKey(l.id)}: ${parts.join('; ')}${suffix}` : null;
}

/**
 * The Senate's part of the roll pipeline: fetched with checks.senate (redirect 'manual', so a missing vote is its 301,
 * a transient SenateVoteMissingError), its ETag kept; members by lis_member_id (an unknown one, or one two members
 * hold, dead-letters the vote); the XML's congress, session and number must be the key's.
 */
const SENATE_CHAMBER: RollChamber<VoteId, SenateVote, SenateMembers> = {
  chamber: 'senate',
  unit: 'votes',
  noun: 'vote',
  keyLabel: 'Senate vote',
  parserVersion: PARSER_VERSION,
  parse: parseSenateVote,
  ParseError: SenateParseError,
  dataError: (l, message) => new SenateDataError(l, message),
  parseKey: parseVoteKey,
  key: voteKey,
  rowKey: (congress, session, vote) => voteKey({ congress, session, vote }),
  idColumns: (id) => [id.congress, id.session, id.vote],
  url: voteUrl,
  check: checks.senate,
  maxBytes: VOTE_MAX_BYTES,
  missing: (url) => new SenateVoteMissingError(url),
  validators: true,
  mismatch: (id, vote, url) =>
    vote.congress === id.congress && vote.session === id.session && vote.voteNumber === id.vote
      ? null
      : `${url} holds congress ${vote.congress} session ${vote.session} vote ${vote.voteNumber}, not ${voteKey(id)}`,
  memberIds: (vote) => vote.votes.map((v) => v.lis),
  members: unmatchedMembers,
  memberProblem,
  unmatchedFallback: (l, unmatched) => `${voteKey(l.id)}: ${unmatched} lis_member_ids unmatched at write time`,
  recordDeadVoteDate: false,
  upsertRollCallsSql,
  rollCallParams: (votes) => {
    const col = <T>(f: (l: SenateLoaded) => T) => votes.map(f);
    return [
      col((l) => l.id.congress), col((l) => l.id.session), col((l) => l.id.vote), col((l) => l.doc.voteDate),
      col((l) => l.doc.voteTime), col((l) => l.doc.voteQuestion), col((l) => l.doc.voteResult),
      col((l) => l.doc.totals.yea), col((l) => l.doc.totals.nay), col((l) => l.doc.totals.present),
      col((l) => l.doc.totals.absent), col((l) => l.doc.documentRef), col((l) => l.doc.majorityRequirement),
      col((l) => l.url), col((l) => l.sha256),
    ];
  },
  upsertVotesSql: upsertSenateVotesSql,
  pruneVotesSql,
  partyTotalsSql,
  // The in-item assertion: stored rows = <member> elements = the <count> block's sum. Never 100: a vote can have 99.
  elements: (vote) => vote.members,
  elementsLabel: 'member elements',
  sumLabel: 'count sum',
};

/** vote.senate: a batch of votes, written in one transaction. */
export function senateHandler(cfg: SenateConfig): KindHandler {
  return rollHandler(cfg, SENATE_CHAMBER);
}

/** The kind and its two checks. The group's votes phase takes `senateEnqueue(cfg)` as (part of) its enqueue. */
export function registerSenate(registry: Registry, cfg: SenateConfig): void {
  registry.registerKind(senateHandler(cfg));
  for (const check of senateChecks(cfg)) registry.registerCheck(cfg.group, check);
}
