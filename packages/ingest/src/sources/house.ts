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
  HttpError,
  succeedMany,
  type UpsertWorkItem,
  type WorkItem,
} from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { archiveBytes, readArchived, updateSourceFile } from '../archive';
import { sessionScopeEmptyIsOk } from '../assert';
import { emptyIsOk, houseYear, sessionsToPlan } from '../calendar';
import { inTransaction } from '../db';
import { checks, fetchSource, RangeNotHonouredError, ResponseTooLargeError } from '../fetch';
import type { Deps, KindHandler } from '../lanes';
import { HouseParseError, parseHouseRoll, type HouseRoll } from '../parse/house-clerk';
import type { AssertCheck, PhaseDef, Registry } from '../registry';
import { putManifest, RunFailure, type Run } from '../runs';
import { listed } from './legislators-parse';

export const CLERK_BASE_URL = 'https://clerk.house.gov/evs/';
export const CONGRESS_API_BASE_URL = 'https://api.congress.gov/v3/';

/**
 * Bump when the mapping changes. The planner then re-arms every roll whose applied parser version differs, forced
 * from its archived bytes (no upstream request; Architecture › Skip rules, rule 3).
 * 2: the parser returns `voteDesc` (migration 018's `voting.roll_calls.vote_desc`, which the link's special-rule
 * refinement reads) and validates times, integers and U+0000 strictly, so rolls written by parser 1 are rewritten.
 */
export const PARSER_VERSION = 2;
/** Attempts per roll (transient fetch failures). An unknown member dead-letters at once (see processBatch). */
export const HOUSE_MAX_ATTEMPTS = 10;
/** Rolls voted this many days before the run's date are re-armed on every run (version `…/recheck-{date}`). */
export const RECHECK_DAYS = 14;
/** Rolls per batch. */
export const HOUSE_BATCH = 10;
/**
 * One roll's fetch, retries included. (fetchSource's per-attempt floor is 30 s, so this still allows two full
 * attempts.) Ten of them can outlast the lease, so the batch also has a fetch deadline (processBatch).
 */
const ROLL_FETCH_BUDGET_MS = 60_000;
/** A roll isn't fetched with less time than this left before the batch's fetch deadline: it is deferred instead. */
export const ROLL_FETCH_MIN_MS = 30_000;
/** The item lease. */
const HOUSE_LEASE_SECONDS = 720;
/** What a batch keeps of its item lease for its writes after its last fetch. */
const WRITE_RESERVE_MS = 120_000;
/** A roll is about 100 KB; a body past this is not a roll (and is never buffered further). */
export const ROLL_MAX_BYTES = 2 * 1024 * 1024;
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
    try {
      const res = await fetchSource(deps, c, {
        url: rollUrl(id), bucket: cfg.bucket, kind: cfg.kind, naturalKey: rollKey(id), runId,
        range: { start: 0, end: 255 }, maxBytes: 4096, check: checks.houseProbe,
      });
      return res.status === 'ok';
    } catch (e) {
      // Final: the Clerk stopped honouring Range (or sends something huge); every retry would do the same.
      if (e instanceof RangeNotHonouredError || e instanceof ResponseTooLargeError) {
        throw new RunFailure(`house probe ${congress}/${session}: ${e.name}: ${e.message}`);
      }
      throw e;
    }
  };
  const n = await probeEnd(await highestLoaded(c, congress, session), exists);
  deps.log.info('house_probe_done', { congress, session, rolls: n, requests });
  return n;
}

