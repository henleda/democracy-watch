/**
 * Senate roll calls from LIS. The index is each session's vote menu
 * (`https://www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_{c}_{s}.xml`): the votes phase's enqueue fetches
 * it with a conditional GET (a 304 reads the stored body back from R2), records the manifest `senate/{c}/{s}/{n}` of
 * its vote numbers and arms one `vote.senate` item per vote. An item fetches its vote with `redirect: 'manual'` (a
 * missing vote is a 301 to an HTML page), archives it, skips it if unchanged (rule 2), parses it outside any
 * transaction, and writes a batch of votes in one transaction exactly as the House does (sources/house.ts): roll_calls
 * upserted, ids read back by natural key, each vote's member rows upserted in one statement (members matched by
 * `lis_member_id`), unlisted members pruned, party totals replaced, the in-item count assertion, ops.source_files,
 * succeedMany.
 */
import { defer, fail, failPermanent, succeedMany, type UpsertWorkItem, type WorkItem } from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { archiveBytes, readArchived, updateSourceFile } from '../archive';
import { sessionScopeEmptyIsOk } from '../assert';
import { emptyIsOk, sessionsToPlan } from '../calendar';
import { inTransaction } from '../db';
import { checks, fetchSource, RangeNotHonouredError, ResponseTooLargeError } from '../fetch';
import type { Deps, KindHandler } from '../lanes';
import { parseSenateMenu, parseSenateVote, SenateParseError, type SenateMenu, type SenateVote } from '../parse/senate-lis';
import { fetchIndex } from '../planner';
import type { AssertCheck, PhaseDef, Registry } from '../registry';
import { putManifest, RunFailure } from '../runs';
import {
  dataRefusal,
  FETCH_DEADLINE_PASSED,
  RECHECK_DAYS,
  ROLL_FETCH_MIN_MS,
  rollVersion,
  runCongresses,
  type ArmedItem,
} from './house';
import { listed } from './legislators-parse';

export const LIS_BASE_URL = 'https://www.senate.gov/legislative/LIS/';

/**
 * Bump when the mapping changes. The planner then re-arms every vote whose applied parser version differs, forced
 * from its archived bytes (no upstream request; Architecture › Skip rules, rule 3).
 */
export const PARSER_VERSION = 1;
/** Attempts per vote (transient fetch failures, a 301 for a listed vote). An unknown member dead-letters at once. */
export const SENATE_MAX_ATTEMPTS = 10;
/** Votes per batch. */
export const SENATE_BATCH = 10;
/** One vote's fetch, retries included (as the House's per-roll budget). */
const VOTE_FETCH_BUDGET_MS = 60_000;
/** The item lease. */
const SENATE_LEASE_SECONDS = 720;
/** What a batch keeps of its item lease for its writes after its last fetch. */
const WRITE_RESERVE_MS = 120_000;
/** A vote is about 30 KB; a body past this is not a vote (and is never buffered further). */
export const VOTE_MAX_BYTES = 2 * 1024 * 1024;
/** A menu is about 190 KB for 300 votes; a body past this is not a menu. */
export const MENU_MAX_BYTES = 8 * 1024 * 1024;

