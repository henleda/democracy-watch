import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeDb } from './fake-db';
import {
  enqueue,
  enqueueMany,
  claim,
  claimKinds,
  succeed,
  succeedMany,
  fail,
  failPermanent,
  defer,
  reapExpiredLeases,
  extendLease,
  redriveDeadItems,
  getQueueStats,
  upsertWork,
  acquireLane,
  releaseLane,
} from '../work-items';

const mockQuery = vi.fn();
const db = fakeDb(mockQuery);

beforeEach(() => {
  mockQuery.mockReset();
});

describe('enqueue', () => {
  it('reports true for a new row', async () => {
    mockQuery.mockResolvedValue([{ id: 'a' }]);
    await expect(enqueue(db, 'congress.bill.fetch', '118/hr/1234')).resolves.toBe(true);
  });

  it('reports false for a duplicate — idempotency is the UNIQUE constraint', async () => {
    mockQuery.mockResolvedValue([]); // ON CONFLICT DO NOTHING returned nothing
    await expect(enqueue(db, 'congress.bill.fetch', '118/hr/1234')).resolves.toBe(false);

    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/ON CONFLICT \(kind, natural_key\) DO NOTHING/);
  });
});

describe('enqueueMany', () => {
  it('is a no-op on an empty list without touching the database', async () => {
    await expect(enqueueMany(db, 'k', [])).resolves.toBe(0);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns only NEWLY created rows, so re-running a backfill reports 0', async () => {
    mockQuery.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    const created = await enqueueMany(db, 'congress.bill.fetch', [
      { naturalKey: '118/hr/1' },
      { naturalKey: '118/hr/2' },
      { naturalKey: '118/hr/3' },
    ]);
    expect(created).toBe(2);
  });

  it('sends parallel arrays to UNNEST rather than N statements', async () => {
    mockQuery.mockResolvedValue([]);
    await enqueueMany(db, 'k', [
      { naturalKey: 'a', payload: { x: 1 } },
      { naturalKey: 'b', payload: { x: 2 } },
    ]);

    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/UNNEST\(\$2::text\[\], \$3::text\[\], \$4::int\[\]\)/);
    expect(params[1]).toEqual(['a', 'b']);
    expect(params[2]).toEqual(['{"x":1}', '{"x":2}']);
  });
});

describe('claim', () => {
  it('uses FOR UPDATE SKIP LOCKED so concurrent workers never collide', async () => {
    mockQuery.mockResolvedValue([]);
    await claim(db, 'congress.bill.fetch', 'worker-1');

    const [sql] = mockQuery.mock.calls[0];
    // Without SKIP LOCKED, workers serialize on the head of the queue.
    expect(sql).toMatch(/FOR UPDATE SKIP LOCKED/);
  });

  it('increments attempts at CLAIM time, not on failure', async () => {
    mockQuery.mockResolvedValue([]);
    await claim(db, 'k', 'worker-1');

    const [sql] = mockQuery.mock.calls[0];
    // A worker killed mid-job never reports failure. Counting at claim time is
    // what stops a poison item being retried forever by successive dying workers.
    expect(sql).toMatch(/attempts = attempts \+ 1/);
  });

  it('sets a bounded lease', async () => {
    mockQuery.mockResolvedValue([]);
    await claim(db, 'k', 'worker-1', { leaseSeconds: 120, limit: 5 });

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/lease_expires_at = NOW\(\) \+ \(\$3 \* INTERVAL '1 second'\)/);
    expect(params).toEqual(['k', 'worker-1', 120, 5]);
  });

  it('refuses to hand out a row at max_attempts — the dying-worker fix', async () => {
    // Enforcing the budget only in fail() is useless for the case the lease
    // exists to handle: a worker killed mid-job never calls fail(), so nothing
    // would ever read the count it incremented.
    mockQuery.mockResolvedValue([]);
    await claim(db, 'k', 'w');
    expect(mockQuery.mock.calls[0][0]).toMatch(/AND attempts < max_attempts/);
  });

  it('only considers rows whose run_after has arrived', async () => {
    mockQuery.mockResolvedValue([]);
    await claim(db, 'k', 'w');
    expect(mockQuery.mock.calls[0][0]).toMatch(/run_after <= NOW\(\)/);
  });

  it('returns claimed items to the caller', async () => {
    mockQuery.mockResolvedValue([{ id: 'x', kind: 'k', natural_key: 'n', attempts: 1 }]);
    const items = await claim(db, 'k', 'w');
    expect(items).toHaveLength(1);
    expect(items[0].id).toBe('x');
  });
});

