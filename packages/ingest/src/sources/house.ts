/**
 * House roll calls from the Clerk (`https://clerk.house.gov/evs/{year}/roll{NNN}.xml`). The Clerk publishes no index,
 * so the votes phase's enqueue probes: for each configured congress and session it searches upward from the highest
 * roll already loaded with `Range: bytes=0-255` GETs, confirms the end twice, cross-checks the count with
 * Congress.gov, records the manifest `house/{c}/{s}/1..N` and arms one `vote.house` item per roll. An item fetches its
 * roll, archives it, skips it if unchanged (rule 2), parses it outside any transaction, and writes a batch of rolls in
 * one transaction: roll_calls upserted, ids read back by natural key, each roll's votes upserted in one statement,
 * unlisted members pruned, party totals replaced, the in-item count assertion, ops.source_files, succeedMany.
 */
import {
  defer,
  fail,
  failPermanent,
  succeedMany,
  type UpsertWorkItem,
  type WorkItem,
} from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { archiveBytes, readArchived, updateSourceFile } from '../archive';
import { sessionScopeEmptyIsOk } from '../assert';
import { houseYear, sessionsToPlan } from '../calendar';
import { inTransaction } from '../db';
import { checks, fetchSource } from '../fetch';
import type { Deps, KindHandler } from '../lanes';
import { describeError } from '../log';
import { HouseParseError, parseHouseRoll, type HouseRoll } from '../parse/house-clerk';
import type { AssertCheck, PhaseDef, Registry } from '../registry';
import { putManifest, RunFailure, type Run } from '../runs';
import { listed } from './legislators-parse';

export const CLERK_BASE_URL = 'https://clerk.house.gov/evs/';
export const CONGRESS_API_BASE_URL = 'https://api.congress.gov/v3/';

/**
 * Bump when the mapping changes. The planner then re-arms every roll whose applied parser version differs, forced
 * from its archived bytes (no upstream request; Architecture › Skip rules, rule 3).
 */
export const PARSER_VERSION = 1;
/** Vote kinds: an unknown member defers 6 h and counts an attempt, so 10 ≈ 2.5 days (Architecture). */
export const HOUSE_MAX_ATTEMPTS = 10;
export const UNKNOWN_MEMBER_DEFER_SECONDS = 6 * 60 * 60;
/** Rolls voted this many days before the run's date are re-armed on every run (version `…/recheck-{date}`). */
export const RECHECK_DAYS = 14;
/** Rolls per batch. */
export const HOUSE_BATCH = 10;
/**
 * One roll's fetch, retries included: ten of them stay inside the 720 s lease. (fetchSource's per-attempt floor is
 * 30 s, so this still allows two full attempts.)
 */
const ROLL_FETCH_BUDGET_MS = 60_000;
/** A probe that needs more requests than this for one session is broken; the enqueue throws and is retried. */
export const PROBE_MAX_REQUESTS = 64;

export interface HouseConfig {
  /** 'vote.house'; tests use `it.<uuid>`. */
  kind: string;
  /** ops.source_files.source of the roll files ('house.clerk'); the manifests use `{source}.rolls`. */
  source: string;
  /** Rate-limit buckets: the Clerk ('clerk.house.gov') and Congress.gov ('congress.gov'); tests pass null. */
  bucket: string | null;
  apiBucket: string | null;
  /** The group and phase whose enqueue arms the items: 'congress', 'votes'. */
  group: string;
  phase: string;
  /** The parser version the items are armed and written with; PARSER_VERSION unless a test bumps it. */
  parserVersion?: number;
  /** Default parseHouseRoll; a test can alter what the parser returns. */
  parse?: (bytes: Uint8Array) => HouseRoll;
}

export const HOUSE: HouseConfig = {
  kind: 'vote.house',
  source: 'house.clerk',
  bucket: 'clerk.house.gov',
  apiBucket: 'congress.gov',
  group: 'congress',
  phase: 'votes',
};

const parserVersionOf = (cfg: HouseConfig): number => cfg.parserVersion ?? PARSER_VERSION;

