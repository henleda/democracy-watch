/**
 * congress-legislators (https://unitedstates.github.io/congress-legislators/): members, their terms and ID
 * crosswalk, committees and current committee assignments. Four JSON files, each its own index: the members phase's
 * enqueue fetches them (conditional GET on the ETag the item was last armed with), archives each body, arms one
 * `legis.file` item per file pinned to that body's sha256 (version = `p{PARSER_VERSION}[/{qualifier}]:{ETag}`; see
 * legisVersion), and records the run's manifests from the bodies the items are armed with. An item then writes its
 * pinned body from R2, never fetching it a second time. Pure parsing and mapping live in legislators-parse.ts.
 *
 * Who is kept (Daniel's members rule): everyone in legislators-current.json; from legislators-historical.json,
 * everyone with a term ending after the start of the earliest configured congress (historicalCutoff), plus an
 * explicit exception list, ALSO_KEEP: today only M001200 (McEachin), re-elected in Nov 2022 and dead on 2022-11-28,
 * whom the Clerk lists on 2023 roll 1 (Not Voting). The items' writes and the members manifest come from the same
 * parse, so both include the exceptions.
 */
import {
  defer,
  failPermanent,
  succeedMany,
  type UpsertWorkItem,
  type WorkItem,
} from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { archiveBytes, readArchived, updateSourceFile } from '../archive';
import { inTransaction } from '../db';
import { checks, fetchSource } from '../fetch';
import type { Deps, KindHandler } from '../lanes';
import type { AssertCheck, PhaseDef, Registry } from '../registry';
import { putManifest, RunFailure, type Run } from '../runs';
import {
  ALSO_KEEP,
  historicalCutoff,
  LEGIS_FILES,
  LegisParseError,
  listed,
  parseCommittees,
  parseLegislators,
  parseMemberships,
  rosterCongress,
  type CommitteeRow,
  type LegisFile,
  type MemberRow,
  type MembershipRow,
} from './legislators-parse';

export { LEGIS_FILES, type LegisFile } from './legislators-parse';

export const LEGIS_BASE_URL = 'https://unitedstates.github.io/congress-legislators/';

/** The order a batch is processed in: the membership file last, after the files it depends on. */
const FILE_ORDER: LegisFile[] = [LEGIS_FILES.current, LEGIS_FILES.committees, LEGIS_FILES.historical, LEGIS_FILES.membership];

/**
 * Bump when the mapping changes. The version token carries it (`p{N}…:{ETag}`), so the next members enqueue re-arms
 * all four items even on a 304, and skip rule 2 lets them through (ops.source_files.parser_version differs): each
 * rewrites its pinned body from R2 (Architecture › Skip rules, rule 3).
 * 2: the historical file also keeps ALSO_KEEP (M001200, McEachin).
 */
export const PARSER_VERSION = 2;

/**
 * Attempts per item. Dependency waits don't spend them within DEPENDENCY_WAIT_BUDGET_SECONDS; unknown-reference
 * defers (6 h each) and dependency waits after that budget do.
 */
export const LEGIS_MAX_ATTEMPTS = 20;
/** The membership file waits this long, again and again, for the other three items to succeed. */
export const DEPENDENCY_DEFER_SECONDS = 60;
/**
 * For this long after the run that armed it started, the membership file's dependency waits give their attempt back
 * (another item hasn't finished; nothing is wrong with this one). After it they count, so a dependency that never
 * succeeds still ends in the dead list (about LEGIS_MAX_ATTEMPTS minutes later) and fails the run.
 */
export const DEPENDENCY_WAIT_BUDGET_SECONDS = 6 * 60 * 60;
/**
 * An assignment naming a bioguide or committee code that isn't loaded although those items succeeded: upstream is
 * inconsistent until legislators-current.json catches up (the next planner run re-arms it). Architecture's default.
 */
export const UNKNOWN_REFERENCE_DEFER_SECONDS = 6 * 60 * 60;

export interface LegisConfig {
  /** 'legis.file'; tests use `it.<uuid>`. */
  kind: string;
  /** ops.source_files.source of the four files ('legis'); manifests use `{source}.members` and so on. */
  source: string;
  /** Rate-limit bucket ('unitedstates.github.io'); tests pass null. */
  bucket: string | null;
  /** The group and phase whose enqueue arms the items: 'congress', 'members'. */
  group: string;
  phase: string;
  /** The parser version the items are armed and written with; PARSER_VERSION unless a test bumps it. */
  parserVersion?: number;
  /** The historical file's exception list; ALSO_KEEP unless a test passes its own (synthetic bioguides). */
  alsoKeep?: ReadonlyMap<string, string>;
}

const parserVersionOf = (cfg: LegisConfig): number => cfg.parserVersion ?? PARSER_VERSION;
const alsoKeepOf = (cfg: LegisConfig): ReadonlyMap<string, string> => cfg.alsoKeep ?? ALSO_KEEP;

export const LEGIS: LegisConfig = {
  kind: 'legis.file',
  source: 'legis',
  bucket: 'unitedstates.github.io',
  group: 'congress',
  phase: 'members',
};

