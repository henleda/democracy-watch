import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.fn();

vi.mock('@democracy-watch/shared', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  queryOne: vi.fn(),
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { ingestMembers } from '../members';

describe('ingestMembers', () => {
  const mockClient = {
    getMembers: vi.fn(),
    getMember: vi.fn(),
  } as any;

  beforeEach(() => {
    mockQuery.mockReset();
    mockClient.getMembers.mockReset();
  });

  it('processes members from API response', async () => {
    mockClient.getMembers.mockResolvedValueOnce({
      members: [
        {
          bioguideId: 'A001',
          name: 'Smith, Alice',
          partyName: 'Democrat',
          state: 'New York',
          district: 12,
          terms: { item: [{ chamber: 'House of Representatives', startYear: 2023 }] },
          officialWebsiteUrl: 'https://example.gov',
          updateDate: '2024-01-01',
        },
      ],
    });

    // upsertMember returns inserted=true
    mockQuery.mockResolvedValue([{ inserted: true }]);

    const result = await ingestMembers(mockClient, 118);

    expect(result.inserted).toBe(1);
    expect(result.errors).toBe(0);
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO members.members'),
      expect.arrayContaining(['A001', 'Alice', 'Smith'])
    );
  });

  it('handles full state names in normalization', async () => {
    mockClient.getMembers.mockResolvedValueOnce({
      members: [
        {
          bioguideId: 'B001',
          name: 'Jones, Bob',
          partyName: 'Republican',
          state: 'Texas',
          terms: { item: [{ chamber: 'Senate', startYear: 2021 }] },
          updateDate: '2024-01-01',
        },
      ],
    });

    mockQuery.mockResolvedValue([{ inserted: false }]);

    const result = await ingestMembers(mockClient, 118);

    expect(result.updated).toBe(1);
    // Verify TX was passed as state code
    expect(mockQuery).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(['TX'])
    );
  });

  it('maps party names correctly', async () => {
    mockClient.getMembers.mockResolvedValueOnce({
      members: [
        {
          bioguideId: 'I001',
          name: 'Sanders, Bernie',
          partyName: 'Independent',
          state: 'VT',
          terms: { item: [{ chamber: 'Senate', startYear: 2019 }] },
          updateDate: '2024-01-01',
        },
      ],
    });

    mockQuery.mockResolvedValue([{ inserted: true }]);

    await ingestMembers(mockClient, 118);

    expect(mockQuery).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(['Independent'])
    );
  });

  it('handles pagination correctly', async () => {
    // First batch: 250 items (has more)
    const batch1 = Array(250).fill(null).map((_, i) => ({
      bioguideId: `M${i.toString().padStart(4, '0')}`,
      name: `Last${i}, First${i}`,
      partyName: 'Democrat',
      state: 'CA',
      terms: { item: [{ chamber: 'House of Representatives', startYear: 2023 }] },
      updateDate: '2024-01-01',
    }));

    // Second batch: less than 250 (no more)
    const batch2 = Array(10).fill(null).map((_, i) => ({
      bioguideId: `M${(250 + i).toString().padStart(4, '0')}`,
      name: `Last${250 + i}, First${250 + i}`,
      partyName: 'Republican',
      state: 'TX',
      terms: { item: [{ chamber: 'Senate', startYear: 2021 }] },
      updateDate: '2024-01-01',
    }));

    mockClient.getMembers
      .mockResolvedValueOnce({ members: batch1 })
      .mockResolvedValueOnce({ members: batch2 });

    mockQuery.mockResolvedValue([{ inserted: true }]);

    const result = await ingestMembers(mockClient, 118);

    expect(result.inserted).toBe(260);
    expect(mockClient.getMembers).toHaveBeenCalledTimes(2);
  });

  it('counts errors for invalid state codes', async () => {
    mockClient.getMembers.mockResolvedValueOnce({
      members: [
        {
          bioguideId: 'X001',
          name: 'Unknown, Person',
          partyName: 'Democrat',
          state: undefined,
          terms: { item: [{ chamber: 'House', startYear: 2023 }] },
          updateDate: '2024-01-01',
        },
      ],
    });

    const result = await ingestMembers(mockClient, 118);

    expect(result.errors).toBe(1);
  });
});