describe('fail', () => {
  it('reschedules with backoff while attempts remain', async () => {
    mockQuery.mockResolvedValue([{ status: 'pending', attempts: 2, kind: 'k' }]);
    await expect(fail(db, 'id-1', 'w1', new Error('upstream 503'))).resolves.toBe('pending');
  });

  it('dead-letters once attempts reach max_attempts', async () => {
    mockQuery.mockResolvedValue([{ status: 'dead', attempts: 5, kind: 'k' }]);
    await expect(fail(db, 'id-1', 'w1', new Error('still broken'))).resolves.toBe('dead');
  });

  it('jitters the retry so a mass failure does not retry in lockstep', async () => {
    mockQuery.mockResolvedValue([{ status: 'pending', attempts: 1, kind: 'k' }]);
    await fail(db, 'id-1', 'w1', new Error('x'));

    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/RANDOM\(\)/);
    expect(sql).toMatch(/POWER\(2, LEAST\(attempts, 10\)\)/); // capped exponent
  });

  it('truncates a huge error so one bad row cannot bloat the table', async () => {
    mockQuery.mockResolvedValue([{ status: 'pending', attempts: 1, kind: 'k' }]);
    await fail(db, 'id-1', 'w1', new Error('x'.repeat(50_000)));

    const params = mockQuery.mock.calls[0][1];
    expect(params[3].length).toBeLessThanOrEqual(4000);
  });

  it('handles a non-Error throw without crashing the worker', async () => {
    mockQuery.mockResolvedValue([{ status: 'pending', attempts: 1, kind: 'k' }]);
    await expect(fail(db, 'id-1', 'w1', 'a bare string')).resolves.toBe('pending');
    expect(mockQuery.mock.calls[0][1][3]).toBe('a bare string');
  });

  it('reports "lost" rather than rewriting state it no longer owns', async () => {
    // The guarded UPDATE matched nothing: this worker's lease was reaped and
    // the item re-claimed by someone else.
    mockQuery.mockResolvedValue([]);
    await expect(fail(db, 'id-1', 'stale-worker', new Error('x'))).resolves.toBe('lost');
  });

  it('is fenced on claimed_by', async () => {
    mockQuery.mockResolvedValue([{ status: 'pending', attempts: 1, kind: 'k' }]);
    await fail(db, 'id-1', 'worker-7', new Error('x'));
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/AND status = 'claimed'/);
    expect(sql).toMatch(/AND claimed_by = \$5/);
    expect(params[4]).toBe('worker-7');
  });
});

