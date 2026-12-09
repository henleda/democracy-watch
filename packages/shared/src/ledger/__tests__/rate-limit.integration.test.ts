/**
 * ops.rate_limit_buckets against a real Postgres (docs/integration-test-requirements.md).
 *
 * The unit tests can only check that refill and debit share one UPDATE. Whether that UPDATE is actually atomic
 * under contention is server behaviour, and it is the whole mechanism, so it is tested here.
 */
import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, nodeDb, query, queryOne } from '../../utils/database';
import type { Queryable } from '../types';
import { takeTokens, tryConsume, upsertBucket } from '../rate-limit';
import { DATABASE_URL, requireDatabaseInCi } from './integration-db';

requireDatabaseInCi('ops.rate_limit_buckets');

describe.skipIf(!DATABASE_URL)('ops.rate_limit_buckets on real Postgres', () => {
  let db: Queryable;
  beforeAll(async () => {
    db = await nodeDb();
  });

  const buckets: string[] = [];
  const newBucket = (label: string): string => {
    const key = `it.${label}.${randomUUID()}`;
    buckets.push(key);
    return key;
  };

  afterAll(async () => {
    if (buckets.length > 0) {
      await query('DELETE FROM ops.rate_limit_buckets WHERE bucket_key = ANY($1)', [buckets]);
    }
    await closePool();
  });

  it('#10 N concurrent tryConsume calls against a bucket of capacity C grant exactly C', async () => {
    const bucket = newBucket('contention');
    const CAPACITY = 10;
    const CALLS = 40; // N > C: the boundary under test is the bucket running dry mid-burst.
    // Refill so slow that the test's duration cannot mint even one extra token (0.0001/s x a few seconds).
    await upsertBucket(db, bucket, CAPACITY, 0.0001);

    // Concurrent calls over the pool's 10 connections, so the debits genuinely race for the same row.
    const results = await Promise.all(Array.from({ length: CALLS }, () => tryConsume(db, bucket)));

    expect(results.filter(Boolean)).toHaveLength(CAPACITY);
    const row = await queryOne<{ tokens: string }>(
      'SELECT tokens FROM ops.rate_limit_buckets WHERE bucket_key = $1',
      [bucket]
    );
    const tokens = Number(row?.tokens);
    expect(tokens).toBeGreaterThanOrEqual(0);
    expect(tokens).toBeLessThan(1);
  });

  it('takeTokens refuses more than the capacity untouched, and waits out a real refill for exactly the capacity', async () => {
    const bucket = newBucket('take');
    await upsertBucket(db, bucket, 2, 4);
    const balance = async () =>
      Number((await queryOne<{ tokens: string }>('SELECT tokens FROM ops.rate_limit_buckets WHERE bucket_key = $1', [bucket]))?.tokens);

    await expect(takeTokens(db, bucket, 3)).rejects.toThrow(/can never be satisfied/);
    expect(await balance()).toBe(2);

    expect(await takeTokens(db, bucket, 2)).toBe(0);
    // Dry now: two more tokens at 4/s is about 500 ms of real sleep (plus up to 50 ms jitter per wait).
    const waited = await takeTokens(db, bucket, 2);
    expect(waited).toBeGreaterThanOrEqual(400);
    expect(waited).toBeLessThan(1_500);
    expect(await balance()).toBeLessThan(1);
  });
});