/** What a vote.house item is armed with. `force` and `sha256` are also what IngestAdmin reparse merges in. */
export interface HousePayload {
  force?: boolean;
  sha256?: string;
}

export interface RollId {
  congress: number;
  session: 1 | 2;
  roll: number;
}

/** The item's natural key, the manifest's key and ops.source_files' natural key. */
export const rollKey = ({ congress, session, roll }: RollId): string => `house/${congress}/${session}/${roll}`;

export function parseRollKey(key: string): RollId | null {
  const m = /^house\/(\d+)\/([12])\/(\d+)$/.exec(key);
  return m ? { congress: Number(m[1]), session: Number(m[2]) as 1 | 2, roll: Number(m[3]) } : null;
}

/** The Clerk's URL: the year from houseYear (the XML, not the URL, says which congress and session a roll is). */
export const rollUrl = ({ congress, session, roll }: RollId): string =>
  `${CLERK_BASE_URL}${houseYear(congress, session)}/roll${String(roll).padStart(3, '0')}.xml`;

// ---------------------------------------------------------------------------------------------------------------
// Manifests and assertions

/** The manifest source and scope of a session: `{source}.rolls`, `house/{c}/{s}`. */
export function houseManifest(cfg: Pick<HouseConfig, 'source'>, congress: number, session: 1 | 2) {
  return { source: `${cfg.source}.rolls`, scope: `house/${congress}/${session}` };
}

const ROLL_BY_KEY = `voting.roll_calls r WHERE r.chamber = 'house' AND r.congress = split_part(k, '/', 2)::int
                      AND r.session = split_part(k, '/', 3)::int AND r.roll_call_number = split_part(k, '/', 4)::int`;

/**
 * Every manifest roll is stored, and every one has a vote type (the unmapped-vote-types assertion: a question the
 * map doesn't know leaves the code NULL, and the roll is listed as missing here). An empty session passes only while
 * emptyIsOk allows it.
 */