/** The Congress.gov key: a Worker secret (`wrangler secret put CONGRESS_API_KEY`), never DEMO_KEY. */
export function congressApiKey(deps: Pick<Deps, 'env'>): string {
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
 *
 * A session Congress.gov has nothing for yet: inside its empty-is-OK window (until Feb 15 of the session's year,
 * emptyIsOk) a 404 or a count of 0 is "zero so far", a warning; after it a 404 fails the run.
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
  const zeroSoFar = emptyIsOk(congress, session, deps.now());
  let res;
  try {
    res = await fetchSource(deps, c, {
      url: `${CONGRESS_API_BASE_URL}house-vote/${congress}/${session}?limit=1&format=json`,
      headers: { 'x-api-key': congressApiKey(deps), accept: 'application/json' },
      bucket: cfg.apiBucket, kind: cfg.kind, naturalKey: `house-count/${congress}/${session}`, runId, check: checks.json,
    });
  } catch (e) {
    if (!(e instanceof HttpError) || e.status !== 404) throw e;
    if (zeroSoFar) {
      deps.log.warn('house_count_zero_so_far', { congress, session, probed, httpStatus: 404 });
      return 0;
    }
    throw new RunFailure(
      `house-vote/${congress}/${session}: Congress.gov answered 404 after the session's empty-is-OK window closed ` +
        `(${houseYear(congress, session)}-02-15): the House count cross-check cannot run`
    );
  }
  if (res.status !== 'ok') throw new Error(`house-vote/${congress}/${session} answered HTTP ${res.httpStatus}`);
  const count = (JSON.parse(new TextDecoder().decode(res.bytes)) as { pagination?: { count?: unknown } })?.pagination?.count;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
    throw new Error(`house-vote/${congress}/${session}: no pagination.count in the response`);
  }
  if (count === 0 && zeroSoFar) {
    deps.log.warn('house_count_zero_so_far', { congress, session, probed, httpStatus: res.httpStatus });
    return 0;
  }
  if (count > probed) {
    throw new RunFailure(
      `house ${congress}/${session}: Congress.gov counts ${count} roll calls, the probe found ${probed} (it stopped early)`
    );
  }
  if (count < probed) deps.log.warn('house_count_api_behind', { congress, session, probed, api: count });
  return count;
}

