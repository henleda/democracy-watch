/**
 * The roll-call item pipeline the House (sources/house.ts) and the Senate (sources/senate.ts) share, parameterized by
 * a `RollChamber`: its keys and URLs, its parser, how its members are matched and its SQL. Per batch:
 *
 * 1. Per item (outside any transaction): fetch (or, forced, read back from R2), archive, skip if its bytes are
 *    already applied with this parser (rule 2), parse, and check that the document is the item's roll.
 * 2. One query (before BEGIN) finds the rolls naming members who can't be matched; they dead-letter at once.
 * 3. One transaction for the rest: roll_calls upserted in one statement (a class 22/23 refusal is isolated roll by
 *    roll with savepoints), ids read back by natural key, each roll's member rows upserted in one statement, unlisted
 *    members pruned, party totals replaced, the in-item count assertion, ops.source_files, fenced succeedMany. A roll
 *    the database won't take dead-letters and the rest are re-run; never a partial roll call.
 *
 * Also the arming policy both chambers share (rollVersion and its re-check window).
 */
import { defer, fail, failPermanent, succeedMany, type WorkItem } from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { archiveBytes, readArchived, updateSourceFile } from '../archive';
import { inTransaction } from '../db';
import { fetchSource, RangeNotHonouredError, ResponseTooLargeError, type ContentCheck } from '../fetch';
import type { Deps, KindHandler } from '../lanes';
import { RunFailure, type Run } from '../runs';

/** Rolls voted this many days before the run's date are re-armed on every run (version `…/recheck-{date}`). */
export const RECHECK_DAYS = 14;
/**
 * One roll's fetch, retries included. (fetchSource's per-attempt floor is 30 s, so this still allows two full
 * attempts.) Ten of them can outlast the lease, so the batch also has a fetch deadline (processBatch).
 */
const ROLL_FETCH_BUDGET_MS = 60_000;
/** A roll isn't fetched with less time than this left before the batch's fetch deadline: it is deferred instead. */
export const ROLL_FETCH_MIN_MS = 30_000;
/** The item lease. */
const ROLL_LEASE_SECONDS = 720;
/** What a batch keeps of its item lease for its writes after its last fetch. */
const WRITE_RESERVE_MS = 120_000;
/** Rolls per batch. */
export const ROLL_BATCH = 10;

/** last_error of a roll the batch had no time left to fetch (deferred, its attempt given back). */
export const FETCH_DEADLINE_PASSED = "the batch's fetch deadline passed before this roll was fetched";

/** A run's pinned congresses (the House and Senate enqueues). */
export function runCongresses(run: Run): number[] {
  const congresses = run.config.congresses;
  if (!Array.isArray(congresses) || congresses.length === 0 || !congresses.every((c) => Number.isInteger(c))) {
    throw new RunFailure(`run ${run.run_id} has no pinned congresses; the vote enqueues need them`);
  }
  return congresses as number[];
}

