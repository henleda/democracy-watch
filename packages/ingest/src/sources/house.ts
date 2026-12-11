/**
 * House roll calls from the Clerk (`https://clerk.house.gov/evs/{year}/roll{NNN}.xml`). The Clerk publishes no index,
 * so the votes phase's enqueue probes: for each configured congress and session it searches upward from the highest
 * roll already loaded with `Range: bytes=0-255` GETs, confirms the end twice, cross-checks the count with
 * Congress.gov, records the manifest `house/{c}/{s}/1..N` and arms one `vote.house` item per roll. An item is the
 * shared roll pipeline (sources/roll-pipeline.ts) with the House's parser, SQL and members matched by bioguide: fetch,
 * archive, skip if unchanged (rule 2), parse outside any transaction, and a batch of rolls written in one transaction
 * (roll_calls upserted, ids read back by natural key, each roll's votes upserted in one statement, unlisted members
 * pruned, party totals replaced, the in-item count assertion, ops.source_files, succeedMany).
 */
import { HttpError, type UpsertWorkItem } from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { sessionScopeEmptyIsOk } from '../assert';
import { emptyIsOk, houseYear, sessionsToPlan } from '../calendar';
import { checks, fetchSource, RangeNotHonouredError, ResponseTooLargeError } from '../fetch';
import type { Deps, KindHandler } from '../lanes';
import { HouseParseError, parseHouseRoll, type HouseRoll } from '../parse/house-clerk';
import type { AssertCheck, PhaseDef, Registry } from '../registry';
import { putManifest, RunFailure } from '../runs';
import { listed } from './legislators-parse';
import {
  armState,
  RECHECK_DAYS,
  ROLL_BATCH,
  rollHandler,
  RollDataError,
  rollVersion,
  runCongresses,
  type Loaded,
  type RollChamber,
  type RollConfig,
  type RollPayload,
} from './roll-pipeline';

// Shared with the Senate; still exported here, where the House tests (and earlier callers) find them.
export {
  dataRefusal,
  FETCH_DEADLINE_PASSED,
  RECHECK_DAYS,
  ROLL_FETCH_MIN_MS,
  rollVersion,
  runCongresses,
  type AppliedFile,
  type ArmedItem,
} from './roll-pipeline';

export const CLERK_BASE_URL = 'https://clerk.house.gov/evs/';
export const CONGRESS_API_BASE_URL = 'https://api.congress.gov/v3/';

/**
 * Bump when the mapping changes. The planner then re-arms every roll whose applied parser version differs, forced
 * from its archived bytes (no upstream request; Architecture › Skip rules, rule 3).
 * 2: the parser returns `voteDesc` (migration 018's `voting.roll_calls.vote_desc`, which the link's special-rule
 * refinement reads) and validates times, integers and U+0000 strictly, so rolls written by parser 1 are rewritten.
 */
export const PARSER_VERSION = 2;
/** Attempts per roll (transient fetch failures). An unknown member dead-letters at once (see the roll pipeline). */
export const HOUSE_MAX_ATTEMPTS = 10;
/** Rolls per batch (the roll pipeline's). */
export const HOUSE_BATCH = ROLL_BATCH;
/** A roll is about 100 KB; a body past this is not a roll (and is never buffered further). */
export const ROLL_MAX_BYTES = 2 * 1024 * 1024;
/** A probe that needs more requests than this for one session is broken; the enqueue throws and is retried. */
export const PROBE_MAX_REQUESTS = 64;

/**
 * `kind` 'vote.house' (tests use `it.<uuid>`); `source` 'house.clerk', the roll files' ops.source_files.source (the
 * manifests use `{source}.rolls`); `group` and `phase` 'congress', 'votes'; `parserVersion` PARSER_VERSION and `parse`
 * parseHouseRoll unless a test says otherwise.
 */