/** A run's pinned congresses (the House and Senate enqueues). */
export function runCongresses(run: Run): number[] {
  const congresses = run.config.congresses;
  if (!Array.isArray(congresses) || congresses.length === 0 || !congresses.every((c) => Number.isInteger(c))) {
    throw new RunFailure(`run ${run.run_id} has no pinned congresses; the vote enqueues need them`);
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
  // A dead roll was never written, so roll_calls has no date for it; deadLetter recorded the XML's (result.vote_date).
  // A recent one is re-armed with the others, so a roll that died on an unknown member recovers once the members
  // phase loads them. The Sunday re-check re-arms every roll of the current session, dead ones included; a dead roll
  // outside the current session and older than RECHECK_DAYS stays dead until IngestAdmin redrive.
  const { rows: recentDead } = await c.query<{ natural_key: string }>(
    `SELECT natural_key FROM ops.work_items
      WHERE kind = $1 AND natural_key = ANY($2::text[]) AND status = 'dead'
        AND result->>'vote_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND (result->>'vote_date')::date >= $3::date - $4::int`,
    [cfg.kind, keys, today, RECHECK_DAYS]
  );
  const armed = new Map(armedRows.map((r) => [r.natural_key, r]));
  const applied = new Map(appliedRows.map((r) => [r.natural_key, { sha256: r.current_sha256, parserVersion: r.parser_version }]));
  const recent = new Set([
    ...recentRows.map((r) => rollKey({ congress, session, roll: r.roll_call_number })),
    ...recentDead.map((r) => r.natural_key),
  ]);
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
    // Before any Clerk request: without the key every session's cross-check fails anyway.
    congressApiKey(ctx.deps);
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
 * One roll the database can't take as it is: it names a member who isn't loaded (before the batch, or at write time
 * in a race), the database refused its data (SQLSTATE class 22 or 23), or the in-item count assertion failed. The
 * item dead-letters at once (retrying the same bytes changes nothing; the members phase of the same run has already
 * succeeded); the batch is rolled back and re-run without it.
 */
export class HouseDataError extends Error {
  constructor(
    public readonly loaded: Loaded,
    message: string
  ) {
    super(message);
    this.name = 'HouseDataError';
  }
}

/**
 * Dead-letter a roll that parsed, recording its vote date in the item's result: the nightly re-check re-arms a dead
 * roll while it is recent (armSession), and roll_calls has no row (so no date) for a roll never written.
 */
async function deadLetter(c: Client, deps: Deps, l: Loaded, error: Error): Promise<void> {
  if ((await failPermanent(c, l.item.id, deps.workerId, error, { log: deps.log })) !== 'dead') return;
  await c.query(
    `UPDATE ops.work_items SET result = jsonb_build_object('vote_date', $2::text) WHERE id = $1 AND status = 'dead'`,
    [l.item.id, l.roll.voteDate]
  );
}

/** A pg server error of SQLSTATE class 22 or 23: the data itself was refused. */
export function dataRefusal(e: unknown): { code: string; message: string; constraint?: string } | null {
  const code = e instanceof Error ? (e as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^2[23][0-9A-Z]{3}$/.test(code)
    ? (e as unknown as { code: string; message: string; constraint?: string })
    : null;
}

const upsertRollCallsSql = `
  INSERT INTO voting.roll_calls (
    congress, chamber, session, roll_call_number, vote_date, vote_time, vote_question, vote_type, vote_result,
    yea_total, nay_total, present_total, not_voting_total, document_ref, source_url, src_sha256, vote_desc)
  SELECT t.congress, 'house', t.session, t.roll, t.vote_date, t.vote_time, t.question, t.vote_type, t.result,
         t.yea, t.nay, t.present, t.not_voting, t.document_ref, t.url, t.sha256, t.vote_desc
    FROM UNNEST($1::int[], $2::int[], $3::int[], $4::date[], $5::time[], $6::text[], $7::text[], $8::text[],
                $9::int[], $10::int[], $11::int[], $12::int[], $13::text[], $14::text[], $15::text[], $16::text[])
      AS t(congress, session, roll, vote_date, vote_time, question, vote_type, result, yea, nay, present, not_voting,
           document_ref, url, sha256, vote_desc)
  ON CONFLICT (congress, chamber, session, roll_call_number) DO UPDATE SET
    vote_date = EXCLUDED.vote_date, vote_time = EXCLUDED.vote_time, vote_question = EXCLUDED.vote_question,
    vote_type = EXCLUDED.vote_type, vote_result = EXCLUDED.vote_result, yea_total = EXCLUDED.yea_total,
    nay_total = EXCLUDED.nay_total, present_total = EXCLUDED.present_total,
    not_voting_total = EXCLUDED.not_voting_total, document_ref = EXCLUDED.document_ref,
    source_url = EXCLUDED.source_url, src_sha256 = EXCLUDED.src_sha256, vote_desc = EXCLUDED.vote_desc,
    updated_at = NOW(),
    -- What the link phase reads changed (the question, or the measure and description a refinement reads): never
    -- keep the old code; the link sets it again.
    vote_type_code = CASE WHEN (voting.roll_calls.vote_question, voting.roll_calls.document_ref, voting.roll_calls.vote_desc)
                               IS DISTINCT FROM (EXCLUDED.vote_question, EXCLUDED.document_ref, EXCLUDED.vote_desc)
                          THEN NULL ELSE voting.roll_calls.vote_type_code END
  -- src_sha256 isn't compared: a roll whose data didn't change keeps the (older) file it was last written from.
  WHERE (voting.roll_calls.vote_date, voting.roll_calls.vote_time, voting.roll_calls.vote_question,
         voting.roll_calls.vote_type, voting.roll_calls.vote_result, voting.roll_calls.yea_total,
         voting.roll_calls.nay_total, voting.roll_calls.present_total, voting.roll_calls.not_voting_total,
         voting.roll_calls.document_ref, voting.roll_calls.source_url, voting.roll_calls.vote_desc)
        IS DISTINCT FROM
        (EXCLUDED.vote_date, EXCLUDED.vote_time, EXCLUDED.vote_question, EXCLUDED.vote_type, EXCLUDED.vote_result,
         EXCLUDED.yea_total, EXCLUDED.nay_total, EXCLUDED.present_total, EXCLUDED.not_voting_total,
         EXCLUDED.document_ref, EXCLUDED.source_url, EXCLUDED.vote_desc)`;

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
    if (unmatched > 0) {
      // A race with the pre-check (a member deleted since): name them. The transaction is rolled back after this.
      const missing = [...(await unknownMembers(c, bioguides))].sort();
      throw new HouseDataError(l, `${rollKey(l.id)}: unknown bioguides ${listed(missing)} at write time`);
    }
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
        l, `${label}: ${n} votes stored, ${roll.recordedVotes} recorded-vote elements, totals sum ${roll.totals.sum}`
      );
    }
    // The Clerk sends no validators, so there is no upstream version to record.
    await updateSourceFile(c, {
      source: cfg.source, naturalKey: rollKey(l.id), sha256: l.sha256, upstreamVersion: null, parserVersion: parserVersionOf(cfg),
    });
  } catch (e) {
    if (e instanceof HouseDataError) throw e;
    const pg = dataRefusal(e);
    if (pg) throw refusal(l, pg);
    throw e;
  }
}

