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

import { ingestContributions } from '../contributions';

describe('ingestContributions', () => {
  const mockFecClient = {
    getScheduleA: vi.fn(),
  } as any;

  beforeEach(() => {
    mockQuery.mockReset();
    mockFecClient.getScheduleA.mockReset();
    mockQuery.mockResolvedValue([]);
  });

  it('processes contribution results from API', async () => {
    mockFecClient.getScheduleA.mockResolvedValueOnce({
      results: [
        {
          sub_id: 'SUB001',
          contribution_receipt_amount: 500,
          contribution_receipt_date: '2024-03-15',
          contributor_name: 'John Doe',
          contributor_employer: 'Acme Inc',
          contributor_occupation: 'Manager',
          contributor_city: 'Austin',
          contributor_state: 'TX',
          contributor_zip: '78701',
          is_individual: true,
          committee_id: 'C00123',
          receipt_type: '15',
          entity_type: 'IND',
          contributor_aggregate_ytd: 500,
          memo_text: null,
          line_number: '11AI',
        },
      ],
      pagination: { page: 1, per_page: 100, count: 1, pages: 1, last_indexes: null },
    });

    const result = await ingestContributions(mockFecClient, 'C00123', 'member-uuid');

    expect(result.inserted).toBe(1);
    expect(result.errors).toBe(0);
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO finance.raw_contributions'),
      expect.arrayContaining(['member-uuid', 'SUB001'])
    );
  });

  it('stops when API returns empty results', async () => {
    mockFecClient.getScheduleA.mockResolvedValueOnce({
      results: [],
      pagination: { page: 1, per_page: 100, count: 0, pages: 0, last_indexes: null },
    });

    const result = await ingestContributions(mockFecClient, 'C00123', 'member-uuid');

    expect(result.inserted).toBe(0);
    expect(mockFecClient.getScheduleA).toHaveBeenCalledTimes(1);
  });
});