export interface HouseConfig extends RollConfig<HouseRoll> {
  /** Rate-limit buckets: the Clerk ('clerk.house.gov') and Congress.gov ('congress.gov'); tests pass null. */
  bucket: string | null;
  apiBucket: string | null;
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
export type HousePayload = RollPayload;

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
      // Final: the Clerk stopped honouring Range (or sends a 2xx past maxBytes); every retry would do the same.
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
  const { armed, applied } = await armState(c, cfg, keys);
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
// The item (lanes 1–4): the shared roll pipeline (sources/roll-pipeline.ts) with the House's parser, members and SQL

/** A roll the database can't take as it is (see RollDataError): it dead-letters with its vote date in the result. */
export class HouseDataError extends RollDataError {
  constructor(loaded: Loaded<RollId, HouseRoll>, message: string) {
    super(loaded, message);
    this.name = 'HouseDataError';
  }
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
    FROM voting.votes WHERE roll_call_id = $1 GROUP BY roll_call_id, party_at_vote
  ON CONFLICT (roll_call_id, party) DO UPDATE
    SET yea = EXCLUDED.yea, nay = EXCLUDED.nay, present = EXCLUDED.present, not_voting = EXCLUDED.not_voting,
        other = EXCLUDED.other
    WHERE (voting.roll_call_party_totals.yea, voting.roll_call_party_totals.nay, voting.roll_call_party_totals.present,
           voting.roll_call_party_totals.not_voting, voting.roll_call_party_totals.other)
          IS DISTINCT FROM (EXCLUDED.yea, EXCLUDED.nay, EXCLUDED.present, EXCLUDED.not_voting, EXCLUDED.other)`;

/** The bioguides among these that aren't in members.members (one query, before BEGIN). */
async function unknownMembers(c: Client, bioguides: string[]): Promise<Set<string>> {
  const { rows } = await c.query<{ b: string }>(
    'SELECT b FROM UNNEST($1::text[]) b WHERE NOT EXISTS (SELECT 1 FROM members.members WHERE bioguide_id = b)',
    [[...new Set(bioguides)]]
  );
  return new Set(rows.map((r) => r.b));
}

type HouseLoaded = Loaded<RollId, HouseRoll>;

/** The House's part of the roll pipeline: members by bioguide; the XML's congress, session (as the URL year) and roll. */
const HOUSE_CHAMBER: RollChamber<RollId, HouseRoll, Set<string>> = {
  chamber: 'house',
  unit: 'rolls',
  noun: 'roll',
  keyLabel: 'House roll',
  parserVersion: PARSER_VERSION,
  parse: parseHouseRoll,
  ParseError: HouseParseError,
  dataError: (l, message) => new HouseDataError(l, message),
  parseKey: parseRollKey,
  key: rollKey,
  rowKey: (congress, session, roll) => rollKey({ congress, session, roll }),
  idColumns: (id) => [id.congress, id.session, id.roll],
  url: rollUrl,
  check: checks.house,
  maxBytes: ROLL_MAX_BYTES,
  validators: false,
  mismatch: (id, roll, url) => {
    // The XML says which roll this is; the URL's year (and roll number) must agree.
    const xmlYear = houseYear(roll.congress, roll.session);
    if (xmlYear === houseYear(id.congress, id.session) && roll.rollCallNumber === id.roll) return null;
    return `${url} holds congress ${roll.congress} session ${roll.session} (year ${xmlYear}) roll ${roll.rollCallNumber}, ` +
      `not ${rollKey(id)}`;
  },
  memberIds: (roll) => roll.votes.map((v) => v.bioguide),
  members: unknownMembers,
  memberProblem: (l: HouseLoaded, unknown, suffix) => {
    const missing = [...new Set(l.doc.votes.map((v) => v.bioguide).filter((b) => unknown.has(b)))].sort();
    return missing.length ? `${rollKey(l.id)}: unknown bioguides ${listed(missing)}${suffix}` : null;
  },
  unmatchedFallback: (l) => `${rollKey(l.id)}: unknown bioguides ${listed([])} at write time`,
  recordDeadVoteDate: true,
  upsertRollCallsSql,
  rollCallParams: (rolls) => {
    const col = <T>(f: (l: HouseLoaded) => T) => rolls.map(f);
    return [
      col((l) => l.id.congress), col((l) => l.id.session), col((l) => l.id.roll), col((l) => l.doc.voteDate),
      col((l) => l.doc.voteTime), col((l) => l.doc.voteQuestion), col((l) => l.doc.voteType), col((l) => l.doc.voteResult),
      col((l) => l.doc.totals.yea), col((l) => l.doc.totals.nay), col((l) => l.doc.totals.present),
      col((l) => l.doc.totals.notVoting), col((l) => l.doc.documentRef), col((l) => l.url), col((l) => l.sha256),
      col((l) => l.doc.voteDesc),
    ];
  },
  upsertVotesSql,
  pruneVotesSql,
  partyTotalsSql,
  // The in-item assertion: stored rows = <recorded-vote> elements = the XML's totals.
  elements: (roll) => roll.recordedVotes,
  elementsLabel: 'recorded-vote elements',
  sumLabel: 'totals sum',
};

/** vote.house: a batch of rolls, written in one transaction. */
export function houseHandler(cfg: HouseConfig): KindHandler {
  return rollHandler(cfg, HOUSE_CHAMBER);
}

/** The kind and its two checks. The group's votes phase takes `houseEnqueue(cfg)` as its enqueue. */
export function registerHouse(registry: Registry, cfg: HouseConfig): void {
  registry.registerKind(houseHandler(cfg));
  for (const check of houseChecks(cfg)) registry.registerCheck(cfg.group, check);
}
