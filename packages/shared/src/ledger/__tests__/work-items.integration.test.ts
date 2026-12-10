/**
 * ops.work_items against a real Postgres (docs/integration-test-requirements.md).
 *
 * The unit tests mock `query` and so can only assert what the SQL says. These assert what Postgres does. They run
 * when DATABASE_URL points at a migrated database (CI's service container, or a local pgvector/pgvector:pg17) and
 * skip, loudly, when it is unset, so the unit suite still runs offline.
 */
import { randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool, nodeDb, query, queryOne } from '../../utils/database';
import type { Queryable } from '../types';
import {
  claim,
  claimKinds,
  enqueue,
  enqueueMany,
  getQueueStats,
  defer,
  fail,
  failPermanent,
  reapExpiredLeases,
  succeedMany,
  upsertWork,
  type WorkItem,
} from '../work-items';
import { DATABASE_URL, requireDatabaseInCi } from './integration-db';

requireDatabaseInCi('ops.work_items');

/**
 * Release a client that may still be inside a transaction (a failed assertion skips its COMMIT). Back in the pool
 * mid-transaction, it could carry afterAll's cleanup into a transaction that is never committed.
 */
async function endTransaction(client: PoolClient): Promise<void> {
  await client.query('ROLLBACK').catch(() => undefined); // only warns when no transaction is open
  client.release();
}