describe('reapExpiredLeases', () => {
  it('returns expired claims to pending — the fix for silent queue stalls', async () => {
    mockQuery.mockResolvedValue([
      { id: 'a', kind: 'congress.bill.fetch', attempts: 1, max_attempts: 5, status: 'pending' },
      { id: 'b', kind: 'congress.bill.fetch', attempts: 2, max_attempts: 5, status: 'pending' },
    ]);

    await expect(reapExpiredLeases(db)).resolves.toEqual({ reclaimed: 2, deadLettered: 0 });

    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/WHERE status = 'claimed'/);
    expect(sql).toMatch(/lease_expires_at < NOW\(\)/);
  });

  it('DEAD-LETTERS an exhausted row instead of resurrecting it forever', async () => {
    // The critical defect: a poison item that OOM-kills its worker never
    // reaches fail(), so if the reaper returned it to 'pending' unconditionally
    // it would be re-claimed forever while getQueueStats showed it as healthy
    // pending work.
    mockQuery.mockResolvedValue([
      { id: 'poison', kind: 'k', attempts: 5, max_attempts: 5, status: 'dead' },
      { id: 'ok', kind: 'k', attempts: 1, max_attempts: 5, status: 'pending' },
    ]);

    await expect(reapExpiredLeases(db)).resolves.toEqual({ reclaimed: 1, deadLettered: 1 });

    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(
      /status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'pending' END/
    );
  });

  it('applies backoff on the reap path, so a poison item cannot head-of-line block', async () => {
    // Without this the reaped row keeps its original run_after and, because the
    // claim ORDER BY is (priority DESC, run_after, created_at), sorts back to
    // the head of its kind every tick and starves everything else.
    mockQuery.mockResolvedValue([]);
    await reapExpiredLeases(db);

    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/run_after = CASE/);
    expect(sql).toMatch(/RANDOM\(\)/);
    expect(sql).toMatch(/POWER\(2, LEAST\(attempts, 10\)\)/);
  });

  it('reaps every kind by default, and only the listed kinds when given', async () => {
    mockQuery.mockResolvedValue([]);
    await reapExpiredLeases(db);
    await reapExpiredLeases(db, { kinds: ['it.a', 'it.b'] });

    const [[sql, allParams], [, someParams]] = mockQuery.mock.calls;
    expect(sql).toMatch(/\(\$3::text\[\] IS NULL OR kind = ANY\(\$3::text\[\]\)\)/);
    expect(allParams[2]).toBeNull();
    expect(someParams[2]).toEqual(['it.a', 'it.b']);
  });

  it('is quiet when there is nothing to reap', async () => {
    mockQuery.mockResolvedValue([]);
    await expect(reapExpiredLeases(db)).resolves.toEqual({ reclaimed: 0, deadLettered: 0 });
  });
});

describe('extendLease', () => {
  it('only extends an item this worker still owns', async () => {
    mockQuery.mockResolvedValue([{ id: 'x' }]);
    await expect(extendLease(db, 'x', 'w1', 600)).resolves.toBe(true);
    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/AND status = 'claimed'/);
    expect(sql).toMatch(/AND claimed_by = \$2/);
  });

  it('reports false when the lease was already reaped out from under it', async () => {
    mockQuery.mockResolvedValue([]);
    await expect(extendLease(db, 'x', 'w1')).resolves.toBe(false);
  });
});

describe('succeed', () => {
  it('is fenced on claimed_by so a zombie worker cannot finish a re-claimed item', async () => {
    mockQuery.mockResolvedValue([{ id: 'x' }]);
    await expect(succeed(db, 'x', 'worker-3', { rows: 1 })).resolves.toBe(true);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/AND status = 'claimed'/);
    expect(sql).toMatch(/AND claimed_by = \$2/);
    expect(params[1]).toBe('worker-3');
  });

  it('reports false when the claim was lost, so the caller discards its work', async () => {
    mockQuery.mockResolvedValue([]);
    await expect(succeed(db, 'x', 'stale-worker')).resolves.toBe(false);
  });
});

describe('redriveDeadItems', () => {
  it('grants a fresh attempt budget relative to attempts already made', async () => {
    mockQuery.mockResolvedValue([{ id: 'a' }]);
    await redriveDeadItems(db, 'congress.bill.fetch', 3);

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/max_attempts = attempts \+ \$2/);
    expect(sql).toMatch(/run_after = NOW\(\)/);
    expect(params).toEqual(['congress.bill.fetch', 3]);
  });
});

describe('getQueueStats', () => {
  it('groups PER KIND — an overall aggregate hides one kind failing totally', async () => {
    mockQuery.mockResolvedValue([
      { kind: 'a', pending: 1, claimed: 0, succeeded: 9, dead: 0, oldest_pending: null },
    ]);
    await getQueueStats(db);

    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/GROUP BY kind/);
    expect(sql).toMatch(/FILTER \(WHERE status = 'dead'\)/);
  });

  it('reports oldest_eligible and last_success_at, not just oldest_pending', async () => {
    // oldest_pending alone cannot tell a healthy large backfill apart from a
    // stalled queue; oldest_eligible (runnable NOW and still unclaimed) can.
    mockQuery.mockResolvedValue([]);
    await getQueueStats(db);

    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/MIN\(run_after\)\s+FILTER \(WHERE status = 'pending' AND run_after <= NOW\(\)\)/);
    expect(sql).toMatch(/MAX\(updated_at\) FILTER \(WHERE status = 'succeeded'\)/);
  });
});

