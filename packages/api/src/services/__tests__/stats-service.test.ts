import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.fn();

vi.mock('@democracy-watch/shared', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { StatsService } from '../stats-service';

describe('StatsService', () => {
  let service: StatsService;

  beforeEach(() => {
    service = new StatsService();
    mockQuery.mockReset();
  });

  it('returns platform statistics', async () => {
    mockQuery.mockResolvedValueOnce([
      { name: 'members', count: '535' },
      { name: 'bills', count: '1000' },
      { name: 'votes', count: '500000' },
      { name: 'rollCalls', count: '2000' },
    ]);

    const stats = await service.getStats();

    expect(stats.memberCount).toBe(535);
    expect(stats.billCount).toBe(1000);
    expect(stats.voteCount).toBe(500000);
    expect(stats.rollCallCount).toBe(2000);
  });

  it('returns zeros on database error', async () => {
    mockQuery.mockRejectedValueOnce(new Error('Database connection failed'));

    const stats = await service.getStats();

    expect(stats.memberCount).toBe(0);
    expect(stats.billCount).toBe(0);
    expect(stats.voteCount).toBe(0);
    expect(stats.rollCallCount).toBe(0);
  });

  it('handles missing count names gracefully', async () => {
    mockQuery.mockResolvedValueOnce([
      { name: 'members', count: '100' },
    ]);

    const stats = await service.getStats();

    expect(stats.memberCount).toBe(100);
    expect(stats.billCount).toBe(0);
  });
});