/** What a legis.file item is armed with. `force` and `sha256` are also what IngestAdmin reparse merges in. */
export interface LegisPayload {
  /** The archived body this item writes. */
  sha256: string;
  /**
   * The historical file only: people are kept if a term of theirs ends after this date (historicalCutoff of the run's
   * congresses). Part of the item's version, so a change re-arms the item, and that re-arm is forced: the same bytes
   * then keep different people, which skip rule 2 can't see.
   */
  keepTermsEndingAfter?: string;
  /**
   * The membership file only: the congress its assignments are filed under, the one legislators-current.json
   * reflects (rosterCongress of the run's congresses and the current body the run fetched). Part of the item's
   * version, so identical bytes are filed again when that congress moves.
   */
  congress?: number;
  force?: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// Manifests and assertions

/** ops.source_manifests sources (and check names) of a config, and their scopes. */
export function legisManifests(cfg: Pick<LegisConfig, 'source'>) {
  return {
    members: { source: `${cfg.source}.members`, scope: 'kept' },
    committees: { source: `${cfg.source}.committees`, scope: 'current' },
    subcommittees: { source: `${cfg.source}.subcommittees`, scope: 'current' },
    assignments: { source: `${cfg.source}.assignments`, scope: 'current' },
  };
}

/** Manifest keys: bioguides; committee codes; `{parent}/{code}` for subcommittees; `{congress}/{code}/{bioguide}`. */
export const manifestKeys = {
  members: (rows: MemberRow[]) => rows.map((r) => r.bioguide),
  committees: (rows: CommitteeRow[]) => rows.filter((r) => r.parentCode === null).map((r) => r.code),
  subcommittees: (rows: CommitteeRow[]) => rows.filter((r) => r.parentCode !== null).map((r) => `${r.parentCode}/${r.code}`),
  assignments: (rows: MembershipRow[], congress: number) => rows.map((r) => `${congress}/${r.code}/${r.bioguide}`),
};

/** The key-set checks: everyone kept (with terms), every committee and subcommittee (under its parent), every assignment. */
export function legisChecks(cfg: Pick<LegisConfig, 'source'>): AssertCheck[] {
  const m = legisManifests(cfg);
  return [
    {
      name: m.members.source,
      source: m.members.source,
      keyQuery: `SELECT 1 FROM members.members m WHERE m.bioguide_id = k
                   AND EXISTS (SELECT 1 FROM members.member_terms t WHERE t.member_id = m.id)`,
    },
    {
      name: m.committees.source,
      source: m.committees.source,
      keyQuery: 'SELECT 1 FROM members.committees c WHERE c.code = k AND c.parent_committee_id IS NULL',
    },
    {
      name: m.subcommittees.source,
      source: m.subcommittees.source,
      keyQuery: `SELECT 1 FROM members.committees c JOIN members.committees p ON p.id = c.parent_committee_id
                  WHERE p.code = split_part(k, '/', 1) AND c.code = split_part(k, '/', 2)`,
    },
    {
      name: m.assignments.source,
      source: m.assignments.source,
      keyQuery: `SELECT 1 FROM members.committee_memberships cm
                   JOIN members.committees c ON c.id = cm.committee_id
                   JOIN members.members m ON m.id = cm.member_id
                  WHERE cm.congress = split_part(k, '/', 1)::int AND c.code = split_part(k, '/', 2)
                    AND m.bioguide_id = split_part(k, '/', 3)`,
    },
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// The enqueue step (planner / finalizer, outside any transaction)

/** A run's pinned congresses. */
function runCongresses(run: Run): number[] {
  const congresses = run.config.congresses;
  if (!Array.isArray(congresses) || congresses.length === 0 || !congresses.every((c) => Number.isInteger(c))) {
    throw new RunFailure(`run ${run.run_id} has no pinned congresses; the legislators enqueue needs them`);
  }
  return congresses as number[];
}

/** A stored ETag, strong or weak, as opposed to a `reparse-…` or `sha256:…` version. */
const ETAG = /^(W\/)?"/;

/** What a file's rows depend on besides its bytes and the parser: `kept-after-{date}`, `congress-{n}`, or nothing. */
function qualifierOf(file: LegisFile, payload: LegisPayload): string | null {
  if (file === LEGIS_FILES.historical) return `kept-after-${payload.keepTermsEndingAfter}`;
  if (file === LEGIS_FILES.membership) return `congress-${payload.congress}`;
  return null;
}

/**
 * An item's version: `p{parser version}[/{qualifier}]:{upstream}`, where upstream is the ETag (or `sha256:{sha}` if the
 * host sends none). A change in any part re-arms the item.
 */
export const legisVersion = (parserVersion: number, upstream: string, qualifier: string | null = null): string =>
  `p${parserVersion}${qualifier === null ? '' : `/${qualifier}`}:${upstream}`;

/** The upstream part of an item's version (`reparse-…` and other foreign versions are returned whole). */
export function upstreamVersion(version: string): string {
  const m = /^p\d+(?:\/[^:]*)?:(.*)$/s.exec(version);
  return m ? m[1] : version;
}

/** An item as it was armed before this enqueue. */
interface Armed {
  version: string | null;
  status: string;
  payload: Partial<LegisPayload>;
}

interface Fetched {
  /** The ETag, or `sha256:{sha}` if the host sends none. */
  upstream: string;
  sha256: string;
  bytes: Uint8Array;
  armed: Armed | null;
}

/**
 * One file as the source has it now: a conditional GET with the ETag its item was last armed with (whatever parser
 * version that was: a 304 still means the archived body is current). On a 304 the armed body is read back from R2.
 * A 200 is archived (raw/sha256/…, ops.raw_objects); ops.source_files is left to the item, which updates it in its
 * data transaction.
 */
async function fetchFile(deps: Deps, c: Client, cfg: LegisConfig, file: LegisFile, runId: string): Promise<Fetched> {
  const { rows: [armed] } = await c.query<Armed>(
    'SELECT version, status, payload FROM ops.work_items WHERE kind = $1 AND natural_key = $2',
    [cfg.kind, file]
  );
  const armedSha = typeof armed?.payload?.sha256 === 'string' ? armed.payload.sha256 : null;
  const stored = armed?.version ? upstreamVersion(armed.version) : null;
  const etag = armedSha && stored && ETAG.test(stored) ? stored : null;
  const url = `${LEGIS_BASE_URL}${file}`;
  const res = await fetchSource(deps, c, {
    url, bucket: cfg.bucket, kind: cfg.kind, naturalKey: file, runId, check: checks.json,
    conditional: etag ? { etag } : undefined,
  });
  if (res.status === 'not-modified') {
    return { upstream: etag!, sha256: armedSha!, bytes: await readArchived(deps, c, armedSha!), armed: armed ?? null };
  }
  if (res.status !== 'ok') throw new Error(`legislators: ${file} answered HTTP ${res.httpStatus}`);
  const bytes = res.bytes!;
  const newEtag = res.headers.get('etag');
  const { sha256 } = await archiveBytes(deps, c, {
    bytes, url, contentType: res.headers.get('content-type'), etag: newEtag, lastModified: res.headers.get('last-modified'),
    source: cfg.source, naturalKey: file, parserVersion: parserVersionOf(cfg),
  });
  return { upstream: newEtag ?? `sha256:${sha256}`, sha256, bytes, armed: armed ?? null };
}

type Body = { sha256: string; bytes: Uint8Array };

/**
 * The enqueue's view of the four bodies, each parsed once (the historical file is 13.5 MB). A body that can't be
 * mapped is a RunFailure: the same bytes would fail the same way on every retry.
 */
function enqueueParser(alsoKeep: ReadonlyMap<string, string>) {
  const memo = new Map<string, unknown>();
  const once = <T>(key: string, parse: () => T): T => {
    if (!memo.has(key)) memo.set(key, parse());
    return memo.get(key) as T;
  };
  const guard = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof LegisParseError) throw new RunFailure(`legislators manifest: ${e.message}`);
      throw e;
    }
  };
  const current = (b: Body) => once(`current:${b.sha256}`, () => parseLegislators(b.bytes, LEGIS_FILES.current));
  const historical = (b: Body, cutoff: string) =>
    once(`historical:${b.sha256}:${cutoff}`, () => parseLegislators(b.bytes, LEGIS_FILES.historical, cutoff, alsoKeep));