function refusal(l: Loaded, pg: { code: string; message: string; constraint?: string }): HouseDataError {
  return new HouseDataError(
    l, `roll ${rollKey(l.id)}: SQLSTATE ${pg.code}${pg.constraint ? `, constraint ${pg.constraint}` : ''}: ${pg.message}`
  );
}

async function upsertRollCalls(c: Client, rolls: Loaded[]): Promise<void> {
  const col = <T>(f: (l: Loaded) => T) => rolls.map(f);
  await c.query(upsertRollCallsSql, [
    col((l) => l.id.congress), col((l) => l.id.session), col((l) => l.id.roll), col((l) => l.roll.voteDate),
    col((l) => l.roll.voteTime), col((l) => l.roll.voteQuestion), col((l) => l.roll.voteType), col((l) => l.roll.voteResult),
    col((l) => l.roll.totals.yea), col((l) => l.roll.totals.nay), col((l) => l.roll.totals.present),
    col((l) => l.roll.totals.notVoting), col((l) => l.roll.documentRef), col((l) => l.url), col((l) => l.sha256),
    col((l) => l.roll.voteDesc),
  ]);
}

/**
 * The batch's roll_calls in one statement. If the database refuses it for its data (class 22 or 23; the parser's
 * checks should have caught it), the statement is rolled back to a savepoint and the rolls are written one by one,
 * each in its own savepoint, so the refusal is pinned on one roll (a HouseDataError: the batch is re-run without
 * it), never on the whole batch.
 */
async function upsertRollCallsIsolating(c: Client, deps: Deps, batch: Loaded[]): Promise<void> {
  await c.query('SAVEPOINT house_roll_calls');
  try {
    await upsertRollCalls(c, batch);
    await c.query('RELEASE SAVEPOINT house_roll_calls');
    return;
  } catch (e) {
    const pg = dataRefusal(e);
    if (!pg) throw e;
    await c.query('ROLLBACK TO SAVEPOINT house_roll_calls');
    deps.log.warn('house_batch_refused', { rolls: batch.length, sqlstate: pg.code });
  }
  for (const l of batch) {
    await c.query('SAVEPOINT house_roll_call');
    try {
      await upsertRollCalls(c, [l]);
    } catch (e) {
      const pg = dataRefusal(e);
      if (pg) throw refusal(l, pg);
      throw e;
    }
    await c.query('RELEASE SAVEPOINT house_roll_call');
  }
  // Every roll went in alone (the refusal needed two of them together): the batch's rows are all written.
}

