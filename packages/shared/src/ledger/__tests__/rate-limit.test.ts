import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeDb } from './fake-db';
import {
  tryConsume,
  consumeToken,
  takeTokens,
  upsertBucket,
  penalizeBucket,
  RateLimitTimeoutError,
} from '../rate-limit';

// The UPDATEs (tryConsume, penalize, upsert) answer from mockQuery's rows; the wait estimate's SELECT answers from
// mockQueryOne's single row (null: no such bucket).
const mockQuery = vi.fn();
const mockQueryOne = vi.fn();
const db = fakeDb(async (text, params) => {
  if (/^\s*SELECT/.test(text)) {
    const row = await mockQueryOne(text, params);
    return row ? [row] : [];
  }
  return mockQuery(text, params);
});

describe('tryConsume', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQueryOne.mockReset();
  });

  it('grants when the conditional UPDATE affects a row', async () => {
    mockQuery.mockResolvedValue([{ tokens: '18.6' }]);
    await expect(tryConsume(db, 'congress.gov')).resolves.toBe(true);
  });

  it('denies when the UPDATE affects no row (bucket dry)', async () => {
    mockQuery.mockResolvedValue([]);
    await expect(tryConsume(db, 'congress.gov')).resolves.toBe(false);
  });

  it('debits and refills in ONE statement so concurrent workers cannot double-spend', async () => {
    mockQuery.mockResolvedValue([{ tokens: '1' }]);
    await tryConsume(db, 'congress.gov', 2);

    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = mockQuery.mock.calls[0];
    // Refill is computed inside both the SET and the WHERE of the same UPDATE.
    expect(sql).toMatch(/UPDATE ops\.rate_limit_buckets/);
    expect(sql).toMatch(/SET[\s\S]*EXTRACT\(EPOCH FROM \(NOW\(\) - updated_at\)\)/);
    expect(sql).toMatch(/WHERE[\s\S]*EXTRACT\(EPOCH FROM \(NOW\(\) - updated_at\)\)/);
    expect(sql).toMatch(/LEAST\(\s*capacity/);
    expect(params).toEqual(['congress.gov', 2]);
  });
});

describe('consumeToken', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQueryOne.mockReset();
  });

  it('returns immediately when tokens are available', async () => {
    mockQuery.mockResolvedValue([{ tokens: '5' }]);
    const sleep = vi.fn();

    await consumeToken(db, 'congress.gov', { sleep });

    expect(sleep).not.toHaveBeenCalled();
  });

  it('waits for the bucket to refill, then proceeds', async () => {
    mockQuery
      .mockResolvedValueOnce([]) // dry
      .mockResolvedValueOnce([{ tokens: '0' }]); // granted after the wait
    // deficit 1 token at 1.3889/s => ~720ms
    mockQueryOne.mockResolvedValue({ deficit: '1', refill_per_sec: '1.3889', capacity: '20', blocked_ms: null });
    const sleep = vi.fn().mockResolvedValue(undefined);

    await consumeToken(db, 'congress.gov', { sleep });

    expect(sleep).toHaveBeenCalledTimes(1);
    const waited = sleep.mock.calls[0][0];
    expect(waited).toBeGreaterThanOrEqual(720);
    expect(waited).toBeLessThan(820); // 720 + up to 50ms jitter
  });

  it('throws rather than blocking forever when the wait exceeds maxWaitMs', async () => {
    mockQuery.mockResolvedValue([]); // always dry
    // 100 tokens at 0.2778/s => ~6 minutes
    mockQueryOne.mockResolvedValue({ deficit: '100', refill_per_sec: '0.2778', capacity: '1000', blocked_ms: null });

    await expect(
      consumeToken(db, 'fec.gov', { maxWaitMs: 5_000, sleep: vi.fn() })
    ).rejects.toBeInstanceOf(RateLimitTimeoutError);
  });

  it('fails loudly on an unseeded bucket rather than silently not limiting', async () => {
    mockQuery.mockResolvedValue([]);
    mockQueryOne.mockResolvedValue(null);

    await expect(consumeToken(db, 'typo.gov', { sleep: vi.fn() })).rejects.toThrow(
      /does not exist/
    );
  });

  it('jitters the wait so concurrent workers do not wake in lockstep', async () => {
    const waits: number[] = [];
    for (let i = 0; i < 40; i++) {
      mockQuery.mockReset();
      mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([{ tokens: '0' }]);
      mockQueryOne.mockResolvedValue({ deficit: '1', refill_per_sec: '1', capacity: '20', blocked_ms: null });
      const sleep = vi.fn().mockResolvedValue(undefined);
      await consumeToken(db, 'congress.gov', { sleep });
      waits.push(sleep.mock.calls[0][0]);
    }
    expect(new Set(waits).size).toBeGreaterThan(5);
  });
});