  /** The congress the current body reflects: its assignments are filed under it. */
  const congressOf = (b: Body, congresses: number[]) => guard(() => rosterCongress(current(b), congresses));

  /** The four manifests' keys, after checking the bodies together. */
  const manifestOf = (bodies: Record<LegisFile, Body>, cutoff: string, congress: number) =>
    guard(() => {
      const sitting = manifestKeys.members(current(bodies[LEGIS_FILES.current]));
      const left = manifestKeys.members(historical(bodies[LEGIS_FILES.historical], cutoff));
      // The historical write runs after the current one and would mark a sitting member inactive.
      const sittingSet = new Set(sitting);
      const inBoth = left.filter((b) => sittingSet.has(b)).sort();
      if (inBoth.length > 0) {
        const are = inBoth.length === 1 ? 'is' : 'are';
        throw new LegisParseError(`${listed(inBoth)} ${are} in both ${LEGIS_FILES.current} and ${LEGIS_FILES.historical}`);
      }
      const committees = bodies[LEGIS_FILES.committees];
      const committeeRows = once(`committees:${committees.sha256}`, () => parseCommittees(committees.bytes));
      const membership = bodies[LEGIS_FILES.membership];
      const assignmentRows = once(`membership:${membership.sha256}`, () => parseMemberships(membership.bytes));
      return {
        members: [...sitting, ...left],
        committees: manifestKeys.committees(committeeRows),
        subcommittees: manifestKeys.subcommittees(committeeRows),
        assignments: manifestKeys.assignments(assignmentRows, congress),
        committeesSha: committees.sha256,
        membershipSha: membership.sha256,
      };
    });
  return { congressOf, manifestOf };
}

/**
 * Whether an item must be armed forced (skip rule 2 bypassed): a force it was armed with hasn't run yet (an admin
 * reparse, or an earlier cutoff change, re-armed again before it succeeded), or the historical cutoff changed.
 */
function mustForce(file: LegisFile, armed: Armed | null, payload: LegisPayload): boolean {
  if (!armed) return false; // never armed: nothing was applied, so nothing can be skipped wrongly
  if (armed.payload.force === true && armed.status !== 'succeeded') return true;
  return file === LEGIS_FILES.historical && armed.payload.keepTermsEndingAfter !== payload.keepTermsEndingAfter;
}

/**
 * A membership item that dead-lettered only because a dependency was dead goes back to pending (fresh attempts, this
 * run) once none of its dependencies is dead: a new version re-armed it above, or it was redriven. Its own version
 * didn't change, so upsertWork alone would leave it dead and fail every run until the membership bytes change.
 */
async function rearmAfterDeadDependency(c: Client, cfg: LegisConfig, runId: string): Promise<void> {
  await c.query(
    `UPDATE ops.work_items m
        SET status = 'pending', attempts = 0, run_after = NOW(), last_error = NULL, run_id = $3, updated_at = NOW()
      WHERE m.kind = $1 AND m.natural_key = $2 AND m.status = 'dead'
        AND m.last_error LIKE '%' || $4 || '%'
        AND NOT EXISTS (SELECT 1 FROM ops.work_items d
                         WHERE d.kind = $1 AND d.natural_key = ANY($5::text[]) AND d.status = 'dead')`,
    [cfg.kind, LEGIS_FILES.membership, runId, DEAD_DEPENDENCY,
      [LEGIS_FILES.current, LEGIS_FILES.committees, LEGIS_FILES.historical]]
  );
}

