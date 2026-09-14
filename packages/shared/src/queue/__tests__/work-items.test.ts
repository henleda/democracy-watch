import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.fn();
const mockQueryOne = vi.fn();

vi.mock('../../utils/database', () => ({
  query: (...a: unknown[]) => mockQuery(...a),
  queryOne: (...a: unknown[]) => mockQueryOne(...a),
}));
vi.mock('../../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));

import {
  enqueue,
  enqueueMany,
  claim,
  succeed,
  fail,
  reapExpiredLeases,
  extendLease,
  redriveDeadItems,
  getQueueStats,
} from '../work-items';

beforeEach(() => {
  mockQuery.mockReset();
  mockQueryOne.mockReset();
});

describe('enqueue', () => {
  it('reports true for a new row', async () => {
    mockQuery.mockResolvedValue([{ id: 'a' }]);
    await expect(enqueue('congress.bill.fetch', '118/hr/1234')).resolves.toBe(true);
  });

  it('reports false for a duplicate — idempotency is the UNIQUE constraint', async () => {
    mockQuery.mockResolvedValue([]); // ON CONFLICT DO NOTHING returned nothing
    await expect(enqueue('congress.bill.fetch', '118/hr/1234')).resolves.toBe(false);

    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/ON CONFLICT \(kind, natural_key\) DO NOTHING/);
  });
});

describe('enqueueMany', () => {
  it('is a no-op on an empty list without touching the database', async () => {
    await expect(enqueueMany('k', [])).resolves.toBe(0);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns only NEWLY created rows, so re-running a backfill reports 0', async () => {
    mockQuery.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    const created = await enqueueMany('congress.bill.fetch', [
      { naturalKey: '118/hr/1' },
      { naturalKey: '118/hr/2' },
      { naturalKey: '118/hr/3' },
    ]);
    expect(created).toBe(2);
  });

  it('sends parallel arrays to UNNEST rather than N statements', async () => {
    mockQuery.mockResolvedValue([]);
    await enqueueMany('k', [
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
    await claim('congress.bill.fetch', 'worker-1');

    const [sql] = mockQuery.mock.calls[0];
    // Without SKIP LOCKED, workers serialize on the head of the queue.
    expect(sql).toMatch(/FOR UPDATE SKIP LOCKED/);
  });

  it('increments attempts at CLAIM time, not on failure', async () => {
    mockQuery.mockResolvedValue([]);
    await claim('k', 'worker-1');

    const [sql] = mockQuery.mock.calls[0];
    // A worker killed mid-job never reports failure. Counting at claim time is
    // what stops a poison item being retried forever by successive dying workers.
    expect(sql).toMatch(/attempts = attempts \+ 1/);
  });

  it('sets a bounded lease', async () => {
    mockQuery.mockResolvedValue([]);
    await claim('k', 'worker-1', { leaseSeconds: 120, limit: 5 });

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/lease_expires_at = NOW\(\) \+ \(\$3 \* INTERVAL '1 second'\)/);
    expect(params).toEqual(['k', 'worker-1', 120, 5]);
  });

  it('refuses to hand out a row at max_attempts — the dying-worker fix', async () => {
    // Enforcing the budget only in fail() is useless for the case the lease
    // exists to handle: a worker killed mid-job never calls fail(), so nothing
    // would ever read the count it incremented.
    mockQuery.mockResolvedValue([]);
    await claim('k', 'w');
    expect(mockQuery.mock.calls[0][0]).toMatch(/AND attempts < max_attempts/);
  });

  it('only considers rows whose run_after has arrived', async () => {
    mockQuery.mockResolvedValue([]);
    await claim('k', 'w');
    expect(mockQuery.mock.calls[0][0]).toMatch(/run_after <= NOW\(\)/);
  });

  it('returns claimed items to the caller', async () => {
    mockQuery.mockResolvedValue([{ id: 'x', kind: 'k', natural_key: 'n', attempts: 1 }]);
    const items = await claim('k', 'w');
    expect(items).toHaveLength(1);
    expect(items[0].id).toBe('x');
  });
});

describe('fail', () => {
  it('reschedules with backoff while attempts remain', async () => {
    mockQueryOne.mockResolvedValue({ status: 'pending', attempts: 2, kind: 'k' });
    await expect(fail('id-1', 'w1', new Error('upstream 503'))).resolves.toBe('pending');
  });

  it('dead-letters once attempts reach max_attempts', async () => {
    mockQueryOne.mockResolvedValue({ status: 'dead', attempts: 5, kind: 'k' });
    await expect(fail('id-1', 'w1', new Error('still broken'))).resolves.toBe('dead');
  });

  it('jitters the retry so a mass failure does not retry in lockstep', async () => {
    mockQueryOne.mockResolvedValue({ status: 'pending', attempts: 1, kind: 'k' });
    await fail('id-1', 'w1', new Error('x'));

    const [sql] = mockQueryOne.mock.calls[0];
    expect(sql).toMatch(/RANDOM\(\)/);
    expect(sql).toMatch(/POWER\(2, LEAST\(attempts, 10\)\)/); // capped exponent
  });

  it('truncates a huge error so one bad row cannot bloat the table', async () => {
    mockQueryOne.mockResolvedValue({ status: 'pending', attempts: 1, kind: 'k' });
    await fail('id-1', 'w1', new Error('x'.repeat(50_000)));

    const params = mockQueryOne.mock.calls[0][1];
    expect(params[3].length).toBeLessThanOrEqual(4000);
  });

  it('handles a non-Error throw without crashing the worker', async () => {
    mockQueryOne.mockResolvedValue({ status: 'pending', attempts: 1, kind: 'k' });
    await expect(fail('id-1', 'w1', 'a bare string')).resolves.toBe('pending');
    expect(mockQueryOne.mock.calls[0][1][3]).toBe('a bare string');
  });

  it('reports "lost" rather than rewriting state it no longer owns', async () => {
    // The guarded UPDATE matched nothing: this worker's lease was reaped and
    // the item re-claimed by someone else.
    mockQueryOne.mockResolvedValue(null);
    await expect(fail('id-1', 'stale-worker', new Error('x'))).resolves.toBe('lost');
  });

  it('is fenced on claimed_by', async () => {
    mockQueryOne.mockResolvedValue({ status: 'pending', attempts: 1, kind: 'k' });
    await fail('id-1', 'worker-7', new Error('x'));
    const [sql, params] = mockQueryOne.mock.calls[0];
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

    await expect(reapExpiredLeases()).resolves.toEqual({ reclaimed: 2, deadLettered: 0 });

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

    await expect(reapExpiredLeases()).resolves.toEqual({ reclaimed: 1, deadLettered: 1 });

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
    await reapExpiredLeases();

    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/run_after = CASE/);
    expect(sql).toMatch(/RANDOM\(\)/);
    expect(sql).toMatch(/POWER\(2, LEAST\(attempts, 10\)\)/);
  });

  it('is quiet when there is nothing to reap', async () => {
    mockQuery.mockResolvedValue([]);
    await expect(reapExpiredLeases()).resolves.toEqual({ reclaimed: 0, deadLettered: 0 });
  });
});