/** A pg server error of SQLSTATE class 22 or 23: the data itself was refused. */
export function dataRefusal(e: unknown): { code: string; message: string; constraint?: string } | null {
  const code = e instanceof Error ? (e as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^2[23][0-9A-Z]{3}$/.test(code)
    ? (e as unknown as { code: string; message: string; constraint?: string })
    : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Arming

/** What a roll item is armed with. `force` and `sha256` are also what IngestAdmin reparse merges in. */
export interface RollPayload {
  force?: boolean;
  sha256?: string;
}

/** An item as it was armed before this enqueue. */
export interface ArmedItem {
  version: string | null;
  status: string;
  payload: RollPayload;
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
): { version: string; payload: RollPayload } {
  const base = `p${parserVersion}`;
  const stale = applied ? applied.parserVersion !== parserVersion : parserOfVersion(armed?.version ?? null) !== parserVersion;
  const version = dueOn ? `${base}/recheck-${dueOn}` : !armed || stale ? base : armed.version ?? base;
  let payload: RollPayload = {};
  if (armed?.payload.force === true && armed.status !== 'succeeded' && typeof armed.payload.sha256 === 'string') {
    payload = { force: true, sha256: armed.payload.sha256 };
  } else if (applied && applied.parserVersion !== parserVersion) {
    payload = { force: true, sha256: applied.sha256 };
  }
  return { version, payload };
}

/** How these keys are armed now (ops.work_items) and what was applied for them (ops.source_files). */
export async function armState(
  c: Client,
  cfg: { kind: string; source: string },
  keys: string[]
): Promise<{ armed: Map<string, ArmedItem>; applied: Map<string, AppliedFile> }> {
  const { rows: armedRows } = await c.query<{ natural_key: string } & ArmedItem>(
    'SELECT natural_key, version, status, payload FROM ops.work_items WHERE kind = $1 AND natural_key = ANY($2::text[])',
    [cfg.kind, keys]
  );
  const { rows: appliedRows } = await c.query<{ natural_key: string; current_sha256: string; parser_version: number }>(
    `SELECT natural_key, current_sha256, parser_version FROM ops.source_files
      WHERE source = $1 AND natural_key = ANY($2::text[]) AND current_sha256 IS NOT NULL`,
    [cfg.source, keys]
  );
  return {
    armed: new Map(armedRows.map((r) => [r.natural_key, r])),
    applied: new Map(appliedRows.map((r) => [r.natural_key, { sha256: r.current_sha256, parserVersion: r.parser_version }])),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The item

/** What both chambers' parsed documents give the pipeline. */
export interface RollDoc {
  congress: number;
  session: 1 | 2;
  voteDate: string;
  totals: { sum: number };
  votes: { position: string; positionRaw: string; party: string }[];
}

/** A roll fetched (or read back), parsed and matched to its item. */
export interface Loaded<Id, Doc> {
  item: WorkItem;
  id: Id;
  url: string;
  sha256: string;
  /** The ETag (or Last-Modified) it was served with; null when read back from R2 or the chamber keeps none. */
  upstreamVersion: string | null;
  doc: Doc;
}

/**
 * One roll the database can't take as it is: it names a member who can't be matched (before the batch, or at write
 * time in a race), the database refused its data (SQLSTATE class 22 or 23), or the in-item count assertion failed.
 * The item dead-letters at once (retrying the same bytes changes nothing; the members phase of the same run has
 * already succeeded); the batch is rolled back and re-run without it. Each chamber names its own subclass.
 */
export class RollDataError extends Error {
  constructor(
    public readonly loaded: Loaded<unknown, unknown>,
    message: string
  ) {
    super(message);
    this.name = 'RollDataError';
  }
}

/** The common fields of a roll kind's config (HouseConfig, SenateConfig). */
export interface RollConfig<Doc> {
  /** 'vote.house'; tests use `it.<uuid>`. */
  kind: string;
  /** ops.source_files.source of the roll files. */
  source: string;
  /** Rate-limit bucket of the roll files; tests pass null. */
  bucket: string | null;
  group: string;
  phase: string;
  /** The parser version the items are armed and written with; the chamber's PARSER_VERSION unless a test bumps it. */
  parserVersion?: number;
  /** Default the chamber's parser; a test can alter what the parser returns. */
  parse?: (bytes: Uint8Array) => Doc;
}

/** What makes the pipeline the House's or the Senate's. */
export interface RollChamber<Id, Doc extends RollDoc, Members> {
  /** voting.roll_calls.chamber; also the savepoint, log event and error prefix. */
  chamber: 'house' | 'senate';
  /** The batch_refused log field ('rolls', 'votes') and the noun of error messages ('roll', 'vote'). */
  unit: string;
  noun: string;
  /** "not a {keyLabel} key". */
  keyLabel: string;
  parserVersion: number;
  parse: (bytes: Uint8Array) => Doc;
  /** The parser's error class: a parse error dead-letters the item; anything else is thrown. */
  ParseError: new (message: string) => Error;
  /** The chamber's RollDataError subclass. */
  dataError: (l: Loaded<Id, Doc>, message: string) => RollDataError;
  parseKey: (key: string) => Id | null;
  key: (id: Id) => string;
  /** The key of a roll_calls row (congress, session, roll_call_number). */
  rowKey: (congress: number, session: 1 | 2, number: number) => string;
  /** The id's congress, session and number, in voting.roll_calls' terms. */
  idColumns: (id: Id) => [number, number, number];
  url: (id: Id) => string;
  check: ContentCheck;
  maxBytes: number;
  /** The error a 'missing' fetch throws (transient); without one it is a non-ok status like any other. */
  missing?: (url: string) => Error;
  /** Keep the response's ETag and Last-Modified (archived, and the ETag or Last-Modified as the upstream version). */
  validators: boolean;
  /** Why the document isn't the item's roll, or null. */
  mismatch: (id: Id, doc: Doc, url: string) => string | null;
  /** The member ids of the document's rows (bioguides, lis_member_ids). */
  memberIds: (doc: Doc) => string[];
  /** One query: what is known about these member ids. */
  members: (c: Client, ids: string[]) => Promise<Members>;
  /** Why the roll can't be written for its members (with `suffix`), or null. */
  memberProblem: (l: Loaded<Id, Doc>, members: Members, suffix: string) => string | null;
  /** The message when the votes statement left members unmatched though memberProblem finds nothing. */
  unmatchedFallback: (l: Loaded<Id, Doc>, unmatched: number) => string;
  /**
   * Record the roll's vote date in a dead item's result (the House: its re-check re-arms dead rolls by that date, and
   * roll_calls has none for a roll never written). The Senate dates its votes from the menu instead.
   */
  recordDeadVoteDate: boolean;
  /** The roll_calls UNNEST upsert and its parameters for a batch. */
  upsertRollCallsSql: string;
  rollCallParams: (batch: Loaded<Id, Doc>[]) => unknown[];
  /** One roll's member rows: $1 roll_call_id, $2 member ids, $3 positions, $4 raw positions, $5 parties, $6 date. */
  upsertVotesSql: string;
  /** $1 roll_call_id, $2 the member ids the roll lists. */
  pruneVotesSql: string;
  /**
   * $1 roll_call_id: the roll's party totals from its stored vote rows, as an upsert that leaves a row whose counts
   * didn't change untouched (IS DISTINCT FROM), so a replay rewrites nothing. pruneTotalsSql then drops the parties
   * no stored row has any more.
   */
  partyTotalsSql: string;
  /** The in-item assertion: the document's member elements, and how its message names them and its sum. */
  elements: (doc: Doc) => number;
  elementsLabel: string;
  sumLabel: string;
}

const parserVersionOf = (cfg: RollConfig<unknown>, chamber: { parserVersion: number }): number =>
  cfg.parserVersion ?? chamber.parserVersion;

/** $1 roll_call_id: the party totals of parties none of the roll's stored vote rows has any more. */
const pruneTotalsSql = `
  DELETE FROM voting.roll_call_party_totals t
   WHERE t.roll_call_id = $1
     AND NOT EXISTS (SELECT 1 FROM voting.votes v WHERE v.roll_call_id = $1 AND v.party_at_vote = t.party)`;

/** RETURNING gives nothing for an unchanged row, so the ids are read back by natural key (a batch can mix congresses). */
const rollIdsSql = (chamber: string) => `
  SELECT id, congress, session, roll_call_number FROM voting.roll_calls
   WHERE chamber = '${chamber}'
     AND (congress, session, roll_call_number) IN (SELECT * FROM UNNEST($1::int[], $2::int[], $3::int[]))`;

/**
 * The roll-call kind: a batch of rolls, written in one transaction. Both chambers use the same batch size and lease.
 */
export function rollHandler<Id, Doc extends RollDoc, Members>(
  cfg: RollConfig<Doc>,
  ch: RollChamber<Id, Doc, Members>
): KindHandler {
  const pipeline = new RollPipeline(cfg, ch);
  return {
    kind: cfg.kind,
    group: cfg.group,
    phase: cfg.phase,
    bucket: cfg.bucket,
    batch: ROLL_BATCH,
    leaseSeconds: ROLL_LEASE_SECONDS,
    process: (items, c, deps) => pipeline.processBatch(items, c, deps),
  };
}

class RollPipeline<Id, Doc extends RollDoc, Members> {
  private readonly idsSql: string;

  constructor(
    private readonly cfg: RollConfig<Doc>,
    private readonly ch: RollChamber<Id, Doc, Members>
  ) {
    this.idsSql = rollIdsSql(ch.chamber);
  }

  private refusal(l: Loaded<Id, Doc>, pg: { code: string; message: string; constraint?: string }): RollDataError {
    return this.ch.dataError(
      l, `${this.ch.noun} ${this.ch.key(l.id)}: SQLSTATE ${pg.code}${pg.constraint ? `, constraint ${pg.constraint}` : ''}: ${pg.message}`
    );
  }

  /** Dead-letter a roll that parsed, recording its vote date in the item's result if the chamber wants it. */
  private async deadLetter(c: Client, deps: Deps, l: Loaded<Id, Doc>, error: Error): Promise<void> {
    const outcome = await failPermanent(c, l.item.id, deps.workerId, error, { log: deps.log });
    if (outcome !== 'dead' || !this.ch.recordDeadVoteDate) return;
    await c.query(
      `UPDATE ops.work_items SET result = jsonb_build_object('vote_date', $2::text) WHERE id = $1 AND status = 'dead'`,
      [l.item.id, l.doc.voteDate]
    );
  }

  /** One roll's statements after its roll_calls row; the chamber's RollDataError for anything that is this roll's fault. */
  private async writeRoll(c: Client, l: Loaded<Id, Doc>, rollCallId: string): Promise<void> {
    const { ch, cfg } = this;
    const { doc } = l;
    try {
      const ids = ch.memberIds(doc);
      const { rows: [{ unmatched }] } = await c.query<{ unmatched: number; written: number }>(ch.upsertVotesSql, [
        rollCallId, ids, doc.votes.map((v) => v.position), doc.votes.map((v) => v.positionRaw),
        doc.votes.map((v) => v.party), doc.voteDate,
      ]);
      if (unmatched > 0) {
        // A race with the pre-check (a member deleted since): name them. The transaction is rolled back after this.
        const problem = ch.memberProblem(l, await ch.members(c, ids), ' at write time');
        throw ch.dataError(l, problem ?? ch.unmatchedFallback(l, unmatched));
      }
      await c.query(ch.pruneVotesSql, [rollCallId, ids]);
      await c.query(ch.partyTotalsSql, [rollCallId]);
      await c.query(pruneTotalsSql, [rollCallId]);
      // The in-item assertion: stored rows = the document's member elements = its totals. Never a fixed number.
      const { rows: [{ n }] } = await c.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM voting.votes WHERE roll_call_id = $1',
        [rollCallId]
      );
      const elements = ch.elements(doc);
      if (n !== elements || n !== doc.totals.sum) {
        throw ch.dataError(
          l, `${ch.noun} ${ch.key(l.id)}: ${n} votes stored, ${elements} ${ch.elementsLabel}, ${ch.sumLabel} ${doc.totals.sum}`
        );
      }
      await updateSourceFile(c, {
        source: cfg.source, naturalKey: ch.key(l.id), sha256: l.sha256, upstreamVersion: l.upstreamVersion,
        parserVersion: parserVersionOf(cfg, ch),
      });
    } catch (e) {
      if (e instanceof RollDataError) throw e;
      const pg = dataRefusal(e);
      if (pg) throw this.refusal(l, pg);
      throw e;
    }
  }

  /**
   * The batch's roll_calls in one statement. If the database refuses it for its data (class 22 or 23; the parser's
   * checks should have caught it), the statement is rolled back to a savepoint and the rolls are written one by one,
   * each in its own savepoint, so the refusal is pinned on one roll (a RollDataError: the batch is re-run without
   * it), never on the whole batch.
   */
  private async upsertRollCallsIsolating(c: Client, deps: Deps, batch: Loaded<Id, Doc>[]): Promise<void> {
    const { ch } = this;
    await c.query(`SAVEPOINT ${ch.chamber}_roll_calls`);
    try {
      await c.query(ch.upsertRollCallsSql, ch.rollCallParams(batch));
      await c.query(`RELEASE SAVEPOINT ${ch.chamber}_roll_calls`);
      return;
    } catch (e) {
      const pg = dataRefusal(e);
      if (!pg) throw e;
      await c.query(`ROLLBACK TO SAVEPOINT ${ch.chamber}_roll_calls`);
      deps.log.warn(`${ch.chamber}_batch_refused`, { [ch.unit]: batch.length, sqlstate: pg.code });
    }
    for (const l of batch) {
      await c.query(`SAVEPOINT ${ch.chamber}_roll_call`);
      try {
        await c.query(ch.upsertRollCallsSql, ch.rollCallParams([l]));
      } catch (e) {
        const pg = dataRefusal(e);
        if (pg) throw this.refusal(l, pg);
        throw e;
      }
      await c.query(`RELEASE SAVEPOINT ${ch.chamber}_roll_call`);
    }
    // Every roll went in alone (the refusal needed two of them together): the batch's rows are all written.
  }

  /** The batch's writes, inside its transaction: roll_calls, ids, then each roll; succeedMany fenced. */
  private async writeBatch(c: Client, deps: Deps, batch: Loaded<Id, Doc>[]): Promise<void> {
    const { ch, cfg } = this;
    await this.upsertRollCallsIsolating(c, deps, batch);
    deps.faultPoint();
    const columns = batch.map((l) => ch.idColumns(l.id));
    const { rows } = await c.query<{ id: string; congress: number; session: number; roll_call_number: number }>(this.idsSql, [
      columns.map((x) => x[0]), columns.map((x) => x[1]), columns.map((x) => x[2]),
    ]);
    const ids = new Map(rows.map((r) => [ch.rowKey(r.congress, r.session as 1 | 2, r.roll_call_number), r.id]));
    for (const l of batch) {
      const id = ids.get(ch.key(l.id));
      if (!id) throw new Error(`${ch.chamber}: roll_calls has no row for ${ch.key(l.id)} after the upsert`);
      await this.writeRoll(c, l, id);
    }
    const done = await succeedMany(c, batch.map((l) => l.item.id), deps.workerId);
    if (done !== batch.length) throw new Error(`lost the lease on ${batch.length - done} of ${batch.length} ${cfg.kind} items`);
  }

  /**
   * Fetch (or, forced, read back from R2), archive, skip-if-unchanged, parse and match one item. Returns the loaded roll,
   * or null: the item was failed, deferred or dead-lettered here, or (pushed onto `skipped`) its bytes are already
   * applied. A roll that would have to be fetched with less than ROLL_FETCH_MIN_MS left before `deadline` (epoch ms on
   * deps.now's clock) is deferred at once with its attempt given back: it is next in line, not broken.
   */
  private async load(item: WorkItem, c: Client, deps: Deps, skipped: WorkItem[], deadline: number): Promise<Loaded<Id, Doc> | null> {
    const { ch, cfg } = this;
    const permanent = (message: string) =>
      failPermanent(c, item.id, deps.workerId, new ch.ParseError(message), { log: deps.log });
    const id = ch.parseKey(item.natural_key);
    if (!id) {
      await permanent(`not a ${ch.keyLabel} key: ${item.natural_key}`);
      return null;
    }
    const url = ch.url(id);
    const payload = item.payload as RollPayload;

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
        // checks.senate makes fetchSource use redirect 'manual', so a missing Senate vote is its 301, never the HTML page.
        const res = await fetchSource(deps, c, {
          url, bucket: cfg.bucket, kind: cfg.kind, naturalKey: item.natural_key, runId: item.run_id, check: ch.check,
          maxBytes: ch.maxBytes, retry: { maxTotalMs: Math.min(ROLL_FETCH_BUDGET_MS, left) },
        });
        if (res.status === 'missing' && ch.missing) throw ch.missing(url);
        if (res.status !== 'ok') throw new Error(`${ch.chamber}: ${url} answered HTTP ${res.httpStatus}`);
        // The Clerk sends no validators, so there is no upstream version to record.
        const etag = ch.validators ? res.headers.get('etag') : null;
        const lastModified = ch.validators ? res.headers.get('last-modified') : null;
        upstreamVersion = etag ?? lastModified;
        const archived = await archiveBytes(deps, c, {
          bytes: res.bytes!, url, contentType: res.headers.get('content-type'), etag, lastModified,
          source: cfg.source, naturalKey: item.natural_key, parserVersion: parserVersionOf(cfg, ch),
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
      // Final: a body past maxBytes (or a Range not honoured) comes back the same on every retry.
      if (e instanceof ResponseTooLargeError || e instanceof RangeNotHonouredError) {
        await failPermanent(c, item.id, deps.workerId, e, { log: deps.log });
        return null;
      }
      // Transient (the House's 65-byte body on every attempt, a 301 for a listed Senate vote, the network, R2): this
      // item alone is retried later. fail() logs it (work_item_failed, with the error's class).
      await fail(c, item.id, deps.workerId, e, { log: deps.log });
      return null;
    }

    let doc: Doc;
    try {
      doc = (cfg.parse ?? ch.parse)(bytes);
    } catch (e) {
      if (!(e instanceof ch.ParseError)) throw e;
      await permanent(`${item.natural_key}: ${e.message}`);
      return null;
    }
    // The document says which roll it is; the URL must agree.
    const mismatch = ch.mismatch(id, doc, url);
    if (mismatch !== null) {
      await permanent(mismatch);
      return null;
    }
    return { item, id, url, sha256, upstreamVersion, doc };
  }

  async processBatch(items: WorkItem[], c: Client, deps: Deps): Promise<void> {
    const { ch, cfg } = this;
    // Ten rolls at up to a minute each can outlast both the lane's wall budget and the items' lease: fetching stops in
    // time for the writes to end inside both.
    const deadline = Math.min(
      deps.fetchDeadline ?? Number.POSITIVE_INFINITY,
      deps.now().getTime() + ROLL_LEASE_SECONDS * 1000 - WRITE_RESERVE_MS
    );
    const skipped: WorkItem[] = [];
    const loaded: Loaded<Id, Doc>[] = [];
    for (const item of items) {
      const l = await this.load(item, c, deps, skipped, deadline);
      if (l) loaded.push(l);
    }
    if (skipped.length > 0) {
      await inTransaction(c, async () => {
        const done = await succeedMany(c, skipped.map((i) => i.id), deps.workerId, { skipped: 'unchanged' });
        if (done !== skipped.length) throw new Error(`lost the lease on ${skipped.length - done} skipped ${cfg.kind} items`);
      });
    }

    // A roll naming a member who can't be matched dead-letters at once: the members phase of this run has already
    // succeeded, so waiting would only hold the run up. The run fails naming it; the re-checks re-arm it (by then a
    // later legislators file may list the member). The rest proceed.
    const members = await ch.members(c, loaded.flatMap((l) => ch.memberIds(l.doc)));
    let batch: Loaded<Id, Doc>[] = [];
    for (const l of loaded) {
      const problem = ch.memberProblem(l, members, '');
      if (problem === null) batch.push(l);
      else await this.deadLetter(c, deps, l, ch.dataError(l, problem));
    }

    // One transaction for the batch; a roll the database won't take is taken out and the rest re-run, never a partial
    // roll call.
    while (batch.length > 0) {
      try {
        await inTransaction(c, () => this.writeBatch(c, deps, batch));
        return;
      } catch (e) {
        if (!(e instanceof RollDataError)) throw e;
        batch = batch.filter((l) => l !== e.loaded);
        await this.deadLetter(c, deps, e.loaded as Loaded<Id, Doc>, e);
      }
    }
  }
}