describe('upsertWork', () => {
  const opts = { runId: '00000000-0000-4000-8000-000000000001', maxAttempts: 7 };

  it('is a no-op on an empty list without touching the database', async () => {
    await expect(upsertWork(db, 'k', [], opts)).resolves.toEqual({ created: 0, rearmed: 0, skippedClaimed: [] });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('upserts in ONE statement, re-arming only rows whose version changed and that are not claimed', async () => {
    mockQuery.mockResolvedValue([]);
    await upsertWork(db, 'k', [{ naturalKey: 'a', version: 'v1' }], opts);

    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/UNNEST\(\$2::text\[\], \$3::text\[\], \$4::jsonb\[\], \$5::int\[\]\)/);
    expect(sql).toMatch(/ON CONFLICT \(kind, natural_key\) DO UPDATE/);
    expect(sql).toMatch(/WHERE ops\.work_items\.version IS DISTINCT FROM EXCLUDED\.version/);
    expect(sql).toMatch(/AND ops\.work_items\.status <> 'claimed'/);
    // A re-armed row starts over: a dead row comes back with a fresh attempt budget.
    expect(sql).toMatch(/status = 'pending', attempts = 0/);
    expect(sql).toMatch(/run_after = NOW\(\), last_error = NULL/);
    expect(sql).toMatch(/RETURNING \(xmax = 0\) AS created/);
  });

  it('sends parallel arrays, with NULL for an omitted payload or priority so COALESCE supplies the default', async () => {
    mockQuery.mockResolvedValue([]);
    await upsertWork(
      db,
      'k',
      [
        { naturalKey: 'a', version: 'v1', payload: { force: true }, priority: 5 },
        { naturalKey: 'b', version: 'v2' },
      ],
      opts
    );

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/COALESCE\(p, '\{\}'::jsonb\), COALESCE\(pr, 0\)/);
    expect(params).toEqual(['k', ['a', 'b'], ['v1', 'v2'], ['{"force":true}', null], [5, null], 7, opts.runId]);
  });

  it('counts created and re-armed rows from the RETURNING flag', async () => {
    mockQuery
      .mockResolvedValueOnce([{ created: true }, { created: false }, { created: true }])
      .mockResolvedValueOnce([]);
    const result = await upsertWork(
      db,
      'k',
      ['a', 'b', 'c', 'd'].map((naturalKey) => ({ naturalKey, version: 'v' })),
      opts
    );
    // 'd' returned nothing: same version, untouched.
    expect(result).toEqual({ created: 2, rearmed: 1, skippedClaimed: [] });
  });

  it('reports the keys it could not re-arm because they are claimed', async () => {
    mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([{ natural_key: 'b' }]);
    const result = await upsertWork(
      db,
      'k',
      [
        { naturalKey: 'a', version: 'v' },
        { naturalKey: 'b', version: 'v2' },
      ],
      opts
    );
    expect(result.skippedClaimed).toEqual(['b']);

    // Asked AFTER the upsert: inside the caller's transaction the upsert has locked every conflicting row, so a
    // claimed row cannot finish (and be missed) between the two statements.
    const [sql, params] = mockQuery.mock.calls[1];
    expect(sql).toMatch(/status = 'claimed'/);
    expect(sql).toMatch(/version IS DISTINCT FROM t\.v/);
    expect(params).toEqual(['k', ['a', 'b'], ['v', 'v2']]);
  });
});