describe('429 handling — the shared half', () => {
  beforeEach(() => {
    mockQuery.mockReset().mockResolvedValue([]);
    mockQueryOne.mockReset();
  });

  it('tryConsume refuses while the bucket is blocked, so ALL workers back off', async () => {
    await tryConsume(db, 'congress.gov');
    const [sql] = mockQuery.mock.calls[0];
    // Without this, only the worker that saw the 429 slows down while every
    // other worker keeps hammering through the throttle window.
    expect(sql).toMatch(/\(blocked_until IS NULL OR blocked_until <= NOW\(\)\)/);
  });

  it('penalizeBucket blocks the bucket and zeroes the banked burst', async () => {
    await penalizeBucket(db, 'congress.gov', 30_000);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/blocked_until = GREATEST/);
    expect(sql).toMatch(/tokens = 0/);
    expect(params).toEqual(['congress.gov', 30_000]);
  });

  it('penalizeBucket never shortens an existing, longer block', async () => {
    await penalizeBucket(db, 'congress.gov', 1_000);
    expect(mockQuery.mock.calls[0][0]).toMatch(
      /GREATEST\(\s*COALESCE\(blocked_until, NOW\(\)\)/
    );
  });

  it('penalizeBucket clamps an absurd block so a bad header cannot park everything', async () => {
    await penalizeBucket(db, 'congress.gov', 99_999_999);
    expect(mockQuery.mock.calls[0][1][1]).toBe(300_000);
  });

  it('consumeToken waits out an active block', async () => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([{ tokens: '0' }]);
    mockQueryOne.mockResolvedValue({
      deficit: '-5', // plenty of tokens; the BLOCK is what stops us
      refill_per_sec: '1.3889',
      capacity: '20',
      blocked_ms: '4200',
    });
    const sleep = vi.fn().mockResolvedValue(undefined);

    await consumeToken(db, 'congress.gov', { sleep });

    expect(sleep.mock.calls[0][0]).toBeGreaterThanOrEqual(4200);
  });
});

describe('impossible requests', () => {
  beforeEach(() => {
    mockQuery.mockReset().mockResolvedValue([]);
    mockQueryOne.mockReset();
  });

  it('fails immediately when asking for more tokens than capacity', async () => {
    // Tokens are clamped at capacity, so this can NEVER be granted. Spinning
    // until maxWaitMs and then reporting a timeout hides a config error.
    mockQueryOne.mockResolvedValue({
      deficit: '30',
      refill_per_sec: '1.3889',
      capacity: '20',
      blocked_ms: null,
    });

    await expect(
      consumeToken(db, 'congress.gov', { tokens: 50, sleep: vi.fn() })
    ).rejects.toThrow(/can never be satisfied/);
  });
});

describe('upsertBucket', () => {
  beforeEach(() => {
    mockQuery.mockReset().mockResolvedValue([]);
  });

  it('never hands out more than the new capacity when downgrading a tier', async () => {
    await upsertBucket(db, 'fec.gov', 10, 0.2778);
    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/tokens = LEAST\(ops\.rate_limit_buckets\.tokens, EXCLUDED\.capacity\)/);
  });
});