/**
 * The members phase's enqueue: fetch the four files, check them together (every body maps; no bioguide in both
 * legislators files), arm one item per file, then record the run's manifests from the bodies the items are armed
 * with. Each item's payload is its body's sha256, plus the historical cutoff (the start of the run's earliest
 * congress) or the membership file's congress (the one the fetched legislators-current.json reflects); its version
 * carries the parser version, that qualifier and the ETag. An item that stays armed on an older body (same version,
 * or claimed right now) gives its manifest from that body, so the manifest always describes what the run writes.
 * Bodies that fail the check fail the run before anything is armed.
 */
export function legisEnqueue(cfg: LegisConfig): NonNullable<PhaseDef['enqueue']> {
  return async (c, run, ctx) => {
    const congresses = runCongresses(run);
    const cutoff = historicalCutoff(congresses);
    const fetched = new Map<LegisFile, Fetched>();
    for (const file of FILE_ORDER) fetched.set(file, await fetchFile(ctx.deps, c, cfg, file, run.run_id));
    const parse = enqueueParser(alsoKeepOf(cfg));
    // The congress the current body this run fetched reflects (the membership item waits for that body's item).
    const congress = parse.congressOf(fetched.get(LEGIS_FILES.current)!, congresses);
    parse.manifestOf(Object.fromEntries(fetched) as Record<LegisFile, Fetched>, cutoff, congress); // the check only
    const items: UpsertWorkItem[] = FILE_ORDER.map((file) => {
      const got = fetched.get(file)!;
      const payload: LegisPayload = { sha256: got.sha256 };
      if (file === LEGIS_FILES.historical) payload.keepTermsEndingAfter = cutoff;
      if (file === LEGIS_FILES.membership) payload.congress = congress;
      if (mustForce(file, got.armed, payload)) payload.force = true;
      const version = legisVersion(parserVersionOf(cfg), got.upstream, qualifierOf(file, payload));
      return { naturalKey: file, version, payload: { ...payload } }; // a plain record for upsertWork
    });
    await ctx.upsertWork(cfg.kind, items, { maxAttempts: LEGIS_MAX_ATTEMPTS });
    await rearmAfterDeadDependency(c, cfg, run.run_id);

    const { rows } = await c.query<{ natural_key: LegisFile; payload: LegisPayload }>(
      'SELECT natural_key, payload FROM ops.work_items WHERE kind = $1 AND natural_key = ANY($2::text[])',
      [cfg.kind, FILE_ORDER]
    );
    const armed = new Map(rows.map((r) => [r.natural_key, r.payload]));
    const body = async (file: LegisFile): Promise<Body> => {
      const sha256 = armed.get(file)?.sha256;
      if (typeof sha256 !== 'string') throw new Error(`legislators: ${file} is not armed with a body`);
      const got = fetched.get(file)!;
      return got.sha256 === sha256 ? got : { sha256, bytes: await readArchived(ctx.deps, c, sha256) };
    };

    const bodies = {} as Record<LegisFile, Body>;
    for (const file of FILE_ORDER) bodies[file] = await body(file);
    const parsed = parse.manifestOf(
      bodies,
      armed.get(LEGIS_FILES.historical)?.keepTermsEndingAfter ?? cutoff,
      armed.get(LEGIS_FILES.membership)?.congress ?? congress
    );
    fetched.clear();

    const m = legisManifests(cfg);
    const put = (which: keyof typeof m, keys: string[], rawSha256: string | null) =>
      putManifest(c, ctx.deps, { runId: run.run_id, source: m[which].source, scope: m[which].scope, keys, rawSha256 });
    await put('members', parsed.members, null); // two bodies: current and historical
    await put('committees', parsed.committees, parsed.committeesSha);
    await put('subcommittees', parsed.subcommittees, parsed.committeesSha);
    await put('assignments', parsed.assignments, parsed.membershipSha);
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The item (lanes 1–4)

/**
 * The database refused the data itself (SQLSTATE class 22, data exception, or 23, integrity constraint), or a
 * post-write count doesn't match the file: the same bytes fail the same way every time, so the item dead-letters on
 * its first attempt instead of spending its retries.
 */
export class LegisDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LegisDataError';
  }
}

/**
 * A file the membership file depends on is dead: waiting on it is pointless, so the membership file dead-letters at
 * once, naming it. The members enqueue re-arms it once none of its dependencies is dead (rearmAfterDeadDependency).
 */
export class LegisDependencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LegisDependencyError';
  }
}

/** The text a dead-dependency dead-letter carries in last_error, which the enqueue looks for. */
const DEAD_DEPENDENCY = 'a dependency is dead:';

/** The fields pg gives a server error. */
interface PgServerError {
  code: string;
  message: string;
  constraint?: string;
  detail?: string;
}

