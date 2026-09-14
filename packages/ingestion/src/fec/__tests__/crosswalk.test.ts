import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.fn();
const mockQueryOne = vi.fn();

vi.mock('@democracy-watch/shared', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  queryOne: (...args: unknown[]) => mockQueryOne(...args),
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { getMembersWithFecIds } from '../crosswalk';

describe('getMembersWithFecIds', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('returns members with FEC IDs', async () => {
    mockQuery.mockResolvedValueOnce([
      { id: 'uuid-1', bioguide_id: 'A001', fec_id: 'H0TX21001', full_name: 'Alice Smith' },
    ]);

    const result = await getMembersWithFecIds();

    expect(result).toHaveLength(1);
    expect(result[0].fecId).toBe('H0TX21001');
    expect(result[0].bioguideId).toBe('A001');
  });

  it('returns empty array when no members have FEC IDs', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const result = await getMembersWithFecIds();
    expect(result).toHaveLength(0);
  });
});