describe.skipIf(!DATABASE_URL)('ops.work_items on real Postgres', () => {
  let db: Queryable;
  beforeAll(async () => {
    db = await nodeDb();
  });

  // Every test gets its own kind, so tests cannot see each other's rows and cleanup is exact.
  const kinds: string[] = [];
  const newKind = (label: string): string => {
    const kind = `it.${label}.${randomUUID()}`;
    kinds.push(kind);
    return kind;
  };

  afterAll(async () => {
    if (kinds.length > 0) {
      await query('DELETE FROM ops.work_items WHERE kind = ANY($1)', [kinds]);
    }
    await closePool();
  });

  it('#1 concurrent workers never claim the same row', async () => {
    const kind = newKind('contention');
    const ITEMS = 400;
    // Below the pool's max of 10, so every worker holds its own connection and the claims genuinely contend.
    // One connection issuing statements in turn cannot contend with itself.
    const WORKERS = 8;
    expect(await enqueueMany(db, kind, Array.from({ length: ITEMS }, (_, i) => ({ naturalKey: `item-${i}` })))).toBe(ITEMS);

    const claimedBy = new Map<string, string[]>();
    const worker = async (workerId: string): Promise<number> => {
      let batches = 0;
      for (;;) {
        const items = await claim(db, kind, workerId, { limit: 5, leaseSeconds: 300 });
        if (items.length === 0) return batches;
        batches++;
        for (const item of items) {
          claimedBy.set(item.id, [...(claimedBy.get(item.id) ?? []), workerId]);
        }
      }
    };
    const batchesPerWorker = await Promise.all(
      Array.from({ length: WORKERS }, (_, i) => worker(`worker-${i}`))
    );

    const doubleClaimed = [...claimedBy].filter(([, owners]) => owners.length > 1);
    expect(doubleClaimed).toEqual([]);
    expect(claimedBy.size).toBe(ITEMS);
    // Contention really happened: the work was spread over several workers, not drained by the first one.
    expect(batchesPerWorker.filter((n) => n > 0).length).toBeGreaterThan(1);

    // And the database agrees with what the workers were told: every row is claimed once, by its reported owner.
    const rows = await query<{ id: string; claimed_by: string; attempts: number; status: string }>(
      'SELECT id, claimed_by, attempts, status FROM ops.work_items WHERE kind = $1',
      [kind]
    );
    expect(rows).toHaveLength(ITEMS);
    for (const row of rows) {
      expect(row).toMatchObject({ status: 'claimed', attempts: 1, claimed_by: claimedBy.get(row.id)?.[0] });
    }
  });

  it('#2 a poison item whose worker always dies is dead-lettered at max_attempts, not re-claimed forever', async () => {
    const kind = newKind('poison');
    const MAX_ATTEMPTS = 3;
    await enqueue(db, kind, 'poison-pill', {}, { maxAttempts: MAX_ATTEMPTS });

    // The defect this pins looped forever, so bound the loop well past the limit and let the assertions say why.
    let claims = 0;
    for (let i = 0; i < MAX_ATTEMPTS + 5; i++) {
      const [item] = await claim(db, kind, `worker-${i}`, { leaseSeconds: 300 });
      if (!item) break;
      claims++;

      // The worker dies mid-job (OOM, deploy, spot reclaim): it never calls succeed() or fail(). Its lease runs out...
      await query(`UPDATE ops.work_items SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [item.id]);
      // ...and the reaper takes the row back. A zero backoff makes it claimable again at once, so the loop tests
      // attempt enforcement rather than waiting on the retry clock.
      await reapExpiredLeases(db, { baseBackoffMs: 0, kinds: [kind] });
    }

    const row = await queryOne<WorkItem>('SELECT * FROM ops.work_items WHERE kind = $1', [kind]);
    expect(row?.status).toBe('dead');
    expect(row?.attempts).toBe(MAX_ATTEMPTS);
    expect(claims).toBe(MAX_ATTEMPTS);
    expect(await claim(db, kind, 'late-worker')).toEqual([]);

    // The original defect also reported the crash loop as healthy pending work. Stats must say dead.
    const [stats] = await getQueueStats(db, kind);
    expect(stats).toMatchObject({ pending: 0, claimed: 0, dead: 1 });
  });

  it('upsertWork inserts new keys, re-arms changed versions (dead ones too), leaves same versions and claimed rows', async () => {
    const kind = newKind('upsert');
    const run1 = randomUUID();
    const run2 = randomUUID();
    const keys = ['same', 'succeeded', 'dead', 'pending', 'claimed'];
    const first = await upsertWork(
      db,
      kind,
      keys.map((naturalKey) => ({ naturalKey, version: 'v1', payload: { n: 1 } })),
      { runId: run1, maxAttempts: 3 }
    );
    expect(first).toEqual({ created: 5, rearmed: 0, skippedClaimed: [] });

    // Put each row in the state under test. 'pending' waits on a future run_after; 'dead' has burnt its attempts.
    const set = (key: string, sql: string) =>
      query(`UPDATE ops.work_items SET ${sql} WHERE kind = $1 AND natural_key = $2`, [kind, key]);
    await set('same', `status = 'succeeded', attempts = 1, result = '{"kept":true}'`);
    await set('succeeded', `status = 'succeeded', attempts = 2`);
    await set('dead', `status = 'dead', attempts = 3, last_error = 'boom', run_after = NOW() + INTERVAL '1 day'`);
    await set('pending', `attempts = 1, run_after = NOW() + INTERVAL '1 day', last_error = 'retrying'`);
    await set('claimed', `status = 'claimed', attempts = 1, claimed_by = 'w', lease_expires_at = NOW() + INTERVAL '5 minutes'`);
    const before = new Map(
      (await query<WorkItem>('SELECT * FROM ops.work_items WHERE kind = $1', [kind])).map((r) => [
        r.natural_key,
        r,
      ])
    );

    // The second batch crosses every case: unchanged, four changed, one new key with payload and priority omitted.
    const second = await upsertWork(
      db,
      kind,
      [
        { naturalKey: 'same', version: 'v1', payload: { n: 2 } },
        ...['succeeded', 'dead', 'pending', 'claimed'].map((naturalKey) => ({
          naturalKey,
          version: 'v2',
          payload: { n: 2 },
        })),
        { naturalKey: 'new', version: 'v2' },
      ],
      { runId: run2, maxAttempts: 3 }
    );
    expect(second).toEqual({ created: 1, rearmed: 3, skippedClaimed: ['claimed'] });

    const rows = await query<WorkItem & { seconds_until_run: number }>(
      `SELECT *, EXTRACT(EPOCH FROM (run_after - NOW()))::float AS seconds_until_run
         FROM ops.work_items WHERE kind = $1`,
      [kind]
    );
    const byKey = new Map(rows.map((r) => [r.natural_key, r]));
    const stored = (key: string) => {
      const { seconds_until_run: _, ...row } = byKey.get(key)!;
      return row;
    };

    // Same version: untouched, payload and run included.
    expect(stored('same')).toEqual(before.get('same'));
    // Claimed: never touched mid-flight; the caller hears about it through skippedClaimed.
    expect(stored('claimed')).toEqual(before.get('claimed'));
    for (const key of ['succeeded', 'dead', 'pending']) {
      expect(byKey.get(key)).toMatchObject({
        status: 'pending',
        attempts: 0,
        version: 'v2',
        payload: { n: 2 },
        run_id: run2,
        last_error: null,
      });
      expect(byKey.get(key)!.seconds_until_run).toBeLessThanOrEqual(0);
    }
    // WorkItem carries migration 015's columns.
    const fresh: WorkItem = byKey.get('new')!;
    expect([fresh.version, fresh.run_id]).toEqual(['v2', run2]);
    // COALESCE: an omitted payload and priority take the column defaults' values, not NULL.
    expect(byKey.get('new')).toMatchObject({
      status: 'pending',
      version: 'v2',
      payload: {},
      priority: 0,
      max_attempts: 3,
      run_id: run2,
    });
  });

  it('claimKinds drains kinds in list order, then by priority, and skips ineligible rows and other kinds', async () => {
    const first = newKind('kinds-first');
    const second = newKind('kinds-second');
    const other = newKind('kinds-other');
    // The second kind's items outrank the first's on priority; list order must still win.
    await enqueueMany(db, first, [{ naturalKey: 'f-lo', priority: 0 }, { naturalKey: 'f-hi', priority: 1 }]);
    await enqueueMany(db, second, [
      { naturalKey: 's-top', priority: 9 },
      { naturalKey: 's-mid', priority: 5 },
      { naturalKey: 's-low', priority: 1 },
    ]);
    await enqueueMany(db, other, [{ naturalKey: 'o', priority: 99 }]);
    // Ineligible rows of the first kind: exhausted attempts, and not yet due.
    await enqueue(db, first, 'f-exhausted', {}, { maxAttempts: 2, priority: 50 });
    await query(`UPDATE ops.work_items SET attempts = 2 WHERE kind = $1 AND natural_key = 'f-exhausted'`, [first]);
    await enqueue(db, first, 'f-later', {}, { priority: 50, runAfter: new Date(Date.now() + 3_600_000) });

    // A limit of 3 crosses the boundary between the two kinds: both of the first, then the second's best.
    const batch = await claimKinds(db, [first, second], 'lane-w', { limit: 3, leaseSeconds: 60 });
    expect(batch.map((i) => i.natural_key).sort()).toEqual(['f-hi', 'f-lo', 's-top']);
    for (const item of batch) {
      expect(item).toMatchObject({ status: 'claimed', claimed_by: 'lane-w', attempts: 1 });
    }

    const next = await claimKinds(db, [first, second], 'lane-w', { limit: 10, leaseSeconds: 60 });
    expect(next.map((i) => i.natural_key).sort()).toEqual(['s-low', 's-mid']);
    expect(await claimKinds(db, [first, second], 'lane-w', { limit: 10 })).toEqual([]);
  });

  it('#4 after a reap and reclaim, the original worker can neither succeed nor fail the item', async () => {
    const kind = newKind('fencing');
    await enqueue(db, kind, 'item');
    const [itemA] = await claim(db, kind, 'worker-A', { leaseSeconds: 300 });

    // A stalls past its lease; the reaper hands the item back and B claims it.
    await query(`UPDATE ops.work_items SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [itemA.id]);
    await reapExpiredLeases(db, { baseBackoffMs: 0, kinds: [kind] });
    const [itemB] = await claimKinds(db, [kind], 'worker-B', { leaseSeconds: 300 });
    expect(itemB?.id).toBe(itemA.id);

    // A wakes up and reports, while B still holds the item.
    expect(await succeedMany(db, [itemA.id], 'worker-A', { by: 'A' })).toBe(0);
    expect(await fail(db, itemA.id, 'worker-A', new Error('late'))).toBe('lost');
    expect(await queryOne('SELECT status, claimed_by, attempts, last_error FROM ops.work_items WHERE id = $1', [itemA.id]))
      .toEqual({ status: 'claimed', claimed_by: 'worker-B', attempts: 2, last_error: 'lease expired -- worker died mid-job' });

    // B finishes; A's late report still changes nothing.
    expect(await succeedMany(db, [itemB.id], 'worker-B', { by: 'B' })).toBe(1);
    expect(await succeedMany(db, [itemA.id], 'worker-A', { by: 'A' })).toBe(0);
    expect(await queryOne('SELECT status, claimed_by, result FROM ops.work_items WHERE id = $1', [itemA.id]))
      .toEqual({ status: 'succeeded', claimed_by: null, result: { by: 'B' } });
  });

  it('#4 a short succeedMany count inside the data transaction rolls the whole batch back', async () => {
    const kind = newKind('fencing-batch');
    await enqueueMany(db, kind, [{ naturalKey: 'kept' }, { naturalKey: 'lost' }]);
    const batch = await claim(db, kind, 'worker-A', { limit: 2, leaseSeconds: 300 });
    const lost = batch.find((i) => i.natural_key === 'lost')!;
    await query(`UPDATE ops.work_items SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [lost.id]);
    await reapExpiredLeases(db, { baseBackoffMs: 0, kinds: [kind] });
    await claim(db, kind, 'worker-B');

    // The lane's commit step: data writes and succeedMany in one transaction, rolled back on a short count.
    const client = await (await getPool()).connect();
    let count: number;
    try {
      await client.query('BEGIN');
      count = await succeedMany(client, batch.map((i) => i.id), 'worker-A');
      await client.query(count === batch.length ? 'COMMIT' : 'ROLLBACK');
    } finally {
      await endTransaction(client);
    }
    expect(count).toBe(1);

    const rows = await query<{ natural_key: string; status: string; claimed_by: string }>(
      'SELECT natural_key, status, claimed_by FROM ops.work_items WHERE kind = $1 ORDER BY natural_key',
      [kind]
    );
    // Nothing A did landed: its surviving item is still claimed (the reaper retries it), B's is still B's.
    expect(rows).toEqual([
      { natural_key: 'kept', status: 'claimed', claimed_by: 'worker-A' },
      { natural_key: 'lost', status: 'claimed', claimed_by: 'worker-B' },
    ]);
  });

  it('failPermanent dead-letters on the first attempt and only for the lease holder', async () => {
    const kind = newKind('permanent');
    await enqueue(db, kind, 'bad-file', {}, { maxAttempts: 5 });
    const [item] = await claim(db, kind, 'worker-A');

    expect(await failPermanent(db, item.id, 'someone-else', new Error('x'))).toBe('lost');
    expect(await failPermanent(db, item.id, 'worker-A', new Error('content mismatch'))).toBe('dead');
    expect(await queryOne('SELECT status, attempts, claimed_by, last_error FROM ops.work_items WHERE id = $1', [item.id]))
      .toEqual({ status: 'dead', attempts: 1, claimed_by: null, last_error: 'Error: content mismatch' });
    // Dead means dead: a reset run_after doesn't make it claimable.
    await query('UPDATE ops.work_items SET run_after = NOW() WHERE id = $1', [item.id]);
    expect(await claim(db, kind, 'worker-B')).toEqual([]);
  });

  it('defer reschedules by the delay, counts the attempt, and dead-letters when attempts run out', async () => {
    const kind = newKind('defer');
    await enqueue(db, kind, 'vote', {}, { maxAttempts: 2 });
    const [first] = await claim(db, kind, 'worker-A');

    expect(await defer(db, first.id, 'someone-else', 'unknown bioguide', 3600)).toBe('lost');
    expect(await defer(db, first.id, 'worker-A', 'unknown bioguide', 3600)).toBe('pending');
    const row = await queryOne<{ status: string; attempts: number; claimed_by: string | null; last_error: string; delay: number }>(
      `SELECT status, attempts, claimed_by, last_error, EXTRACT(EPOCH FROM (run_after - NOW()))::float AS delay
         FROM ops.work_items WHERE id = $1`,
      [first.id]
    );
    expect(row).toMatchObject({ status: 'pending', attempts: 1, claimed_by: null, last_error: 'unknown bioguide' });
    // Seconds, not milliseconds or hours: the delay lands within a few seconds of 3600.
    expect(row!.delay).toBeGreaterThan(3590);
    expect(row!.delay).toBeLessThanOrEqual(3600);
    expect(await claim(db, kind, 'worker-B')).toEqual([]);

    // The dependency still isn't there on the last attempt: dead, not another loop.
    await query('UPDATE ops.work_items SET run_after = NOW() WHERE id = $1', [first.id]);
    const [second] = await claim(db, kind, 'worker-B');
    expect(second.attempts).toBe(2);
    expect(await defer(db, second.id, 'worker-B', 'unknown bioguide', 3600)).toBe('dead');
    expect(await queryOne('SELECT status FROM ops.work_items WHERE id = $1', [first.id])).toEqual({ status: 'dead' });
  });

  it('defer with refundAttempt leaves attempts where they were before the claim, even on the last attempt', async () => {
    const kind = newKind('defer-refund');
    await enqueue(db, kind, 'membership', {}, { maxAttempts: 2 });
    // Five dependency waits in a row on a budget of 2: none counts, so none dead-letters.
    for (let i = 0; i < 5; i++) {
      await query('UPDATE ops.work_items SET run_after = NOW() WHERE kind = $1', [kind]);
      const [item] = await claim(db, kind, 'worker-A');
      expect(item.attempts).toBe(1);
      expect(await defer(db, item.id, 'worker-A', 'waiting for x', 60, { refundAttempt: true })).toBe('pending');
    }
    expect(await queryOne('SELECT status, attempts, last_error FROM ops.work_items WHERE kind = $1', [kind]))
      .toEqual({ status: 'pending', attempts: 0, last_error: 'waiting for x' });
    // The last attempt itself: attempts one short of the budget, so this claim reaches max_attempts. A counting
    // defer would dead-letter here; a refunding one must leave the item pending, one short of the budget again.
    await query('UPDATE ops.work_items SET run_after = NOW(), attempts = max_attempts - 1 WHERE kind = $1', [kind]);
    const [onLast] = await claim(db, kind, 'worker-A');
    expect(onLast.attempts).toBe(2);
    expect(await defer(db, onLast.id, 'worker-A', 'waiting for y', 60, { refundAttempt: true })).toBe('pending');
    expect(await queryOne('SELECT status, attempts, last_error FROM ops.work_items WHERE kind = $1', [kind]))
      .toEqual({ status: 'pending', attempts: 1, last_error: 'waiting for y' });
    await query('UPDATE ops.work_items SET attempts = 0 WHERE kind = $1', [kind]);
    // Fenced like the counting defer.
    await query('UPDATE ops.work_items SET run_after = NOW() WHERE kind = $1', [kind]);
    const [item] = await claim(db, kind, 'worker-A');
    expect(await defer(db, item.id, 'someone-else', 'r', 60, { refundAttempt: true })).toBe('lost');
    // The attempts it does count still dead-letter as before: the claim above is attempt 1, this one attempt 2.
    expect(await defer(db, item.id, 'worker-A', 'still missing', 60)).toBe('pending');
    await query('UPDATE ops.work_items SET run_after = NOW() WHERE kind = $1', [kind]);
    const [last] = await claim(db, kind, 'worker-A');
    expect(last.attempts).toBe(2);
    expect(await defer(db, last.id, 'worker-A', 'still missing', 60)).toBe('dead');
  });

  it('a reap limited to some kinds leaves every other kind\'s expired claims alone', async () => {
    // Concurrent suites share CI's one database (turbo runs packages in parallel): each reaps only its own kinds.
    const mine = newKind('reap-mine');
    const theirs = newKind('reap-theirs');
    await enqueue(db, mine, 'item');
    await enqueue(db, theirs, 'item');
    await claim(db, mine, 'worker-A', { leaseSeconds: 300 });
    await claim(db, theirs, 'worker-B', { leaseSeconds: 300 });
    await query(`UPDATE ops.work_items SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE kind = ANY($1)`, [[mine, theirs]]);

    expect(await reapExpiredLeases(db, { baseBackoffMs: 0, kinds: [mine] })).toEqual({ reclaimed: 1, deadLettered: 0 });
    const rows = await query<{ kind: string; status: string }>(
      'SELECT kind, status FROM ops.work_items WHERE kind = ANY($1) ORDER BY kind = $2 DESC',
      [[mine, theirs], mine]
    );
    expect(rows).toEqual([{ kind: mine, status: 'pending' }, { kind: theirs, status: 'claimed' }]);

    // Listed, it is reaped too. (Production passes no list and reaps every kind; a test can't, in a shared database.)
    await reapExpiredLeases(db, { baseBackoffMs: 0, kinds: [mine, theirs] });
    expect(await queryOne('SELECT status FROM ops.work_items WHERE kind = $1', [theirs])).toEqual({ status: 'pending' });
  });

  it('#15 NOW() is the transaction timestamp: a claim and a reap in one transaction see the same instant', async () => {
    // So the lane loop must not wrap a reap and a claim (or anything else that reads the clock) in one transaction:
    // inside it, no lease ever expires and no bucket ever refills.
    const kind = newKind('frozen-now');
    await enqueue(db, kind, 'item');
    const client = await (await getPool()).connect();
    let id: string;
    try {
      await client.query('BEGIN');
      const [item] = await claim(client, kind, 'lane-w', { leaseSeconds: 1 });
      id = item.id;
      await new Promise((resolve) => setTimeout(resolve, 1_200)); // the 1 s lease is now past on the wall clock

      await reapExpiredLeases(client, { baseBackoffMs: 0, kinds: [kind] });
      const seen = await client.query(
        'SELECT status, lease_expires_at < clock_timestamp() AS expired_by_wall_clock FROM ops.work_items WHERE id = $1',
        [id]
      );
      // Expired by the wall clock, yet the reap saw the claim's instant and left it alone.
      expect(seen.rows[0]).toEqual({ status: 'claimed', expired_by_wall_clock: true });
      await client.query('COMMIT');
    } finally {
      await endTransaction(client);
    }

    // Outside a transaction each statement reads the clock afresh, and the same reap takes the item back.
    await reapExpiredLeases(db, { baseBackoffMs: 0, kinds: [kind] });
    expect(await queryOne('SELECT status FROM ops.work_items WHERE id = $1', [id!])).toEqual({ status: 'pending' });
  });
});