/** A pg server error of SQLSTATE class 22 or 23, or null. */
function dataRefusal(e: unknown): PgServerError | null {
  const code = e instanceof Error ? (e as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^2[23][0-9A-Z]{3}$/.test(code) ? (e as unknown as PgServerError) : null;
}

/** `writing {table}: SQLSTATE {code}, constraint {name}: {message} ({detail}); bioguide {…}`. */
function describeRefusal(what: string, pg: PgServerError, bioguides: string[]): string {
  return `${what}: SQLSTATE ${pg.code}${pg.constraint ? `, constraint ${pg.constraint}` : ''}: ${pg.message}` +
    (pg.detail ? ` (${pg.detail})` : '') +
    (bioguides.length > 0 ? `; bioguide${bioguides.length > 1 ? 's' : ''} ${listed(bioguides)}` : '');
}

/** One write statement; a class 22/23 refusal becomes a LegisDataError naming the table and what `culprits` finds. */
async function writeStep<T>(table: string, run: () => Promise<T>, culprits: (pg: PgServerError) => string[] = () => []): Promise<T> {
  try {
    return await run();
  } catch (e) {
    const pg = dataRefusal(e);
    if (!pg) throw e;
    throw new LegisDataError(describeRefusal(`writing ${table}`, pg, culprits(pg)));
  }
}

/**
 * The bioguides a refusal of the members or terms write points at, where it says: a bioguide in the failing row,
 * a member id (`ids`, member_terms rows carry it) in the failing row or key, or a missing state code.
 */
function culpritsAmong(rows: MemberRow[], ids: Map<string, string>) {
  return (pg: PgServerError): string[] => {
    const detail = pg.detail ?? '';
    const found = new Set<string>();
    for (const r of rows) if (detail.includes(r.bioguide)) found.add(r.bioguide);
    for (const [id, bioguide] of ids) if (detail.includes(id)) found.add(bioguide);
    const state = /^Key \(state_code\)=\((.*)\) is not present/.exec(detail)?.[1];
    if (state !== undefined) {
      for (const r of rows) if (r.stateCode === state || r.terms.some((t) => t.state === state)) found.add(r.bioguide);
    }
    return [...found].sort();
  };
}

const membersSql = `
  INSERT INTO members.members (
    bioguide_id, first_name, last_name, full_name, nickname, fec_ids, lis_member_id, icpsr_id, wikidata_id,
    ballotpedia_id, opensecrets_id, govtrack_id, thomas_id, votesmart_id, party, state_code, chamber, district,
    current_term_start, current_term_end, is_active, website_url, src_sha256)
  SELECT t.bioguide, t.first_name, t.last_name, t.full_name, t.nickname,
         ARRAY(SELECT jsonb_array_elements_text(t.fec_ids)), t.lis, t.icpsr, t.wikidata, t.ballotpedia,
         t.opensecrets, t.govtrack, t.thomas, t.votesmart, t.party, t.state_code, t.chamber, t.district,
         t.term_start, t.term_end, t.is_active, t.website_url, $23
    FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::jsonb[], $7::text[], $8::int[],
                $9::text[], $10::text[], $11::text[], $12::int[], $13::text[], $14::int[], $15::text[], $16::text[],
                $17::text[], $18::text[], $19::date[], $20::date[], $21::boolean[], $22::text[])
      AS t(bioguide, first_name, last_name, full_name, nickname, fec_ids, lis, icpsr, wikidata, ballotpedia,
           opensecrets, govtrack, thomas, votesmart, party, state_code, chamber, district, term_start, term_end,
           is_active, website_url)
  ON CONFLICT (bioguide_id) DO UPDATE SET
    first_name = EXCLUDED.first_name, last_name = EXCLUDED.last_name, full_name = EXCLUDED.full_name,
    nickname = EXCLUDED.nickname, fec_ids = EXCLUDED.fec_ids, lis_member_id = EXCLUDED.lis_member_id,
    icpsr_id = EXCLUDED.icpsr_id, wikidata_id = EXCLUDED.wikidata_id, ballotpedia_id = EXCLUDED.ballotpedia_id,
    opensecrets_id = EXCLUDED.opensecrets_id, govtrack_id = EXCLUDED.govtrack_id, thomas_id = EXCLUDED.thomas_id,
    votesmart_id = EXCLUDED.votesmart_id, party = EXCLUDED.party, state_code = EXCLUDED.state_code,
    chamber = EXCLUDED.chamber, district = EXCLUDED.district, current_term_start = EXCLUDED.current_term_start,
    current_term_end = EXCLUDED.current_term_end, is_active = EXCLUDED.is_active, website_url = EXCLUDED.website_url,
    src_sha256 = EXCLUDED.src_sha256, updated_at = NOW()
  -- src_sha256 isn't compared: a row whose data didn't change keeps the (older) file it was last written from.
  WHERE (members.members.first_name, members.members.last_name, members.members.full_name, members.members.nickname,
         members.members.fec_ids, members.members.lis_member_id, members.members.icpsr_id, members.members.wikidata_id,
         members.members.ballotpedia_id, members.members.opensecrets_id, members.members.govtrack_id,
         members.members.thomas_id, members.members.votesmart_id, members.members.party, members.members.state_code,
         members.members.chamber, members.members.district, members.members.current_term_start,
         members.members.current_term_end, members.members.is_active, members.members.website_url)
        IS DISTINCT FROM
        (EXCLUDED.first_name, EXCLUDED.last_name, EXCLUDED.full_name, EXCLUDED.nickname, EXCLUDED.fec_ids,
         EXCLUDED.lis_member_id, EXCLUDED.icpsr_id, EXCLUDED.wikidata_id, EXCLUDED.ballotpedia_id,
         EXCLUDED.opensecrets_id, EXCLUDED.govtrack_id, EXCLUDED.thomas_id, EXCLUDED.votesmart_id, EXCLUDED.party,
         EXCLUDED.state_code, EXCLUDED.chamber, EXCLUDED.district, EXCLUDED.current_term_start,
         EXCLUDED.current_term_end, EXCLUDED.is_active, EXCLUDED.website_url)`;

const deleteTermsSql = `
  DELETE FROM members.member_terms t USING members.members m
   WHERE t.member_id = m.id AND m.bioguide_id = ANY($1::text[])`;

const insertTermsSql = `
  INSERT INTO members.member_terms (member_id, chamber, state_code, district, senate_class, party, start_date, end_date,
                                    how, party_affiliations, src_sha256)
  SELECT m.id, t.chamber, t.state_code, t.district, t.senate_class, t.party, t.start_date, t.end_date, t.how, t.pa, $11
    FROM UNNEST($1::text[], $2::text[], $3::text[], $4::int[], $5::int[], $6::text[], $7::date[], $8::date[],
                $9::text[], $10::jsonb[])
      AS t(bioguide, chamber, state_code, district, senate_class, party, start_date, end_date, how, pa)
    JOIN members.members m ON m.bioguide_id = t.bioguide`;

/**
 * Members upserted on bioguide_id; each member's terms replaced (DELETE by member, then one INSERT). A refusal names
 * the member where the database's error lets us find them.
 */
async function writeMembers(c: Client, deps: Deps, rows: MemberRow[], sha256: string): Promise<{ terms: number }> {
  const col = <T>(f: (r: MemberRow) => T) => rows.map(f);
  const bioguides = col((r) => r.bioguide);
  await writeStep('members.members', () => c.query(membersSql, [
    bioguides, col((r) => r.firstName), col((r) => r.lastName), col((r) => r.fullName),
    col((r) => r.nickname), col((r) => JSON.stringify(r.fecIds)), col((r) => r.lisMemberId), col((r) => r.icpsrId),
    col((r) => r.wikidataId), col((r) => r.ballotpediaId), col((r) => r.opensecretsId), col((r) => r.govtrackId),
    col((r) => r.thomasId), col((r) => r.votesmartId), col((r) => r.party), col((r) => r.stateCode),
    col((r) => r.chamber), col((r) => r.district), col((r) => r.currentTermStart), col((r) => r.currentTermEnd),
    col((r) => r.isActive), col((r) => r.websiteUrl), sha256,
  ]), culpritsAmong(rows, new Map()));
  deps.faultPoint();
  // Member ids, so a refused term (its row and key show member_id) can be traced to its bioguide.
  const { rows: idRows } = await c.query<{ id: string; bioguide_id: string }>(
    'SELECT id::text, bioguide_id FROM members.members WHERE bioguide_id = ANY($1::text[])',
    [bioguides]
  );
  const ids = new Map(idRows.map((r) => [r.id, r.bioguide_id]));
  await c.query(deleteTermsSql, [bioguides]);
  const terms = rows.flatMap((r) => r.terms.map((t) => ({ bioguide: r.bioguide, ...t })));
  const tcol = <T>(f: (t: (typeof terms)[number]) => T) => terms.map(f);
  const { rowCount } = await writeStep('members.member_terms', () => c.query(insertTermsSql, [
    tcol((t) => t.bioguide), tcol((t) => t.chamber), tcol((t) => t.state), tcol((t) => t.district),
    tcol((t) => t.senateClass), tcol((t) => t.party), tcol((t) => t.start), tcol((t) => t.end), tcol((t) => t.how),
    tcol((t) => (t.partyAffiliations === null ? null : JSON.stringify(t.partyAffiliations))), sha256,
  ]), culpritsAmong(rows, ids));
  if ((rowCount ?? 0) !== terms.length) throw new LegisDataError(`wrote ${rowCount} of ${terms.length} terms`);
  return { terms: terms.length };
}

/** Committees upserted on code; subcommittees after their parents, linked by parent code. Never deleted. */
async function writeCommittees(c: Client, deps: Deps, rows: CommitteeRow[]): Promise<void> {
  const upsert = (parents: boolean) => `
    INSERT INTO members.committees (code, name, chamber, url, parent_committee_id)
    SELECT t.code, t.name, t.chamber, t.url, ${parents ? 'NULL::uuid' : 'p.id'}
      FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[]) AS t(code, name, chamber, url, parent)
      ${parents ? '' : 'JOIN members.committees p ON p.code = t.parent'}
    ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, chamber = EXCLUDED.chamber, url = EXCLUDED.url,
      parent_committee_id = EXCLUDED.parent_committee_id, updated_at = NOW()
    WHERE (members.committees.name, members.committees.chamber, members.committees.url, members.committees.parent_committee_id)
          IS DISTINCT FROM (EXCLUDED.name, EXCLUDED.chamber, EXCLUDED.url, EXCLUDED.parent_committee_id)`;
  const params = (rs: CommitteeRow[]) => [
    rs.map((r) => r.code), rs.map((r) => r.name), rs.map((r) => r.chamber), rs.map((r) => r.url), rs.map((r) => r.parentCode),
  ];
  // Every subcommittee comes from its parent's entry in the same file, so the join drops none.
  await writeStep('members.committees', () => c.query(upsert(true), params(rows.filter((r) => r.parentCode === null))));
  deps.faultPoint();
  await writeStep('members.committees (subcommittees)', () => c.query(upsert(false), params(rows.filter((r) => r.parentCode !== null))));
}

/**
 * The congress's assignments replaced by the file's: upserted on (member, committee, congress), then the congress's
 * rows the file no longer lists deleted. The row count is checked against the file before COMMIT.
 */
async function writeMemberships(c: Client, deps: Deps, rows: MembershipRow[], congress: number): Promise<void> {
  const codes = rows.map((r) => r.code);
  const bioguides = rows.map((r) => r.bioguide);
  await writeStep('members.committee_memberships', () => c.query(
    `INSERT INTO members.committee_memberships (member_id, committee_id, congress, side, rank, title)
     SELECT m.id, c.id, $1, t.side, t.rank, t.title
       FROM UNNEST($2::text[], $3::text[], $4::text[], $5::int[], $6::text[]) AS t(code, bioguide, side, rank, title)
       JOIN members.members m ON m.bioguide_id = t.bioguide
       JOIN members.committees c ON c.code = t.code
     ON CONFLICT (member_id, committee_id, congress) DO UPDATE
       SET side = EXCLUDED.side, rank = EXCLUDED.rank, title = EXCLUDED.title, updated_at = NOW()
       WHERE (members.committee_memberships.side, members.committee_memberships.rank, members.committee_memberships.title)
             IS DISTINCT FROM (EXCLUDED.side, EXCLUDED.rank, EXCLUDED.title)`,
    [congress, codes, bioguides, rows.map((r) => r.side), rows.map((r) => r.rank), rows.map((r) => r.title)]
  ));
  deps.faultPoint();
  await c.query(
    `DELETE FROM members.committee_memberships cm
      WHERE cm.congress = $1
        AND NOT EXISTS (SELECT 1 FROM UNNEST($2::text[], $3::text[]) AS t(code, bioguide)
                          JOIN members.members m ON m.bioguide_id = t.bioguide
                          JOIN members.committees c ON c.code = t.code
                         WHERE m.id = cm.member_id AND c.id = cm.committee_id)`,
    [congress, codes, bioguides]
  );
  const { rows: [{ n }] } = await c.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM members.committee_memberships WHERE congress = $1',
    [congress]
  );
  if (n !== rows.length) throw new LegisDataError(`congress ${congress} has ${n} assignments, the file ${rows.length}`);
}

