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

import { ingestBillsWithOptions } from '../bills';

describe('ingestBillsWithOptions', () => {
  const mockClient = {
    getBills: vi.fn(),
    getBill: vi.fn(),
    getBillSummaries: vi.fn(),
    getBillSubjects: vi.fn(),
  } as any;

  beforeEach(() => {
    mockQuery.mockReset();
    mockQueryOne.mockReset();
    mockClient.getBills.mockReset();
    mockClient.getBill.mockReset();
    mockClient.getBillSummaries.mockReset();
    mockClient.getBillSubjects.mockReset();

    // Default: sync_metadata returns nothing (no prior sync)
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('sync_metadata') && sql.includes('SELECT')) {
        return Promise.resolve([]);
      }
      if (sql.includes('sync_metadata') && sql.includes('INSERT')) {
        return Promise.resolve([]);
      }
      return Promise.resolve([{ inserted: true }]);
    });
    mockQueryOne.mockResolvedValue(null);
  });

  it('processes bills without fetching details', async () => {
    mockClient.getBills.mockResolvedValueOnce({
      bills: [
        {
          congress: 118,
          type: 'hr',
          number: 1,
          title: 'Test Bill',
          latestAction: { text: 'Passed', actionDate: '2024-01-01' },
          updateDate: '2024-01-01',
        },
      ],
    });

    const result = await ingestBillsWithOptions(mockClient, {
      congress: 118,
      mode: 'full',
      fetchDetails: false,
    });

    expect(result.updated).toBe(1);
    expect(mockClient.getBill).not.toHaveBeenCalled();
  });

  it('respects chunk size limit', async () => {
    const bills = Array(5).fill(null).map((_, i) => ({
      congress: 118,
      type: 'hr',
      number: i + 1,
      title: `Bill ${i + 1}`,
      updateDate: '2024-01-01',
    }));

    mockClient.getBills.mockResolvedValueOnce({ bills });

    const result = await ingestBillsWithOptions(mockClient, {
      congress: 118,
      mode: 'full',
      fetchDetails: false,
      chunkSize: 3,
    });

    // Should stop after 3 bills
    expect(result.updated).toBe(3);
  });

  it('handles empty API response', async () => {
    mockClient.getBills.mockResolvedValueOnce({ bills: [] });

    const result = await ingestBillsWithOptions(mockClient, {
      congress: 118,
      mode: 'full',
      fetchDetails: false,
    });

    expect(result.inserted).toBe(0);
    expect(result.updated).toBe(0);
  });
});
