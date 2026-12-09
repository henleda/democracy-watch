/**
 * ops.drain_lanes leases against a real Postgres. Each test leases lanes in private pools 'it.<uuid>' that it
 * inserts and deletes, so production's 'prod' lanes are never touched.
 */
import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool, nodeDb, query, queryOne } from '../../utils/database';
import type { Queryable } from '../types';
import { acquireLane, releaseLane } from '../work-items';
import { DATABASE_URL, requireDatabaseInCi } from './integration-db';

requireDatabaseInCi('ops.drain_lanes');

describe.skipIf(!DATABASE_URL)('ops.drain_lanes on real Postgres', () => {
  let db: Queryable;
  const pools: string[] = [];
  /** A private pool with lanes 1..n. */
  const newPool = async (lanes: number): Promise<string> => {
    const pool = `it.${randomUUID()}`;
    pools.push(pool);
    await query(
      'INSERT INTO ops.drain_lanes (pool, lane) SELECT $1, g FROM generate_series(1, $2::int) AS g',
      [pool, lanes]
    );
    return pool;
  };
  const holders = async (pool: string) =>
    query<{ lane: number; holder: string | null }>(
      'SELECT lane, holder FROM ops.drain_lanes WHERE pool = $1 ORDER BY lane',
      [pool]
    );

  beforeAll(async () => {
    db = await nodeDb();
  });

  afterAll(async () => {
    if (pools.length > 0) {
      await query('DELETE FROM ops.drain_lanes WHERE pool = ANY($1)', [pools]);
    }
    await closePool();
  });

  it('concurrent acquirers get distinct lanes, never more than the lane count, and only in their pool', async () => {
    const pool = await newPool(4);
    const neighbour = await newPool(4);
    // Six invocations race for LANES=3 of a 4-lane pool: the boundaries are lanes running out and lane 4.
    const got = await Promise.all(
      Array.from({ length: 6 }, (_, i) => acquireLane(db, pool, `inv-${i}`, { lanes: 3, leaseSeconds: 840 }))
    );

    const granted = got.filter((lane): lane is number => lane !== null);
    expect(granted.sort()).toEqual([1, 2, 3]);
    expect(got.filter((lane) => lane === null)).toHaveLength(3);

    const rows = await holders(pool);
    expect(rows.map((r) => r.holder === null)).toEqual([false, false, false, true]);
    // Each lane is held by the invocation that was told it got it.
    for (const row of rows.slice(0, 3)) {
      expect(got[Number(row.holder!.slice('inv-'.length))]).toBe(row.lane);
    }
    expect((await holders(neighbour)).every((r) => r.holder === null)).toBe(true);

    const lease = await queryOne<{ seconds: number }>(
      `SELECT EXTRACT(EPOCH FROM (lease_expires_at - NOW()))::float AS seconds
         FROM ops.drain_lanes WHERE pool = $1 AND lane = 1`,
      [pool]
    );
    expect(lease!.seconds).toBeGreaterThan(830);
    expect(lease!.seconds).toBeLessThanOrEqual(840);
  });

  it('release is fenced on the holder, and a released or expired lane is taken again, lowest first', async () => {
    const pool = await newPool(3);
    expect(await acquireLane(db, pool, 'a', { lanes: 3, leaseSeconds: 60 })).toBe(1);
    expect(await acquireLane(db, pool, 'b', { lanes: 3, leaseSeconds: 60 })).toBe(2);
    expect(await acquireLane(db, pool, 'c', { lanes: 3, leaseSeconds: 60 })).toBe(3);
    expect(await acquireLane(db, pool, 'd', { lanes: 3, leaseSeconds: 60 })).toBeNull();

    // A stale invocation can't free a lane someone else now holds.
    expect(await releaseLane(db, pool, 3, 'not-c')).toBe(false);
    await query(`UPDATE ops.drain_lanes SET updated_at = NOW() - INTERVAL '1 hour' WHERE pool = $1 AND lane = 3`, [pool]);
    expect(await releaseLane(db, pool, 3, 'c')).toBe(true);
    // The release stamps the row, so updated_at says when the lane was last given back.
    const released = await queryOne<{ age_seconds: number }>(
      `SELECT EXTRACT(EPOCH FROM (NOW() - updated_at))::float AS age_seconds FROM ops.drain_lanes WHERE pool = $1 AND lane = 3`,
      [pool]
    );
    expect(released!.age_seconds).toBeLessThan(60);
    expect(await releaseLane(db, pool, 3, 'c')).toBe(false);

    // b's invocation died without releasing: its lease runs out and lane 2 (lower than free lane 3) is reused.
    await query(
      `UPDATE ops.drain_lanes SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE pool = $1 AND lane = 2`,
      [pool]
    );
    expect(await acquireLane(db, pool, 'e', { lanes: 3, leaseSeconds: 60 })).toBe(2);
    expect(await acquireLane(db, pool, 'f', { lanes: 3, leaseSeconds: 60 })).toBe(3);
    // And b, waking late, can't release the lane e now holds.
    expect(await releaseLane(db, pool, 2, 'b')).toBe(false);
    expect((await holders(pool)).map((r) => r.holder)).toEqual(['a', 'e', 'f']);
  });

  it('never waits on a lane another session has locked: it takes the next free one', async () => {
    const pool = await newPool(2);
    const pg = await getPool();
    const holder = await pg.connect();
    const acquirer = await pg.connect();
    try {
      // Another invocation is mid-acquire on lane 1 (its row lock is held until it commits).
      await holder.query('BEGIN');
      await holder.query('SELECT lane FROM ops.drain_lanes WHERE pool = $1 AND lane = 1 FOR UPDATE', [pool]);

      // Waiting would surface as a lock timeout; skipping the locked row grants lane 2 at once.
      await acquirer.query('BEGIN');
      await acquirer.query("SET LOCAL lock_timeout = '1s'");
      expect(await acquireLane(acquirer, pool, 'second', { lanes: 2, leaseSeconds: 60 })).toBe(2);
      await acquirer.query('COMMIT');
    } finally {
      // ROLLBACK both, even after a failed assertion, so neither goes back to the pool mid-transaction.
      for (const client of [holder, acquirer]) {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    }
  });
});