/**
 * The files the membership file depends on that haven't succeeded at their current version: `dead` ones (they will
 * not succeed without a new version or a redrive, so waiting on them is pointless) and the rest (`waiting`: pending,
 * claimed or not armed yet). The historical file too: at the rollover, members who just left move there while the
 * membership file still lists them.
 */
async function unmetDependencies(c: Client, kind: string): Promise<{ dead: string[]; waiting: string[] }> {
  const { rows } = await c.query<{ f: string; status: string | null }>(
    `SELECT f, w.status FROM UNNEST($2::text[]) f
       LEFT JOIN ops.work_items w ON w.kind = $1 AND w.natural_key = f
      WHERE w.status IS DISTINCT FROM 'succeeded'
      ORDER BY f`,
    [kind, [LEGIS_FILES.current, LEGIS_FILES.committees, LEGIS_FILES.historical]]
  );
  return {
    dead: rows.filter((r) => r.status === 'dead').map((r) => r.f),
    waiting: rows.filter((r) => r.status !== 'dead').map((r) => r.f),
  };
}

/** Bioguides and committee codes the assignments name that aren't loaded (queried before BEGIN). */
async function unknownReferences(c: Client, rows: MembershipRow[]): Promise<{ bioguides: string[]; codes: string[] }> {
  const { rows: [r] } = await c.query<{ bioguides: string[]; codes: string[] }>(
    `SELECT ARRAY(SELECT DISTINCT b FROM UNNEST($1::text[]) b
                   WHERE NOT EXISTS (SELECT 1 FROM members.members m WHERE m.bioguide_id = b) ORDER BY b) AS bioguides,
            ARRAY(SELECT DISTINCT k FROM UNNEST($2::text[]) k
                   WHERE NOT EXISTS (SELECT 1 FROM members.committees c WHERE c.code = k) ORDER BY k) AS codes`,
    [rows.map((m) => m.bioguide), rows.map((m) => m.code)]
  );
  return r;
}