export interface SenateConfig {
  /** 'vote.senate'; tests use `it.<uuid>`. */
  kind: string;
  /** ops.source_files.source of the vote files ('senate.lis'); the manifests use `{source}.votes`. */
  source: string;
  /** ops.source_files.source of the vote menus (the index, read back from R2 on a 304). */
  menuSource: string;
  /** Rate-limit bucket ('senate.gov'); tests pass null. */
  bucket: string | null;
  /** The group and phase whose enqueue arms the items: 'congress', 'votes'. */
  group: string;
  phase: string;
  /** The parser version the items are armed and written with; PARSER_VERSION unless a test bumps it. */
  parserVersion?: number;
  /** Default parseSenateVote; a test can alter what the parser returns. */
  parse?: (bytes: Uint8Array) => SenateVote;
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
export interface SenatePayload {
  force?: boolean;
  sha256?: string;
}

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
  const naturalKeys = keys.map((k) => k.key);
  const { rows: armedRows } = await c.query<{ natural_key: string } & ArmedItem>(
    'SELECT natural_key, version, status, payload FROM ops.work_items WHERE kind = $1 AND natural_key = ANY($2::text[])',
    [cfg.kind, naturalKeys]
  );
  const { rows: appliedRows } = await c.query<{ natural_key: string; current_sha256: string; parser_version: number }>(
    `SELECT natural_key, current_sha256, parser_version FROM ops.source_files
      WHERE source = $1 AND natural_key = ANY($2::text[]) AND current_sha256 IS NOT NULL`,
    [cfg.source, naturalKeys]
  );
  const armed = new Map(armedRows.map((r) => [r.natural_key, r]));
  const applied = new Map(appliedRows.map((r) => [r.natural_key, { sha256: r.current_sha256, parserVersion: r.parser_version }]));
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
// The item (lanes 1–4)

/** A vote fetched (or read back), parsed and matched to its item. */
interface Loaded {
  item: WorkItem;
  id: VoteId;
  url: string;
  sha256: string;
  /** The ETag (or Last-Modified) it was served with; null when read back from R2. */
  upstreamVersion: string | null;
  vote: SenateVote;
}

/**
 * One vote the database can't take as it is: it names a member who isn't loaded (or an lis_member_id two members
 * hold), the database refused its data (SQLSTATE class 22 or 23), or the in-item count assertion failed. The item
 * dead-letters at once; the batch is rolled back and re-run without it.
 */
export class SenateDataError extends Error {
  constructor(
    public readonly loaded: Loaded,
    message: string
  ) {
    super(message);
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

/** RETURNING gives nothing for an unchanged row, so the ids are read back by natural key (a batch can mix congresses). */
const voteIdsSql = `
  SELECT id, congress, session, roll_call_number FROM voting.roll_calls
   WHERE chamber = 'senate'
     AND (congress, session, roll_call_number) IN (SELECT * FROM UNNEST($1::int[], $2::int[], $3::int[]))`;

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
    FROM voting.votes WHERE roll_call_id = $1 GROUP BY roll_call_id, party_at_vote`;

/**
 * The lis_member_ids among these that no member holds, and those more than one member holds (members.members has no
 * unique constraint on it; one XML member must be one row). One query, before BEGIN.
 */
async function unmatchedMembers(c: Client, lis: string[]): Promise<{ unknown: Set<string>; ambiguous: Set<string> }> {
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
function memberProblem(l: Loaded, m: { unknown: Set<string>; ambiguous: Set<string> }, suffix = ''): string | null {
  const lis = [...new Set(l.vote.votes.map((v) => v.lis))];
  const unknown = lis.filter((x) => m.unknown.has(x)).sort();
  const ambiguous = lis.filter((x) => m.ambiguous.has(x)).sort();
  const parts = [
    ...(unknown.length ? [`unknown lis_member_ids ${listed(unknown)}`] : []),
    ...(ambiguous.length ? [`lis_member_ids held by more than one member ${listed(ambiguous)}`] : []),
  ];
  return parts.length ? `${voteKey(l.id)}: ${parts.join('; ')}${suffix}` : null;
}

function refusal(l: Loaded, pg: { code: string; message: string; constraint?: string }): SenateDataError {
  return new SenateDataError(
    l, `vote ${voteKey(l.id)}: SQLSTATE ${pg.code}${pg.constraint ? `, constraint ${pg.constraint}` : ''}: ${pg.message}`
  );
}

/** One vote's statements after its roll_calls row; SenateDataError for anything that is this vote's fault. */
async function writeVote(c: Client, cfg: SenateConfig, l: Loaded, rollCallId: string): Promise<void> {
  const { vote } = l;
  try {
    const lis = vote.votes.map((v) => v.lis);
    const { rows: [{ unmatched }] } = await c.query<{ unmatched: number; written: number }>(upsertSenateVotesSql, [
      rollCallId, lis, vote.votes.map((v) => v.position), vote.votes.map((v) => v.positionRaw),
      vote.votes.map((v) => v.party), vote.voteDate,
    ]);
    if (unmatched > 0) {
      // A race with the pre-check (a member deleted since): name them. The transaction is rolled back after this.
      const problem = memberProblem(l, await unmatchedMembers(c, lis), ' at write time');
      throw new SenateDataError(l, problem ?? `${voteKey(l.id)}: ${unmatched} lis_member_ids unmatched at write time`);
    }
    await c.query(pruneVotesSql, [rollCallId, lis]);
    await c.query('DELETE FROM voting.roll_call_party_totals WHERE roll_call_id = $1', [rollCallId]);
    await c.query(partyTotalsSql, [rollCallId]);
    // The in-item assertion: stored rows = <member> elements = the <count> block's sum. Never 100: a vote can have 99.
    const { rows: [{ n }] } = await c.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM voting.votes WHERE roll_call_id = $1',
      [rollCallId]
    );
    if (n !== vote.members || n !== vote.totals.sum) {
      throw new SenateDataError(
        l, `vote ${voteKey(l.id)}: ${n} votes stored, ${vote.members} member elements, count sum ${vote.totals.sum}`
      );
    }
    await updateSourceFile(c, {
      source: cfg.source, naturalKey: voteKey(l.id), sha256: l.sha256, upstreamVersion: l.upstreamVersion,
      parserVersion: parserVersionOf(cfg),
    });
  } catch (e) {
    if (e instanceof SenateDataError) throw e;
    const pg = dataRefusal(e);
    if (pg) throw refusal(l, pg);
    throw e;
  }
}

async function upsertRollCalls(c: Client, votes: Loaded[]): Promise<void> {
  const col = <T>(f: (l: Loaded) => T) => votes.map(f);
  await c.query(upsertRollCallsSql, [
    col((l) => l.id.congress), col((l) => l.id.session), col((l) => l.id.vote), col((l) => l.vote.voteDate),
    col((l) => l.vote.voteTime), col((l) => l.vote.voteQuestion), col((l) => l.vote.voteResult),
    col((l) => l.vote.totals.yea), col((l) => l.vote.totals.nay), col((l) => l.vote.totals.present),
    col((l) => l.vote.totals.absent), col((l) => l.vote.documentRef), col((l) => l.vote.majorityRequirement),
    col((l) => l.url), col((l) => l.sha256),
  ]);
}

/**
 * The batch's roll_calls in one statement; a class 22/23 refusal is rolled back to a savepoint and the votes are
 * written one by one, each in its own savepoint, so the refusal is pinned on one vote (as the House does).
 */
async function upsertRollCallsIsolating(c: Client, deps: Deps, batch: Loaded[]): Promise<void> {
  await c.query('SAVEPOINT senate_roll_calls');
  try {
    await upsertRollCalls(c, batch);
    await c.query('RELEASE SAVEPOINT senate_roll_calls');
    return;
  } catch (e) {
    const pg = dataRefusal(e);
    if (!pg) throw e;
    await c.query('ROLLBACK TO SAVEPOINT senate_roll_calls');
    deps.log.warn('senate_batch_refused', { votes: batch.length, sqlstate: pg.code });
  }
  for (const l of batch) {
    await c.query('SAVEPOINT senate_roll_call');
    try {
      await upsertRollCalls(c, [l]);
    } catch (e) {
      const pg = dataRefusal(e);
      if (pg) throw refusal(l, pg);
      throw e;
    }
    await c.query('RELEASE SAVEPOINT senate_roll_call');
  }
}

/** The batch's writes, inside its transaction: roll_calls, ids, then each vote; succeedMany fenced. */
async function writeBatch(c: Client, deps: Deps, cfg: SenateConfig, batch: Loaded[]): Promise<void> {
  const col = <T>(f: (l: Loaded) => T) => batch.map(f);
  await upsertRollCallsIsolating(c, deps, batch);
  deps.faultPoint();
  const { rows } = await c.query<{ id: string; congress: number; session: number; roll_call_number: number }>(voteIdsSql, [
    col((l) => l.id.congress), col((l) => l.id.session), col((l) => l.id.vote),
  ]);
  const ids = new Map(rows.map((r) => [voteKey({ congress: r.congress, session: r.session as 1 | 2, vote: r.roll_call_number }), r.id]));
  for (const l of batch) {
    const id = ids.get(voteKey(l.id));
    if (!id) throw new Error(`senate: roll_calls has no row for ${voteKey(l.id)} after the upsert`);
    await writeVote(c, cfg, l, id);
  }
  const done = await succeedMany(c, col((l) => l.item.id), deps.workerId);
  if (done !== batch.length) throw new Error(`lost the lease on ${batch.length - done} of ${batch.length} ${cfg.kind} items`);
}

/**
 * Fetch (or, forced, read back from R2), archive, skip-if-unchanged, parse and match one item; null when the item was
 * failed, deferred or dead-lettered here, or (pushed onto `skipped`) its bytes are already applied. As the House's
 * load: a vote that would be fetched with less than ROLL_FETCH_MIN_MS before `deadline` is deferred, its attempt
 * given back.
 */
async function load(
  cfg: SenateConfig,
  item: WorkItem,
  c: Client,
  deps: Deps,
  skipped: WorkItem[],
  deadline: number
): Promise<Loaded | null> {
  const permanent = (message: string) =>
    failPermanent(c, item.id, deps.workerId, new SenateParseError(message), { log: deps.log });
  const id = parseVoteKey(item.natural_key);
  if (!id) {
    await permanent(`not a Senate vote key: ${item.natural_key}`);
    return null;
  }
  const url = voteUrl(id);
  const payload = item.payload as SenatePayload;

  const forced = payload.force === true && typeof payload.sha256 === 'string';
  const left = deadline - deps.now().getTime();
  if (!forced && left < ROLL_FETCH_MIN_MS) {
    await defer(c, item.id, deps.workerId, FETCH_DEADLINE_PASSED, 0, { log: deps.log, refundAttempt: true });
    return null;
  }

  let bytes: Uint8Array;
  let sha256: string;
  let upstreamVersion: string | null = null;
  try {
    if (forced) {
      bytes = await readArchived(deps, c, payload.sha256!);
      sha256 = payload.sha256!;
    } else {
      // checks.senate makes fetchSource use redirect 'manual', so a missing vote is its 301, never the HTML page.
      const res = await fetchSource(deps, c, {
        url, bucket: cfg.bucket, kind: cfg.kind, naturalKey: item.natural_key, runId: item.run_id, check: checks.senate,
        maxBytes: VOTE_MAX_BYTES, retry: { maxTotalMs: Math.min(VOTE_FETCH_BUDGET_MS, left) },
      });
      if (res.status === 'missing') throw new SenateVoteMissingError(url);
      if (res.status !== 'ok') throw new Error(`senate: ${url} answered HTTP ${res.httpStatus}`);
      const etag = res.headers.get('etag');
      const lastModified = res.headers.get('last-modified');
      upstreamVersion = etag ?? lastModified;
      const archived = await archiveBytes(deps, c, {
        bytes: res.bytes!, url, contentType: res.headers.get('content-type'), etag, lastModified,
        source: cfg.source, naturalKey: item.natural_key, parserVersion: parserVersionOf(cfg),
      });
      // Skip rule 2: these bytes are already applied with this parser.
      if (archived.unchanged) {
        skipped.push(item);
        return null;
      }
      bytes = res.bytes!;
      sha256 = archived.sha256;
    }
  } catch (e) {
    // Final: a body past VOTE_MAX_BYTES comes back the same on every retry.
    if (e instanceof ResponseTooLargeError || e instanceof RangeNotHonouredError) {
      await failPermanent(c, item.id, deps.workerId, e, { log: deps.log });
      return null;
    }
    // Transient (a 301 for a listed vote, a challenge page on every attempt, the network, R2): this item alone is
    // retried later. fail() logs it (work_item_failed, with the error's class).
    await fail(c, item.id, deps.workerId, e, { log: deps.log });
    return null;
  }

  let vote: SenateVote;
  try {
    vote = (cfg.parse ?? parseSenateVote)(bytes);
  } catch (e) {
    if (!(e instanceof SenateParseError)) throw e;
    await permanent(`${item.natural_key}: ${e.message}`);
    return null;
  }
  // The XML says which vote this is; the URL's congress, session and number must agree.
  if (vote.congress !== id.congress || vote.session !== id.session || vote.voteNumber !== id.vote) {
    await permanent(
      `${url} holds congress ${vote.congress} session ${vote.session} vote ${vote.voteNumber}, not ${voteKey(id)}`
    );
    return null;
  }
  return { item, id, url, sha256, upstreamVersion, vote };
}

async function processBatch(cfg: SenateConfig, items: WorkItem[], c: Client, deps: Deps): Promise<void> {
  // Fetching stops in time for the writes to end inside both the lane's wall budget and the items' lease.
  const deadline = Math.min(
    deps.fetchDeadline ?? Number.POSITIVE_INFINITY,
    deps.now().getTime() + SENATE_LEASE_SECONDS * 1000 - WRITE_RESERVE_MS
  );
  const skipped: WorkItem[] = [];
  const loaded: Loaded[] = [];
  for (const item of items) {
    const l = await load(cfg, item, c, deps, skipped, deadline);
    if (l) loaded.push(l);
  }
  if (skipped.length > 0) {
    await inTransaction(c, async () => {
      const done = await succeedMany(c, skipped.map((i) => i.id), deps.workerId, { skipped: 'unchanged' });
      if (done !== skipped.length) throw new Error(`lost the lease on ${skipped.length - done} skipped ${cfg.kind} items`);
    });
  }

  // A vote naming a member who isn't loaded dead-letters at once (the members phase of this run has succeeded), and
  // so does one naming an lis_member_id two members hold. The run fails naming it; the nightly re-check re-arms it
  // while the menu dates it recent, the Sunday re-check while it is in the current session. The rest proceed.
  const problems = await unmatchedMembers(c, loaded.flatMap((l) => l.vote.votes.map((v) => v.lis)));
  let batch: Loaded[] = [];
  for (const l of loaded) {
    const problem = memberProblem(l, problems);
    if (problem === null) batch.push(l);
    else await failPermanent(c, l.item.id, deps.workerId, new SenateDataError(l, problem), { log: deps.log });
  }

  // One transaction for the batch; a vote the database won't take is taken out and the rest re-run, never a partial
  // roll call.
  while (batch.length > 0) {
    try {
      await inTransaction(c, () => writeBatch(c, deps, cfg, batch));
      return;
    } catch (e) {
      if (!(e instanceof SenateDataError)) throw e;
      batch = batch.filter((l) => l !== e.loaded);
      await failPermanent(c, e.loaded.item.id, deps.workerId, e, { log: deps.log });
    }
  }
}

/** vote.senate: a batch of votes, written in one transaction. */
export function senateHandler(cfg: SenateConfig): KindHandler {
  return {
    kind: cfg.kind,
    group: cfg.group,
    phase: cfg.phase,
    bucket: cfg.bucket,
    batch: SENATE_BATCH,
    leaseSeconds: SENATE_LEASE_SECONDS,
    process: (items, c, deps) => processBatch(cfg, items, c, deps),
  };
}

/** The kind and its two checks. The group's votes phase takes `senateEnqueue(cfg)` as (part of) its enqueue. */
export function registerSenate(registry: Registry, cfg: SenateConfig): void {
  registry.registerKind(senateHandler(cfg));
  for (const check of senateChecks(cfg)) registry.registerCheck(cfg.group, check);
}
