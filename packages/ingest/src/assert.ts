import { failPermanent, succeedMany, upsertWork, type UpsertWorkItem, type WorkItem } from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { emptyIsOk } from './calendar';
import { inTransaction } from './db';
import type { Deps, KindHandler } from './lanes';
import type { Registry } from './registry';
import { RunFailure, type Run } from './runs';

/** Keys per assert.chunk item: each anti-join stays well under 5 s. */
export const ASSERT_CHUNK_SIZE = 5_000;
/** Missing keys listed per assertion. */
export const MAX_MISSING_LISTED = 50;

/** SQL: chunks recorded so far in the ops.count_assertions row aliased `a` (0 when it has no chunks array). */
export const ASSERTION_CHUNKS_DONE_SQL = "COALESCE(jsonb_array_length(a.detail->'chunks'), 0)";

/**
 * SQL: is the ops.count_assertions row aliased `a` complete? A key-set row is complete once every chunk has
 * reported (until then it reads passed = false); a row without chunk bookkeeping always is. Never NULL: a row with
 * total_chunks but no chunks array is in progress, not invisible to both `complete` and `NOT complete`.
 */
export const ASSERTION_COMPLETE_SQL =
  `(a.detail->>'total_chunks' IS NULL OR ${ASSERTION_CHUNKS_DONE_SQL} = (a.detail->>'total_chunks')::int)`;

/** Payload of an assert.chunk item. */
export interface AssertChunkPayload {
  check: string;
  scope: string;
  chunk: number;
}

/** ops.count_assertions.detail of a key-set check. */
export interface KeySetDetail {
  /** Up to 50 missing keys, sorted. */
  missing: string[];
  missing_count: number;
  /** Chunks recorded so far. */
  chunks: number[];
  total_chunks: number;
  /** Whether an empty manifest may pass (meaningful only when expected is 0). */
  empty_ok: boolean;
}

/** govinfo BILLSTATUS's bill types: its scopes are `{congress}/{type}`. */
const BILL_TYPES = ['hr', 's', 'hjres', 'sjres', 'hconres', 'sconres', 'hres', 'sres'];
const BILL_SCOPE = new RegExp(`^(\\d+)/(?:${BILL_TYPES.join('|')})$`);

/**
 * An emptyIsOk rule. Scopes ending in `/{congress}/{session}` ('house/120/1', 'senate/120/2'): "zero so far" is fine
 * until Feb 15 of the session's year. BILLSTATUS scopes `{congress}/{type}` ('120/hr'): until Feb 15 of the
 * congress's first session year (a 404 on BILLSTATUS/120 is "zero so far" until 2027-02-15). Any other scope may
 * never be empty.
 */
export function sessionScopeEmptyIsOk(scope: string, observedAt: Date): boolean {
  const session = /\/(\d+)\/([12])$/.exec(scope);
  if (session) return emptyIsOk(Number(session[1]), Number(session[2]) as 1 | 2, observedAt);
  const bills = BILL_SCOPE.exec(scope);
  return bills ? emptyIsOk(Number(bills[1]), 1, observedAt) : false;
}

/**
 * Keys [chunk * size, (chunk + 1) * size) of a manifest body (one key per line), streamed: lines split across reads
 * are joined, and the stream is cancelled once the chunk is complete.
 */