async function isUnchanged(c: Client, cfg: LegisConfig, file: string, sha256: string): Promise<boolean> {
  const { rows: [row] } = await c.query<{ current_sha256: string | null; parser_version: number }>(
    'SELECT current_sha256, parser_version FROM ops.source_files WHERE source = $1 AND natural_key = $2',
    [cfg.source, file]
  );
  return !!row && row.current_sha256 === sha256 && row.parser_version === parserVersionOf(cfg);
}

async function processFile(cfg: LegisConfig, item: WorkItem, c: Client, deps: Deps): Promise<void> {
  const file = item.natural_key as LegisFile;
  const payload = item.payload as Partial<LegisPayload>;
  const permanent = (message: string, error: new (m: string) => Error = LegisParseError) =>
    failPermanent(c, item.id, deps.workerId, new error(message), { log: deps.log });
  if (!FILE_ORDER.includes(file)) return void (await permanent(`unknown legislators file ${file}`));
  if (typeof payload.sha256 !== 'string') return void (await permanent(`${file}: the item is not armed with a body`));
  const sha256 = payload.sha256;

  if (file === LEGIS_FILES.membership) {
    const { dead, waiting } = await unmetDependencies(c, cfg.kind);
    if (dead.length > 0) {
      return void (await permanent(
        `${file}: ${DEAD_DEPENDENCY} ${dead.join(', ')} (re-armed with it: a new version or a redrive)`,
        LegisDependencyError
      ));
    }
    if (waiting.length > 0) {
      const budget = await waitBudget(c, item.run_id);
      const reason = `waiting for ${waiting.join(', ')} to succeed` +
        (budget === 'within' ? ''
          : budget === 'spent' ? ` (the ${DEPENDENCY_WAIT_BUDGET_SECONDS / 3600} h wait budget is spent: waits now count)`
            : ' (the run that armed it is no longer running: waits now count)');
      await defer(c, item.id, deps.workerId, reason, DEPENDENCY_DEFER_SECONDS, {
        log: deps.log, refundAttempt: budget === 'within',
      });
      return;
    }
  }

  // Skip rule 2: these bytes are already applied with this parser, unless the item was forced (reparse, rebuild).
  // Never for the membership file: ops.source_files records the bytes last applied, not the congress they went to,
  // and the roster congress can move either way (legislators-current.json moves on, or back; a body returns after a
  // newer one died), so "unchanged bytes" says nothing about the armed congress's rows. Its write is an idempotent
  // upsert (IS DISTINCT FROM) plus a prune, a few thousand rows, so rewriting it costs little and changes nothing
  // when the rows are already right.
  if (file !== LEGIS_FILES.membership && !payload.force && (await isUnchanged(c, cfg, file, sha256))) {
    await inTransaction(c, async () => {
      if ((await succeedMany(c, [item.id], deps.workerId, { skipped: 'unchanged' })) !== 1) {
        throw new Error(`lost the lease on ${item.kind} ${file}`);
      }
    });
    return;
  }

  const bytes = await readArchived(deps, c, sha256);
  let write: () => Promise<Record<string, unknown>>;
  try {
    if (file === LEGIS_FILES.current || file === LEGIS_FILES.historical) {
      const cutoff = payload.keepTermsEndingAfter;
      if (file === LEGIS_FILES.historical && typeof cutoff !== 'string') {
        return void (await permanent(`${file}: the item has no cutoff to keep people by`));
      }
      const rows = parseLegislators(bytes, file, cutoff, alsoKeepOf(cfg));
      write = async () => ({ members: rows.length, ...(await writeMembers(c, deps, rows, sha256)) });
    } else if (file === LEGIS_FILES.committees) {
      const rows = parseCommittees(bytes);
      write = async () => (await writeCommittees(c, deps, rows), { committees: rows.length });
    } else {
      const congress = payload.congress;
      if (typeof congress !== 'number' || !Number.isInteger(congress)) {
        return void (await permanent(`${file}: the item has no congress`));
      }
      const rows = parseMemberships(bytes);
      const unknown = await unknownReferences(c, rows);
      if (unknown.bioguides.length > 0 || unknown.codes.length > 0) {
        const parts = [
          unknown.bioguides.length ? `unknown bioguides ${listed(unknown.bioguides)}` : '',
          unknown.codes.length ? `unknown committee codes ${listed(unknown.codes)}` : '',
        ].filter(Boolean);
        await defer(c, item.id, deps.workerId, `${file}: ${parts.join('; ')}`, UNKNOWN_REFERENCE_DEFER_SECONDS, { log: deps.log });
        return;
      }
      write = async () => (await writeMemberships(c, deps, rows, congress), { congress, assignments: rows.length });
    }
  } catch (e) {
    if (e instanceof LegisParseError) return void (await permanent(e.message));
    throw e;
  }

  try {
    await inTransaction(c, async () => {
      const result = await write();
      await updateSourceFile(c, {
        source: cfg.source, naturalKey: file, sha256, parserVersion: parserVersionOf(cfg),
        upstreamVersion: item.version === null ? null : upstreamVersion(item.version), // the ETag alone
      });
      if ((await succeedMany(c, [item.id], deps.workerId, result)) !== 1) throw new Error(`lost the lease on ${item.kind} ${file}`);
    });
  } catch (e) {
    // Rolled back. The data itself was refused (or a count is off): the same bytes would fail every retry.
    if (e instanceof LegisDataError) return void (await permanent(`${file}: ${e.message}`, LegisDataError));
    const pg = dataRefusal(e);
    if (pg) return void (await permanent(describeRefusal(`${file}: writing`, pg, []), LegisDataError));
    throw e;
  }
}