/** The batch's writes, inside its transaction: roll_calls, ids, then each roll; succeedMany fenced. */
async function writeBatch(c: Client, deps: Deps, cfg: HouseConfig, batch: Loaded[]): Promise<void> {
  const col = <T>(f: (l: Loaded) => T) => batch.map(f);
  await upsertRollCallsIsolating(c, deps, batch);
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
 * or null: the item was failed, deferred or dead-lettered here, or (pushed onto `skipped`) its bytes are already
 * applied. A roll that would have to be fetched with less than ROLL_FETCH_MIN_MS left before `deadline` (epoch ms on
 * deps.now's clock) is deferred at once with its attempt given back: it is next in line, not broken.
 */
async function load(
  cfg: HouseConfig,
  item: WorkItem,
  c: Client,
  deps: Deps,
  skipped: WorkItem[],
  deadline: number
): Promise<Loaded | null> {
  const permanent = (message: string) =>
    failPermanent(c, item.id, deps.workerId, new HouseParseError(message), { log: deps.log });
  const id = parseRollKey(item.natural_key);
  if (!id) {
    await permanent(`not a House roll key: ${item.natural_key}`);
    return null;
  }
  const url = rollUrl(id);
  const payload = item.payload as HousePayload;

  const forced = payload.force === true && typeof payload.sha256 === 'string';
  const left = deadline - deps.now().getTime();
  if (!forced && left < ROLL_FETCH_MIN_MS) {
    await defer(c, item.id, deps.workerId, FETCH_DEADLINE_PASSED, 0, { log: deps.log, refundAttempt: true });
    return null;
  }

  let bytes: Uint8Array;
  let sha256: string;
  try {
    if (forced) {
      bytes = await readArchived(deps, c, payload.sha256!);
      sha256 = payload.sha256!;
    } else {
      const res = await fetchSource(deps, c, {
        url, bucket: cfg.bucket, kind: cfg.kind, naturalKey: item.natural_key, runId: item.run_id, check: checks.house,
        maxBytes: ROLL_MAX_BYTES, retry: { maxTotalMs: Math.min(ROLL_FETCH_BUDGET_MS, left) },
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
    // Final: a body past ROLL_MAX_BYTES (or a Range not honoured) comes back the same on every retry.
    if (e instanceof ResponseTooLargeError || e instanceof RangeNotHonouredError) {
      await failPermanent(c, item.id, deps.workerId, e, { log: deps.log });
      return null;
    }
    // Transient (a 65-byte body on every attempt, the network, R2): this item alone is retried later. fail() logs it
    // (work_item_failed, with the error's class).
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

/** last_error of a roll the batch had no time left to fetch (deferred, its attempt given back). */
export const FETCH_DEADLINE_PASSED = "the batch's fetch deadline passed before this roll was fetched";

async function processBatch(cfg: HouseConfig, items: WorkItem[], c: Client, deps: Deps): Promise<void> {
  // Ten rolls at up to a minute each can outlast both the lane's wall budget and the items' lease: fetching stops in
  // time for the writes to end inside both.
  const deadline = Math.min(
    deps.fetchDeadline ?? Number.POSITIVE_INFINITY,
    deps.now().getTime() + HOUSE_LEASE_SECONDS * 1000 - WRITE_RESERVE_MS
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

  // A roll naming a member who isn't loaded dead-letters at once: the members phase of this run has already
  // succeeded, so waiting would only hold the run up. The run fails naming it; the nightly re-check re-arms it while
  // it is recent (by then a later legislators file may list the member). The rest proceed.
  const unknown = await unknownMembers(c, loaded.flatMap((l) => l.roll.votes.map((v) => v.bioguide)));
  let batch: Loaded[] = [];
  for (const l of loaded) {
    const missing = [...new Set(l.roll.votes.map((v) => v.bioguide).filter((b) => unknown.has(b)))].sort();
    if (missing.length === 0) {
      batch.push(l);
      continue;
    }
    await deadLetter(c, deps, l, new HouseDataError(l, `${rollKey(l.id)}: unknown bioguides ${listed(missing)}`));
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
      await deadLetter(c, deps, e.loaded, e);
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
    leaseSeconds: HOUSE_LEASE_SECONDS,
    process: (items, c, deps) => processBatch(cfg, items, c, deps),
  };
}

/** The kind and its two checks. The group's votes phase takes `houseEnqueue(cfg)` as its enqueue. */
export function registerHouse(registry: Registry, cfg: HouseConfig): void {
  registry.registerKind(houseHandler(cfg));
  for (const check of houseChecks(cfg)) registry.registerCheck(cfg.group, check);
}