describe('extendLease', () => {
  it('only extends an item this worker still owns', async () => {
    mockQuery.mockResolvedValue([{ id: 'x' }]);
    await expect(extendLease('x', 'w1', 600)).resolves.toBe(true);
    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/AND status = 'claimed'/);
    expect(sql).toMatch(/AND claimed_by = \$2/);
  });

  it('reports false when the lease was already reaped out from under it', async () => {
    mockQuery.mockResolvedValue([]);
    await expect(extendLease('x', 'w1')).resolves.toBe(false);
  });
});

describe('succeed', () => {
  it('is fenced on claimed_by so a zombie worker cannot finish a re-claimed item', async () => {
    mockQuery.mockResolvedValue([{ id: 'x' }]);
    await expect(succeed('x', 'worker-3', { rows: 1 })).resolves.toBe(true);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/AND status = 'claimed'/);
    expect(sql).toMatch(/AND claimed_by = \$2/);
    expect(params[1]).toBe('worker-3');
  });

  it('reports false when the claim was lost, so the caller discards its work', async () => {
    mockQuery.mockResolvedValue([]);
    await expect(succeed('x', 'stale-worker')).resolves.toBe(false);
  });
});

describe('redriveDeadItems', () => {
  it('grants a fresh attempt budget relative to attempts already made', async () => {
    mockQuery.mockResolvedValue([{ id: 'a' }]);
    await redriveDeadItems('congress.bill.fetch', 3);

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
    await getQueueStats();

    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/GROUP BY kind/);
    expect(sql).toMatch(/FILTER \(WHERE status = 'dead'\)/);
  });

  it('reports oldest_eligible and last_success_at, not just oldest_pending', async () => {
    // oldest_pending alone cannot tell a healthy large backfill apart from a
    // stalled queue; oldest_eligible (runnable NOW and still unclaimed) can.
    mockQuery.mockResolvedValue([]);
    await getQueueStats();

    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/MIN\(run_after\)\s+FILTER \(WHERE status = 'pending' AND run_after <= NOW\(\)\)/);
    expect(sql).toMatch(/MAX\(updated_at\) FILTER \(WHERE status = 'succeeded'\)/);
  });
});