/**
 * Whether the membership file's dependency waits still give their attempt back: only while the run that armed it is
 * still running and started less than DEPENDENCY_WAIT_BUDGET_SECONDS ago (outside a transaction). An item with no
 * run, or whose run has finished or failed, counts its waits at once.
 */
async function waitBudget(c: Client, runId: string | null): Promise<'within' | 'spent' | 'not-running'> {
  if (runId === null) return 'not-running';
  const { rows: [row] } = await c.query<{ running: boolean; within: boolean }>(
    `SELECT status = 'running' AS running, NOW() < started_at + make_interval(secs => $2) AS within
       FROM ops.ingest_runs WHERE run_id = $1`,
    [runId, DEPENDENCY_WAIT_BUDGET_SECONDS]
  );
  if (!row || !row.running) return 'not-running';
  return row.within ? 'within' : 'spent';
}

/** legis.file: one transaction per file; a batch is processed with the membership file last. */
export function legisHandler(cfg: LegisConfig): KindHandler {
  return {
    kind: cfg.kind,
    group: cfg.group,
    phase: cfg.phase,
    bucket: cfg.bucket,
    batch: 4,
    leaseSeconds: 720,
    async process(items, c, deps) {
      const ordered = [...items].sort(
        (a, b) => FILE_ORDER.indexOf(a.natural_key as LegisFile) - FILE_ORDER.indexOf(b.natural_key as LegisFile)
      );
      for (const item of ordered) await processFile(cfg, item, c, deps);
    },
  };
}

/** The kind and its four checks. The group's phase takes `legisEnqueue(cfg)` as its enqueue. */
export function registerLegislators(registry: Registry, cfg: LegisConfig): void {
  registry.registerKind(legisHandler(cfg));
  for (const check of legisChecks(cfg)) registry.registerCheck(cfg.group, check);
}
