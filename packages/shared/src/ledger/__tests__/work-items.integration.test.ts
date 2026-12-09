/**
 * ops.work_items against a real Postgres (docs/integration-test-requirements.md).
 *
 * The unit tests mock `query` and so can only assert what the SQL says. These assert what Postgres does. They run
 * when DATABASE_URL points at a migrated database (CI's service container, or a local pgvector/pgvector:pg17) and
 * skip, loudly, when it is unset, so the unit suite still runs offline.
 */
import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, nodeDb, query, queryOne } from '../../utils/database';
import type { Queryable } from '../types';
import { claim, enqueue, enqueueMany, getQueueStats, reapExpiredLeases, type WorkItem } from '../work-items';
import { DATABASE_URL, requireDatabaseInCi } from './integration-db';

requireDatabaseInCi('ops.work_items');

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
      await reapExpiredLeases(db, { baseBackoffMs: 0 });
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
});
