/**
 * ops.work_items against a real Postgres (docs/integration-test-requirements.md).
 *
 * The unit tests mock `query` and so can only assert what the SQL says. These assert what Postgres does. They run
 * when DATABASE_URL points at a migrated database (CI's service container, or a local pgvector/pgvector:pg17) and
 * skip, loudly, when it is unset, so the unit suite still runs offline.
 */
import { randomUUID } from 'crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { closePool, query, queryOne } from '../../utils/database';
import { claim, enqueue, getQueueStats, reapExpiredLeases, type WorkItem } from '../work-items';
import { DATABASE_URL, requireDatabaseInCi } from './integration-db';

requireDatabaseInCi('ops.work_items');

describe.skipIf(!DATABASE_URL)('ops.work_items on real Postgres', () => {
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

  it('#2 a poison item whose worker always dies is dead-lettered at max_attempts, not re-claimed forever', async () => {
    const kind = newKind('poison');
    const MAX_ATTEMPTS = 3;
    await enqueue(kind, 'poison-pill', {}, { maxAttempts: MAX_ATTEMPTS });

    // The defect this pins looped forever, so bound the loop well past the limit and let the assertions say why.
    let claims = 0;
    for (let i = 0; i < MAX_ATTEMPTS + 5; i++) {
      const [item] = await claim(kind, `worker-${i}`, { leaseSeconds: 300 });
      if (!item) break;
      claims++;

      // The worker dies mid-job (OOM, deploy, spot reclaim): it never calls succeed() or fail(). Its lease runs out...
      await query(`UPDATE ops.work_items SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [item.id]);
      // ...and the reaper takes the row back. A zero backoff makes it claimable again at once, so the loop tests
      // attempt enforcement rather than waiting on the retry clock.
      await reapExpiredLeases({ baseBackoffMs: 0 });
    }

    const row = await queryOne<WorkItem>('SELECT * FROM ops.work_items WHERE kind = $1', [kind]);
    expect(row?.status).toBe('dead');
    expect(row?.attempts).toBe(MAX_ATTEMPTS);
    expect(claims).toBe(MAX_ATTEMPTS);
    expect(await claim(kind, 'late-worker')).toEqual([]);

    // The original defect also reported the crash loop as healthy pending work. Stats must say dead.
    const [stats] = await getQueueStats(kind);
    expect(stats).toMatchObject({ pending: 0, claimed: 0, dead: 1 });
  });
});