describe('takeTokens', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQueryOne.mockReset();
  });

  it('returns 0 when the tokens are there at once', async () => {
    mockQuery.mockResolvedValue([{ tokens: '3' }]);
    const sleep = vi.fn();
    await expect(takeTokens(db, 'www.govinfo.gov', 5, { sleep })).resolves.toBe(0);
    expect(sleep).not.toHaveBeenCalled();
    expect(mockQuery.mock.calls[0][1]).toEqual(['www.govinfo.gov', 5]);
  });

  it('sleeps inside the invocation until granted and returns the total wait', async () => {
    mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([{ tokens: '0' }]);
    // 2 tokens short at 4/s => 500 ms, then 1 short => 250 ms (each plus up to 50 ms jitter).
    mockQueryOne
      .mockResolvedValueOnce({ deficit: '2', refill_per_sec: '4', capacity: '8', blocked_ms: null })
      .mockResolvedValueOnce({ deficit: '1', refill_per_sec: '4', capacity: '8', blocked_ms: null });
    const sleep = vi.fn().mockResolvedValue(undefined);

    const waited = await takeTokens(db, 'www.govinfo.gov', 8, { sleep });

    expect(sleep).toHaveBeenCalledTimes(2);
    expect(waited).toBe(sleep.mock.calls[0][0] + sleep.mock.calls[1][0]);
    expect(waited).toBeGreaterThanOrEqual(750);
    expect(waited).toBeLessThan(850);
  });

  it('throws when asked for more than the capacity: the caller must split the request', async () => {
    mockQuery.mockResolvedValue([]);
    mockQueryOne.mockResolvedValue({ deficit: '9', refill_per_sec: '4', capacity: '8', blocked_ms: null });
    const sleep = vi.fn();
    await expect(takeTokens(db, 'www.govinfo.gov', 9, { sleep })).rejects.toThrow(/capacity is 8/);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('allows exactly the capacity', async () => {
    mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([{ tokens: '0' }]);
    mockQueryOne.mockResolvedValue({ deficit: '8', refill_per_sec: '4', capacity: '8', blocked_ms: null });
    const sleep = vi.fn().mockResolvedValue(undefined);
    await expect(takeTokens(db, 'www.govinfo.gov', 8, { sleep })).resolves.toBeGreaterThanOrEqual(2000);
  });

  it('gives up with RateLimitTimeoutError rather than outliving the lease', async () => {
    mockQuery.mockResolvedValue([]);
    mockQueryOne.mockResolvedValue({ deficit: '5', refill_per_sec: '0.25', capacity: '5', blocked_ms: null });
    await expect(takeTokens(db, 'fec.gov', 5, { maxWaitMs: 10_000, sleep: vi.fn() })).rejects.toBeInstanceOf(
      RateLimitTimeoutError
    );
  });
});

describe('token counts', () => {
  beforeEach(() => {
    mockQuery.mockReset().mockResolvedValue([{ tokens: '0' }]);
    mockQueryOne.mockReset();
  });

  // A negative count would ADD tokens: LEAST(capacity, ...) - (-5) lifts the balance above capacity.
  const bad = [-5, -1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY];

  it.each(bad)('takeTokens refuses n = %s before touching the bucket', async (n) => {
    await expect(takeTokens(db, 'congress.gov', n, { sleep: vi.fn() })).rejects.toThrow(
      /positive integer/
    );
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockQueryOne).not.toHaveBeenCalled();
  });

  it.each(bad)('tryConsume refuses tokens = %s before touching the bucket', async (n) => {
    await expect(tryConsume(db, 'congress.gov', n)).rejects.toThrow(RangeError);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each(bad)('consumeToken refuses options.tokens = %s', async (n) => {
    await expect(consumeToken(db, 'congress.gov', { tokens: n, sleep: vi.fn() })).rejects.toThrow(RangeError);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