export async function readManifestChunk(
  body: ReadableStream<Uint8Array>,
  chunk: number,
  size: number = ASSERT_CHUNK_SIZE
): Promise<string[]> {
  const start = chunk * size;
  const end = start + size;
  const keys: string[] = [];
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let line = 0;
  let partial = '';
  const take = (text: string) => {
    if (line >= start && line < end) keys.push(text);
    line++;
  };
  try {
    while (line < end) {
      const { value, done } = await reader.read();
      if (done) {
        if (partial !== '') take(partial);
        break;
      }
      const parts = (partial + value).split('\n');
      partial = parts.pop()!;
      for (const part of parts) {
        take(part);
        if (line >= end) break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return keys;
}

/**
 * The assert phase's enqueue step: for every manifest of the run and every check of its source, one assert.chunk
 * item per 5,000 keys (one for an empty manifest, which must still be judged) and the count_assertions row the
 * chunks fill in (passed = false until every chunk has reported). Nothing is silently left unasserted, so these fail
 * the run (unless its group declares `noManifests`): a run with no manifest at all; a check registered for the run's
 * group whose source the run recorded no manifest of (unless the check is `optional`), such as an enqueue the phase
 * forgot to call; a manifest whose source has no check.
 */
export async function enqueueAssertChunks(c: Client, run: Run, registry: Registry): Promise<void> {
  const { rows: manifests } = await c.query<{ source: string; scope: string; expected_count: string }>(
    'SELECT source, scope, expected_count FROM ops.source_manifests WHERE run_id = $1 ORDER BY source, scope',
    [run.run_id]
  );
  const group = registry.group(run.source_group);
  if (manifests.length === 0) {
    if (group.noManifests) return;
    throw new RunFailure(`no manifests recorded for run ${run.run_id}; nothing to assert`);
  }
  if (!group.noManifests) {
    const recorded = new Set(manifests.map((m) => m.source));
    const unrecorded = registry
      .checksForGroup(group.kindGroup ?? group.name)
      .filter((check) => !check.optional && !recorded.has(check.source))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (unrecorded.length > 0) {
      throw new RunFailure(
        `run ${run.run_id} recorded no manifest for registered check(s) ` +
          `${unrecorded.map((check) => `${check.name} (source ${check.source})`).join(', ')}; nothing would assert them`
      );
    }
  }
  const items: UpsertWorkItem[] = [];
  const rows: { check: string; scope: string; expected: number; detail: KeySetDetail }[] = [];
  for (const m of manifests) {
    const checks = registry.checksFor(m.source);
    if (checks.length === 0) throw new RunFailure(`no assertion check is registered for source ${m.source} (scope ${m.scope})`);
    const expected = Number(m.expected_count);
    const total = Math.max(1, Math.ceil(expected / ASSERT_CHUNK_SIZE));
    for (const check of checks) {
      for (let chunk = 0; chunk < total; chunk++) {
        items.push({
          naturalKey: `${run.run_id}/${check.name}/${m.scope}/${chunk}`,
          version: run.run_id,
          payload: { check: check.name, scope: m.scope, chunk } satisfies AssertChunkPayload,
        });
      }
      rows.push({
        check: check.name, scope: m.scope, expected,
        detail: { missing: [], missing_count: 0, chunks: [], total_chunks: total, empty_ok: false },
      });
    }
  }
  if (items.length === 0) return;
  await inTransaction(c, async () => {
    await c.query(
      `INSERT INTO ops.count_assertions (run_id, check_name, scope, expected, actual, passed, detail)
       SELECT $1, ch, sc, ex, 0, false, de FROM UNNEST($2::text[], $3::text[], $4::bigint[], $5::jsonb[]) AS t(ch, sc, ex, de)
       ON CONFLICT (run_id, check_name, scope) DO NOTHING`,
      [run.run_id, rows.map((r) => r.check), rows.map((r) => r.scope), rows.map((r) => r.expected), rows.map((r) => JSON.stringify(r.detail))]
    );
    await upsertWork(c, registry.assertKind, items, { runId: run.run_id, maxAttempts: 5 });
  });
}

/**
 * assert.chunk: stream the chunk's keys from the manifest in R2, anti-join them against the check's key query, and
 * fold the result into the assertion row in the same transaction as succeedMany (a chunk already recorded is not
 * counted twice). The row passes once every chunk has reported, no key is missing, and the set isn't empty unless
 * the check's emptyIsOk allows it at the manifest's created_at.
 */
export function assertChunkHandler(registry: Registry): KindHandler {
  return {
    kind: registry.assertKind,
    group: '*',
    phase: '*',
    bucket: null,
    batch: 4,
    leaseSeconds: 720,
    async process(items: WorkItem[], c: Client, deps: Deps): Promise<void> {
      for (const item of items) await assertChunk(item, c, deps, registry);
    },
  };
}

async function assertChunk(item: WorkItem, c: Client, deps: Deps, registry: Registry): Promise<void> {
  const { check: name, scope, chunk } = item.payload as unknown as AssertChunkPayload;
  const check = registry.check(name);
  if (!check || !item.run_id) {
    await failPermanent(c, item.id, deps.workerId, new Error(`assert.chunk: unknown check ${name} or no run`), { log: deps.log });
    return;
  }
  const { rows: [manifest] } = await c.query<{ expected_count: string; keys_r2_key: string | null; created_at: Date }>(
    'SELECT expected_count, keys_r2_key, created_at FROM ops.source_manifests WHERE run_id = $1 AND source = $2 AND scope = $3',
    [item.run_id, check.source, scope]
  );
  if (!manifest || !manifest.keys_r2_key) {
    await failPermanent(c, item.id, deps.workerId, new Error(`assert.chunk: no manifest for ${check.source} ${scope}`), { log: deps.log });
    return;
  }
  const expected = Number(manifest.expected_count);
  const want = Math.max(0, Math.min(ASSERT_CHUNK_SIZE, expected - chunk * ASSERT_CHUNK_SIZE));
  let keys: string[] = [];
  if (want > 0) {
    const object = await deps.raw.get(manifest.keys_r2_key);
    if (!object) throw new Error(`assert.chunk: manifest object ${manifest.keys_r2_key} is not in R2`);
    keys = await readManifestChunk(object.body, chunk);
  }
  if (keys.length !== want) {
    await failPermanent(c, item.id, deps.workerId, new Error(
      `assert.chunk: manifest ${manifest.keys_r2_key} chunk ${chunk} has ${keys.length} keys, expected ${want}`
    ), { log: deps.log });
    return;
  }
  const missing = keys.length === 0 ? [] : (
    await c.query<{ k: string }>(`SELECT k FROM UNNEST($1::text[]) k WHERE NOT EXISTS (${check.keyQuery})`, [keys])
  ).rows.map((r) => r.k);
  const emptyOk = check.emptyIsOk?.(scope, new Date(manifest.created_at)) ?? false;

  await inTransaction(c, async () => {
    const { rows: [row] } = await c.query<{ actual: string; detail: KeySetDetail }>(
      `SELECT actual, detail FROM ops.count_assertions WHERE run_id = $1 AND check_name = $2 AND scope = $3 FOR UPDATE`,
      [item.run_id, name, scope]
    );
    if (!row) throw new Error(`assert.chunk: no assertion row for ${name} ${scope}`);
    if (!row.detail.chunks.includes(chunk)) {
      const detail: KeySetDetail = {
        missing: [...row.detail.missing, ...missing].sort().slice(0, MAX_MISSING_LISTED),
        missing_count: row.detail.missing_count + missing.length,
        chunks: [...row.detail.chunks, chunk].sort((a, b) => a - b),
        total_chunks: row.detail.total_chunks,
        empty_ok: emptyOk,
      };
      const actual = Number(row.actual) + keys.length - missing.length;
      const complete = detail.chunks.length === detail.total_chunks;
      const passed = complete && detail.missing_count === 0 && actual === expected && (expected > 0 || emptyOk);
      await c.query(
        `UPDATE ops.count_assertions SET actual = $4, passed = $5, detail = $6::jsonb
          WHERE run_id = $1 AND check_name = $2 AND scope = $3`,
        [item.run_id, name, scope, actual, passed, JSON.stringify(detail)]
      );
    }
    if ((await succeedMany(c, [item.id], deps.workerId)) !== 1) {
      throw new Error(`lost the lease on ${item.kind} ${item.natural_key}`);
    }
  });
}