describe('claimKinds', () => {
  it('claims across a priority-ordered kind list: earlier kinds first, then priority, run_after, created_at', async () => {
    mockQuery.mockResolvedValue([]);
    await claimKinds(db, ['legis.file', 'vote.house'], 'lane-1-w', { limit: 10, leaseSeconds: 720 });

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/kind = ANY\(\$1::text\[\]\)/);
    expect(sql).toMatch(/ORDER BY array_position\(\$1::text\[\], kind\), priority DESC, run_after, created_at/);
    expect(params).toEqual([['legis.file', 'vote.house'], 'lane-1-w', 720, 10]);
  });

  it("keeps claim's guarantees: SKIP LOCKED, the attempts guard, the claim-time increment, run_after", async () => {
    mockQuery.mockResolvedValue([]);
    await claimKinds(db, ['k'], 'w');

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(sql).toMatch(/AND attempts < max_attempts/);
    expect(sql).toMatch(/attempts = attempts \+ 1/);
    expect(sql).toMatch(/run_after <= NOW\(\)/);
    expect(sql).toMatch(/lease_expires_at = NOW\(\) \+ \(\$3 \* INTERVAL '1 second'\)/);
    // claim()'s defaults: a 300 s lease, one item.
    expect(params).toEqual([['k'], 'w', 300, 1]);
  });

  it('claims nothing for an empty kind list without touching the database', async () => {
    await expect(claimKinds(db, [], 'w')).resolves.toEqual([]);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('succeedMany', () => {
  it('is fenced on status and claimed_by, so a worker whose lease was reclaimed updates nothing', async () => {
    mockQuery.mockResolvedValue([{}, {}]);
    await expect(succeedMany(db, ['a', 'b'], 'worker-3', { rows: 2 })).resolves.toBe(2);

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/WHERE id = ANY\(\$1::uuid\[\]\)/);
    expect(sql).toMatch(/AND status = 'claimed'/);
    expect(sql).toMatch(/AND claimed_by = \$2/);
    expect(sql).toMatch(/SET status = 'succeeded'/);
    expect(params).toEqual([['a', 'b'], 'worker-3', '{"rows":2}']);
  });

  it('returns the count updated, so the caller sees a short count and rolls back', async () => {
    mockQuery.mockResolvedValue([{}]);
    await expect(succeedMany(db, ['a', 'b'], 'w')).resolves.toBe(1);
  });

  it('is a no-op on an empty list without touching the database', async () => {
    await expect(succeedMany(db, [], 'w')).resolves.toBe(0);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('failPermanent', () => {
  it('dead-letters now, whatever the attempts, fenced on claimed_by', async () => {
    mockQuery.mockResolvedValue([{ kind: 'vote.house', attempts: 1 }]);
    await expect(failPermanent(db, 'id-1', 'w1', new Error('URL year disagrees with the XML'))).resolves.toBe('dead');

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/SET status = 'dead',/);
    expect(sql).not.toMatch(/CASE/);
    expect(sql).toMatch(/AND status = 'claimed'/);
    expect(sql).toMatch(/AND claimed_by = \$2/);
    expect(params).toEqual(['id-1', 'w1', 'Error: URL year disagrees with the XML']);
  });

  it('reports "lost" when the lease is gone', async () => {
    mockQuery.mockResolvedValue([]);
    await expect(failPermanent(db, 'id-1', 'stale', new Error('x'))).resolves.toBe('lost');
  });

  it('truncates the stored error, and logs the error class but never its message', async () => {
    mockQuery.mockResolvedValue([{ kind: 'k', attempts: 1 }]);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    await failPermanent(db, 'id-1', 'w1', new TypeError('postgres://user:secret@host ' + 'x'.repeat(50_000)), { log });

    expect(mockQuery.mock.calls[0][1][2].length).toBeLessThanOrEqual(4000);
    expect(log.error).toHaveBeenCalledWith('work_item_dead_lettered', {
      id: 'id-1',
      kind: 'k',
      attempts: 1,
      route: 'permanent',
      errorClass: 'TypeError',
    });
  });
});

describe('defer', () => {
  it('returns the item to pending after the delay, fenced on claimed_by', async () => {
    mockQuery.mockResolvedValue([{ status: 'pending', kind: 'vote.house', attempts: 1 }]);
    await expect(defer(db, 'id-1', 'w1', 'unknown bioguide Z900001', 21_600)).resolves.toBe('pending');

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/run_after = NOW\(\) \+ make_interval\(secs => \$4::double precision\)/);
    expect(sql).toMatch(/AND status = 'claimed'/);
    expect(sql).toMatch(/AND claimed_by = \$2/);
    expect(params).toEqual(['id-1', 'w1', 'unknown bioguide Z900001', 21_600, false]);
  });

  it("dead-letters once the claim's attempt exhausted the budget, so a dependency that never loads ends", async () => {
    mockQuery.mockResolvedValue([{ status: 'dead', kind: 'k', attempts: 10 }]);
    await expect(defer(db, 'id-1', 'w1', 'still missing', 60)).resolves.toBe('dead');
    expect(mockQuery.mock.calls[0][0]).toMatch(
      /status = CASE WHEN NOT \$5 AND attempts >= max_attempts THEN 'dead' ELSE 'pending' END/
    );
  });

  it('reports "lost" when the lease is gone', async () => {
    mockQuery.mockResolvedValue([]);
    await expect(defer(db, 'id-1', 'stale', 'r', 60)).resolves.toBe('lost');
  });

  it('refundAttempt gives the claim\'s attempt back and never dead-letters; the default still counts it', async () => {
    mockQuery.mockResolvedValue([{ status: 'pending', kind: 'k', attempts: 0 }]);
    await expect(defer(db, 'id-1', 'w1', 'waiting for x', 60, { refundAttempt: true })).resolves.toBe('pending');
    await defer(db, 'id-1', 'w1', 'waiting for x', 60);
    const [[refunded, refundedParams], [counted, countedParams]] = mockQuery.mock.calls;
    expect(refundedParams).toEqual(['id-1', 'w1', 'waiting for x', 60, true]);
    expect(countedParams).toEqual(['id-1', 'w1', 'waiting for x', 60, false]);
    for (const sql of [refunded, counted]) {
      expect(sql).toMatch(/attempts = CASE WHEN \$5 THEN GREATEST\(attempts - 1, 0\) ELSE attempts END/);
      expect(sql).toMatch(/status = CASE WHEN NOT \$5 AND attempts >= max_attempts THEN 'dead' ELSE 'pending' END/);
    }
  });
});

describe('acquireLane', () => {
  it('takes the highest free lane at or under the lane count in its pool, skipping locked rows', async () => {
    mockQuery.mockResolvedValue([{ lane: 2 }]);
    await expect(acquireLane(db, 'prod', 'lane-w', { lanes: 4, leaseSeconds: 840 })).resolves.toBe(2);

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/UPDATE ops\.drain_lanes SET holder = \$1, lease_expires_at = NOW\(\) \+ make_interval\(secs => \$2\)/);
    expect(sql).toMatch(/WHERE pool = \$4\s+AND lane = \(SELECT lane FROM ops\.drain_lanes/);
    expect(sql).toMatch(/WHERE pool = \$4 AND lane <= \$3 AND \(lease_expires_at IS NULL OR lease_expires_at < NOW\(\)\)/);
    expect(sql).toMatch(/ORDER BY lane DESC FOR UPDATE SKIP LOCKED LIMIT 1/);
    expect(params).toEqual(['lane-w', 840, 4, 'prod']);
  });

  it('returns null when every lane is busy', async () => {
    mockQuery.mockResolvedValue([]);
    await expect(acquireLane(db, 'prod', 'w', { lanes: 4, leaseSeconds: 840 })).resolves.toBeNull();
  });
});

describe('releaseLane', () => {
  it('frees the lane only for its holder', async () => {
    mockQuery.mockResolvedValue([{}]);
    await expect(releaseLane(db, 'prod', 3, 'lane-w')).resolves.toBe(true);

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/SET holder = NULL, lease_expires_at = NULL, updated_at = NOW\(\)/);
    expect(sql).toMatch(/WHERE pool = \$3 AND lane = \$1 AND holder = \$2/);
    expect(params).toEqual([3, 'lane-w', 'prod']);
  });

  it('reports false when the lane is no longer this holder\'s', async () => {
    mockQuery.mockResolvedValue([]);
    await expect(releaseLane(db, 'prod', 3, 'stale')).resolves.toBe(false);
  });
});