export function houseChecks(cfg: Pick<HouseConfig, 'source'>): AssertCheck[] {
  const source = `${cfg.source}.rolls`;
  return [
    { name: source, source, keyQuery: `SELECT 1 FROM ${ROLL_BY_KEY}`, emptyIsOk: sessionScopeEmptyIsOk },
    {
      name: `${cfg.source}.unmapped_vote_types`,
      source,
      keyQuery: `SELECT 1 FROM ${ROLL_BY_KEY} AND r.vote_type_code IS NOT NULL`,
      emptyIsOk: sessionScopeEmptyIsOk,
    },
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// The enqueue step: probe, cross-check, arm, manifest (planner / finalizer, outside any transaction)

/**
 * The last roll of a session: from `start` (a roll known to exist, or 0), double the step until a miss, binary-search
 * between the last hit and that miss, then confirm the end twice: N exists, N+1 and N+2 don't. A hit is never wrong
 * (the body is a roll); a miss can be transient, so a confirmation that finds a roll resumes the search from it.
 */
export async function probeEnd(start: number, exists: (roll: number) => Promise<boolean>): Promise<number> {
  let known = start;
  for (;;) {
    let step = 1;
    while (await exists(known + step)) {
      known += step;
      step *= 2;
    }
    let miss = known + step;
    while (miss - known > 1) {
      const mid = Math.floor((known + miss) / 2);
      if (await exists(mid)) known = mid;
      else miss = mid;
    }
    if (await exists(known + 1)) {
      known += 1;
      continue;
    }
    if (await exists(known + 2)) {
      known += 2;
      continue;
    }
    return known;
  }
}

/** The highest roll of the session already in voting.roll_calls (0 if none). */
async function highestLoaded(c: Client, congress: number, session: number): Promise<number> {
  const { rows: [row] } = await c.query<{ n: number }>(
    `SELECT COALESCE(max(roll_call_number), 0)::int AS n FROM voting.roll_calls
      WHERE chamber = 'house' AND congress = $1 AND session = $2`,
    [congress, session]
  );
  return row.n;
}

/** Probe one session's last roll with Range GETs through fetchSource (bucket, fetch_log, the probe check). */
export async function probeSession(
  deps: Deps,
  c: Client,
  cfg: HouseConfig,
  runId: string | null,
  congress: number,
  session: 1 | 2
): Promise<number> {
  let requests = 0;
  const exists = async (roll: number): Promise<boolean> => {
    if (++requests > PROBE_MAX_REQUESTS) {
      throw new Error(`house probe ${congress}/${session}: more than ${PROBE_MAX_REQUESTS} requests`);
    }
    const id = { congress, session, roll };
    const res = await fetchSource(deps, c, {
      url: rollUrl(id), bucket: cfg.bucket, kind: cfg.kind, naturalKey: rollKey(id), runId,
      range: { start: 0, end: 255 }, maxBytes: 4096, check: checks.houseProbe,
    });
    return res.status === 'ok';
  };
  const n = await probeEnd(await highestLoaded(c, congress, session), exists);
  deps.log.info('house_probe_done', { congress, session, rolls: n, requests });
  return n;
}

/** The Congress.gov key: a Worker secret (`wrangler secret put CONGRESS_API_KEY`), never DEMO_KEY. */
function congressApiKey(deps: Deps): string {
  const key = (deps.env as { CONGRESS_API_KEY?: string }).CONGRESS_API_KEY;
  if (!key) throw new RunFailure('CONGRESS_API_KEY is not set: the House count cross-check cannot run');
  if (key === 'DEMO_KEY') throw new RunFailure('CONGRESS_API_KEY is DEMO_KEY: never from Workers (Spike S1)');
  return key;
}

/**
 * Cross-check the probe with Congress.gov's count (`house-vote/{c}/{s}?limit=1`, `pagination.count`; the key travels
 * as the X-Api-Key header, never in the URL). A higher count fails the run: the probe stopped early. A lower one is
 * a warning: the API's coverage of the 118th is unverified. A body that isn't JSON (a challenge) is retried by the
 * json check and never read as a count.
 */
export async function crossCheckCount(
  deps: Deps,
  c: Client,
  cfg: HouseConfig,
  runId: string | null,
  congress: number,
  session: 1 | 2,
  probed: number
): Promise<number> {
  const res = await fetchSource(deps, c, {
    url: `${CONGRESS_API_BASE_URL}house-vote/${congress}/${session}?limit=1&format=json`,
    headers: { 'x-api-key': congressApiKey(deps), accept: 'application/json' },
    bucket: cfg.apiBucket, kind: cfg.kind, naturalKey: `house-count/${congress}/${session}`, runId, check: checks.json,
  });
  if (res.status !== 'ok') throw new Error(`house-vote/${congress}/${session} answered HTTP ${res.httpStatus}`);
  const count = (JSON.parse(new TextDecoder().decode(res.bytes)) as { pagination?: { count?: unknown } })?.pagination?.count;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
    throw new Error(`house-vote/${congress}/${session}: no pagination.count in the response`);
  }
  if (count > probed) {
    throw new RunFailure(
      `house ${congress}/${session}: Congress.gov counts ${count} roll calls, the probe found ${probed} (it stopped early)`
    );
  }
  if (count < probed) deps.log.warn('house_count_api_behind', { congress, session, probed, api: count });
  return count;
}

/** A run's pinned congresses. */
function runCongresses(run: Run): number[] {
  const congresses = run.config.congresses;
  if (!Array.isArray(congresses) || congresses.length === 0 || !congresses.every((c) => Number.isInteger(c))) {
    throw new RunFailure(`run ${run.run_id} has no pinned congresses; the House enqueue needs them`);
  }
  return congresses as number[];
}

/** An item as it was armed before this enqueue. */
export interface ArmedItem {
  version: string | null;
  status: string;
  payload: HousePayload;
}

/** What ops.source_files says was applied for a roll. */
export interface AppliedFile {
  sha256: string;
  parserVersion: number;
}

/** The parser version of a `p{N}…` item version, or null for another (a `reparse-…` version). */
const parserOfVersion = (version: string | null): number | null => {
  const m = version === null ? null : /^p(\d+)(?:\/|$)/.exec(version);
  return m ? Number(m[1]) : null;
};

/**
 * One roll's version and payload (the re-check policy). Re-armed:
 * - a recheck: version `p{N}/recheck-{date}`, new each day the roll is due (voted in the last RECHECK_DAYS days, or
 *   in the current session on a Sunday);
 * - a parser bump (the applied parser version differs from N): version `p{N}`, forced from the applied bytes;
 * - never armed: `p{N}`.
 * Otherwise the armed version is kept (nothing is re-armed, whatever it was). A force that hasn't run yet is carried
 * into any re-arm, so an IngestAdmin reparse overtaken by a recheck still happens.
 */
export function rollVersion(
  parserVersion: number,
  armed: ArmedItem | null,
  applied: AppliedFile | null,
  dueOn: string | null
): { version: string; payload: HousePayload } {
  const base = `p${parserVersion}`;
  const stale = applied ? applied.parserVersion !== parserVersion : parserOfVersion(armed?.version ?? null) !== parserVersion;
  const version = dueOn ? `${base}/recheck-${dueOn}` : !armed || stale ? base : armed.version ?? base;
  let payload: HousePayload = {};
  if (armed?.payload.force === true && armed.status !== 'succeeded' && typeof armed.payload.sha256 === 'string') {
    payload = { force: true, sha256: armed.payload.sha256 };
  } else if (applied && applied.parserVersion !== parserVersion) {
    payload = { force: true, sha256: applied.sha256 };
  }
  return { version, payload };
}

/** Arm the session's rolls 1..n per rollVersion; `today` is the run's UTC date. */
async function armSession(
  c: Client,
  upsertWork: (kind: string, items: UpsertWorkItem[], options: { maxAttempts: number }) => Promise<unknown>,
  cfg: HouseConfig,
  congress: number,
  session: 1 | 2,
  n: number,
  today: string,
  weekly: boolean
): Promise<void> {
  if (n === 0) return;
  const keys = Array.from({ length: n }, (_, i) => rollKey({ congress, session, roll: i + 1 }));
  const { rows: armedRows } = await c.query<{ natural_key: string } & ArmedItem>(
    'SELECT natural_key, version, status, payload FROM ops.work_items WHERE kind = $1 AND natural_key = ANY($2::text[])',
    [cfg.kind, keys]
  );
  const { rows: appliedRows } = await c.query<{ natural_key: string; current_sha256: string; parser_version: number }>(
    `SELECT natural_key, current_sha256, parser_version FROM ops.source_files
      WHERE source = $1 AND natural_key = ANY($2::text[]) AND current_sha256 IS NOT NULL`,
    [cfg.source, keys]
  );
  const { rows: recentRows } = await c.query<{ roll_call_number: number }>(
    `SELECT roll_call_number FROM voting.roll_calls
      WHERE chamber = 'house' AND congress = $1 AND session = $2 AND vote_date >= $3::date - $4::int`,
    [congress, session, today, RECHECK_DAYS]
  );
  const armed = new Map(armedRows.map((r) => [r.natural_key, r]));
  const applied = new Map(appliedRows.map((r) => [r.natural_key, { sha256: r.current_sha256, parserVersion: r.parser_version }]));
  const recent = new Set(recentRows.map((r) => rollKey({ congress, session, roll: r.roll_call_number })));
  const items: UpsertWorkItem[] = keys.map((key) => {
    const { version, payload } = rollVersion(
      parserVersionOf(cfg), armed.get(key) ?? null, applied.get(key) ?? null, weekly || recent.has(key) ? today : null
    );
    return { naturalKey: key, version, payload: { ...payload } };
  });
  await upsertWork(cfg.kind, items, { maxAttempts: HOUSE_MAX_ATTEMPTS });
}

/**
 * The votes phase's House enqueue: per configured congress and planned session, probe the last roll, cross-check it
 * with Congress.gov (before anything of the session is armed), arm rolls 1..N and record the manifest
 * `house/{c}/{s}/1..N`. A session with no rolls records an empty manifest, which passes while emptyIsOk allows.
 */
export function houseEnqueue(cfg: HouseConfig): NonNullable<PhaseDef['enqueue']> {
  return async (c, run, ctx) => {
    const now = ctx.deps.now();
    const today = now.toISOString().slice(0, 10);
    const sunday = now.getUTCDay() === 0;
    for (const congress of runCongresses(run)) {
      for (const session of sessionsToPlan(congress, now)) {
        const n = await probeSession(ctx.deps, c, cfg, run.run_id, congress, session);
        await crossCheckCount(ctx.deps, c, cfg, run.run_id, congress, session, n);
        // The whole current session (its year is the run's year) is re-checked on Sundays.
        const weekly = sunday && houseYear(congress, session) === now.getUTCFullYear();
        await armSession(c, ctx.upsertWork, cfg, congress, session, n, today, weekly);
        const keys = Array.from({ length: n }, (_, i) => rollKey({ congress, session, roll: i + 1 }));
        await putManifest(c, ctx.deps, { runId: run.run_id, ...houseManifest(cfg, congress, session), keys, rawSha256: null });
      }
    }
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The item (lanes 1–4)

/** A roll fetched (or read back), parsed and matched to its item. */
interface Loaded {
  item: WorkItem;
  id: RollId;
  url: string;
  sha256: string;
  roll: HouseRoll;
}

/**
 * One roll of a batch the database can't take as it is. `unmatched`: a member unknown at write time (a race with
 * the pre-check): the item is deferred. `refused`: the data itself (SQLSTATE class 22 or 23, or the in-item count
 * assertion): the item dead-letters at once. Either way the batch is rolled back and re-run without it.
 */
export class HouseDataError extends Error {
  constructor(
    public readonly loaded: Loaded,
    public readonly reason: 'unmatched' | 'refused',
    message: string
  ) {
    super(message);
    this.name = 'HouseDataError';
  }
}

/** A pg server error of SQLSTATE class 22 or 23: the data itself was refused. */
function dataRefusal(e: unknown): { code: string; message: string; constraint?: string } | null {
  const code = e instanceof Error ? (e as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^2[23][0-9A-Z]{3}$/.test(code)
    ? (e as unknown as { code: string; message: string; constraint?: string })
    : null;
}

const upsertRollCallsSql = `
  INSERT INTO voting.roll_calls (
    congress, chamber, session, roll_call_number, vote_date, vote_time, vote_question, vote_type, vote_result,
    yea_total, nay_total, present_total, not_voting_total, document_ref, source_url, src_sha256)
  SELECT t.congress, 'house', t.session, t.roll, t.vote_date, t.vote_time, t.question, t.vote_type, t.result,
         t.yea, t.nay, t.present, t.not_voting, t.document_ref, t.url, t.sha256
    FROM UNNEST($1::int[], $2::int[], $3::int[], $4::date[], $5::time[], $6::text[], $7::text[], $8::text[],
                $9::int[], $10::int[], $11::int[], $12::int[], $13::text[], $14::text[], $15::text[])
      AS t(congress, session, roll, vote_date, vote_time, question, vote_type, result, yea, nay, present, not_voting,
           document_ref, url, sha256)
  ON CONFLICT (congress, chamber, session, roll_call_number) DO UPDATE SET
    vote_date = EXCLUDED.vote_date, vote_time = EXCLUDED.vote_time, vote_question = EXCLUDED.vote_question,
    vote_type = EXCLUDED.vote_type, vote_result = EXCLUDED.vote_result, yea_total = EXCLUDED.yea_total,
    nay_total = EXCLUDED.nay_total, present_total = EXCLUDED.present_total,
    not_voting_total = EXCLUDED.not_voting_total, document_ref = EXCLUDED.document_ref,
    source_url = EXCLUDED.source_url, src_sha256 = EXCLUDED.src_sha256, updated_at = NOW(),
    -- A new question needs the link phase again: never keep the old question's code.
    vote_type_code = CASE WHEN voting.roll_calls.vote_question IS DISTINCT FROM EXCLUDED.vote_question
                          THEN NULL ELSE voting.roll_calls.vote_type_code END
  -- src_sha256 isn't compared: a roll whose data didn't change keeps the (older) file it was last written from.
  WHERE (voting.roll_calls.vote_date, voting.roll_calls.vote_time, voting.roll_calls.vote_question,
         voting.roll_calls.vote_type, voting.roll_calls.vote_result, voting.roll_calls.yea_total,
         voting.roll_calls.nay_total, voting.roll_calls.present_total, voting.roll_calls.not_voting_total,
         voting.roll_calls.document_ref, voting.roll_calls.source_url)
        IS DISTINCT FROM
        (EXCLUDED.vote_date, EXCLUDED.vote_time, EXCLUDED.vote_question, EXCLUDED.vote_type, EXCLUDED.vote_result,
         EXCLUDED.yea_total, EXCLUDED.nay_total, EXCLUDED.present_total, EXCLUDED.not_voting_total,
         EXCLUDED.document_ref, EXCLUDED.source_url)`;

/** RETURNING gives nothing for an unchanged row, so the ids are read back by natural key (a batch can mix congresses). */
const rollIdsSql = `
  SELECT id, congress, session, roll_call_number FROM voting.roll_calls
   WHERE chamber = 'house'
     AND (congress, session, roll_call_number) IN (SELECT * FROM UNNEST($1::int[], $2::int[], $3::int[]))`;

/** One roll's votes in one statement, and how many of its bioguides aren't loaded. */
export const upsertVotesSql = `
  WITH v AS (
    SELECT * FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[]) AS t(bioguide, position, position_raw, party)
  ), unmatched AS (
    SELECT count(*) AS n FROM v LEFT JOIN members.members m ON m.bioguide_id = v.bioguide WHERE m.id IS NULL
  ), ins AS (
    INSERT INTO voting.votes (roll_call_id, member_id, position, position_raw, party_at_vote, vote_date)
    SELECT $1, m.id, v.position, v.position_raw, v.party, $6 FROM v JOIN members.members m ON m.bioguide_id = v.bioguide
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
    SELECT m.id FROM UNNEST($2::text[]) b JOIN members.members m ON m.bioguide_id = b)`;

const partyTotalsSql = `
  INSERT INTO voting.roll_call_party_totals (roll_call_id, party, yea, nay, present, not_voting, other)
  SELECT roll_call_id, party_at_vote,
         count(*) FILTER (WHERE position = 'Yea'), count(*) FILTER (WHERE position = 'Nay'),
         count(*) FILTER (WHERE position = 'Present'), count(*) FILTER (WHERE position = 'Not Voting'),
         count(*) FILTER (WHERE position NOT IN ('Yea', 'Nay', 'Present', 'Not Voting'))
    FROM voting.votes WHERE roll_call_id = $1 GROUP BY roll_call_id, party_at_vote`;

/** One roll's statements after its roll_calls row; HouseDataError for anything that is this roll's fault. */
async function writeRoll(c: Client, cfg: HouseConfig, l: Loaded, rollCallId: string): Promise<void> {
  const { roll } = l;
  const label = `roll ${rollKey(l.id)}`;
  try {
    const bioguides = roll.votes.map((v) => v.bioguide);
    const { rows: [{ unmatched }] } = await c.query<{ unmatched: number; written: number }>(upsertVotesSql, [
      rollCallId, bioguides, roll.votes.map((v) => v.position), roll.votes.map((v) => v.positionRaw),
      roll.votes.map((v) => v.party), roll.voteDate,
    ]);
    if (unmatched > 0) throw new HouseDataError(l, 'unmatched', `${label}: ${unmatched} member(s) not loaded at write time`);
    await c.query(pruneVotesSql, [rollCallId, bioguides]);
    await c.query('DELETE FROM voting.roll_call_party_totals WHERE roll_call_id = $1', [rollCallId]);
    await c.query(partyTotalsSql, [rollCallId]);
    // The in-item assertion: stored rows = <recorded-vote> elements = the XML's totals.
    const { rows: [{ n }] } = await c.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM voting.votes WHERE roll_call_id = $1',
      [rollCallId]
    );
    if (n !== roll.recordedVotes || n !== roll.totals.sum) {
      throw new HouseDataError(
        l, 'refused',
        `${label}: ${n} votes stored, ${roll.recordedVotes} recorded-vote elements, totals sum ${roll.totals.sum}`
      );
    }
    // The Clerk sends no validators, so there is no upstream version to record.
    await updateSourceFile(c, {
      source: cfg.source, naturalKey: rollKey(l.id), sha256: l.sha256, upstreamVersion: null, parserVersion: parserVersionOf(cfg),
    });
  } catch (e) {
    if (e instanceof HouseDataError) throw e;
    const pg = dataRefusal(e);
    if (pg) {
      throw new HouseDataError(l, 'refused', `${label}: SQLSTATE ${pg.code}${pg.constraint ? `, constraint ${pg.constraint}` : ''}: ${pg.message}`);
    }
    throw e;
  }
}

/** The batch's writes, inside its transaction: roll_calls, ids, then each roll; succeedMany fenced. */
async function writeBatch(c: Client, deps: Deps, cfg: HouseConfig, batch: Loaded[]): Promise<void> {
  const col = <T>(f: (l: Loaded) => T) => batch.map(f);
  await c.query(upsertRollCallsSql, [
    col((l) => l.id.congress), col((l) => l.id.session), col((l) => l.id.roll), col((l) => l.roll.voteDate),
    col((l) => l.roll.voteTime), col((l) => l.roll.voteQuestion), col((l) => l.roll.voteType), col((l) => l.roll.voteResult),
    col((l) => l.roll.totals.yea), col((l) => l.roll.totals.nay), col((l) => l.roll.totals.present),
    col((l) => l.roll.totals.notVoting), col((l) => l.roll.documentRef), col((l) => l.url), col((l) => l.sha256),
  ]);
  deps.faultPoint();
  const { rows } = await c.query<{ id: string; congress: number; session: number; roll_call_number: number }>(rollIdsSql, [
    col((l) => l.id.congress), col((l) => l.id.session), col((l) => l.id.roll),
  ]);
  const ids = new Map(rows.map((r) => [rollKey({ congress: r.congress, session: r.session as 1 | 2, roll: r.roll_call_number }), r.id]));
  for (const l of batch) {
    const id = ids.get(rollKey(l.id));
    if (!id) throw new Error(`house: roll_calls has no row for ${rollKey(l.id)} after the upsert`);
    await writeRoll(c, cfg, l, id);
  }
  const done = await succeedMany(c, col((l) => l.item.id), deps.workerId);
  if (done !== batch.length) throw new Error(`lost the lease on ${batch.length - done} of ${batch.length} ${cfg.kind} items`);
}

/**
 * Fetch (or, forced, read back from R2), archive, skip-if-unchanged, parse and match one item. Returns the loaded roll,
 * or null: the item was failed or dead-lettered here, or (pushed onto `skipped`) its bytes are already applied.
 */
async function load(cfg: HouseConfig, item: WorkItem, c: Client, deps: Deps, skipped: WorkItem[]): Promise<Loaded | null> {
  const permanent = (message: string) =>
    failPermanent(c, item.id, deps.workerId, new HouseParseError(message), { log: deps.log });
  const id = parseRollKey(item.natural_key);
  if (!id) {
    await permanent(`not a House roll key: ${item.natural_key}`);
    return null;
  }
  const url = rollUrl(id);
  const payload = item.payload as HousePayload;

  let bytes: Uint8Array;
  let sha256: string;
  try {
    if (payload.force === true && typeof payload.sha256 === 'string') {
      bytes = await readArchived(deps, c, payload.sha256);
      sha256 = payload.sha256;
    } else {
      const res = await fetchSource(deps, c, {
        url, bucket: cfg.bucket, kind: cfg.kind, naturalKey: item.natural_key, runId: item.run_id, check: checks.house,
        retry: { maxTotalMs: ROLL_FETCH_BUDGET_MS },
      });
      if (res.status !== 'ok') throw new Error(`house: ${url} answered HTTP ${res.httpStatus}`);
      const archived = await archiveBytes(deps, c, {
        bytes: res.bytes!, url, contentType: res.headers.get('content-type'), etag: null, lastModified: null,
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
    // Transient (a 65-byte body on every attempt, the network, R2): this item alone is retried later.
    deps.log.warn('house_roll_fetch_failed', { kind: item.kind, naturalKey: item.natural_key, ...describeError(e) });
    await fail(c, item.id, deps.workerId, e, { log: deps.log });
    return null;
  }

  let roll: HouseRoll;
  try {
    roll = (cfg.parse ?? parseHouseRoll)(bytes);
  } catch (e) {
    if (!(e instanceof HouseParseError)) throw e;
    await permanent(`${item.natural_key}: ${e.message}`);
    return null;
  }
  // The XML says which roll this is; the URL's year (and roll number) must agree.
  const xmlYear = houseYear(roll.congress, roll.session);
  if (xmlYear !== houseYear(id.congress, id.session) || roll.rollCallNumber !== id.roll) {
    await permanent(
      `${url} holds congress ${roll.congress} session ${roll.session} (year ${xmlYear}) roll ${roll.rollCallNumber}, ` +
        `not ${rollKey(id)}`
    );
    return null;
  }
  return { item, id, url, sha256, roll };
}

/** The bioguides among these that aren't in members.members (one query, before BEGIN). */
async function unknownMembers(c: Client, bioguides: string[]): Promise<Set<string>> {
  const { rows } = await c.query<{ b: string }>(
    'SELECT b FROM UNNEST($1::text[]) b WHERE NOT EXISTS (SELECT 1 FROM members.members WHERE bioguide_id = b)',
    [[...new Set(bioguides)]]
  );
  return new Set(rows.map((r) => r.b));
}

async function processBatch(cfg: HouseConfig, items: WorkItem[], c: Client, deps: Deps): Promise<void> {
  const skipped: WorkItem[] = [];
  const loaded: Loaded[] = [];
  for (const item of items) {
    const l = await load(cfg, item, c, deps, skipped);
    if (l) loaded.push(l);
  }
  if (skipped.length > 0) {
    await inTransaction(c, async () => {
      const done = await succeedMany(c, skipped.map((i) => i.id), deps.workerId, { skipped: 'unchanged' });
      if (done !== skipped.length) throw new Error(`lost the lease on ${skipped.length - done} skipped ${cfg.kind} items`);
    });
  }

  // A roll naming a member who isn't loaded yet waits for the members phase of a later run; the rest proceed.
  const unknown = await unknownMembers(c, loaded.flatMap((l) => l.roll.votes.map((v) => v.bioguide)));
  let batch: Loaded[] = [];
  for (const l of loaded) {
    const missing = [...new Set(l.roll.votes.map((v) => v.bioguide).filter((b) => unknown.has(b)))].sort();
    if (missing.length === 0) {
      batch.push(l);
      continue;
    }
    await defer(c, l.item.id, deps.workerId, `${rollKey(l.id)}: unknown bioguides ${listed(missing)}`, UNKNOWN_MEMBER_DEFER_SECONDS, {
      log: deps.log,
    });
  }

  // One transaction for the batch; a roll the database won't take is taken out and the rest re-run, never a partial
  // roll call.
  while (batch.length > 0) {
    try {
      await inTransaction(c, () => writeBatch(c, deps, cfg, batch));
      return;
    } catch (e) {
      if (!(e instanceof HouseDataError)) throw e;
      batch = batch.filter((l) => l !== e.loaded);
      const { item } = e.loaded;
      if (e.reason === 'unmatched') {
        await defer(c, item.id, deps.workerId, e.message, UNKNOWN_MEMBER_DEFER_SECONDS, { log: deps.log });
      } else {
        await failPermanent(c, item.id, deps.workerId, e, { log: deps.log });
      }
    }
  }
}

/** vote.house: a batch of rolls, written in one transaction. */
export function houseHandler(cfg: HouseConfig): KindHandler {
  return {
    kind: cfg.kind,
    group: cfg.group,
    phase: cfg.phase,
    bucket: cfg.bucket,
    batch: HOUSE_BATCH,
    leaseSeconds: 720,
    process: (items, c, deps) => processBatch(cfg, items, c, deps),
  };
}

/** The kind and its two checks. The group's votes phase takes `houseEnqueue(cfg)` as its enqueue. */
export function registerHouse(registry: Registry, cfg: HouseConfig): void {
  registry.registerKind(houseHandler(cfg));
  for (const check of houseChecks(cfg)) registry.registerCheck(check);
}
