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

import { BillService } from '../bill-service';

describe('BillService', () => {
  let service: BillService;

  beforeEach(() => {
    service = new BillService();
    mockQuery.mockReset();
    mockQueryOne.mockReset();
  });

  describe('list', () => {
    it('returns paginated bills', async () => {
      mockQueryOne.mockResolvedValueOnce({ count: '1' });
      mockQuery.mockResolvedValueOnce([
        {
          id: 'b1', congress: 118, bill_type: 'hr', bill_number: 1,
          title: 'Test Bill', summary: 'A test', sponsor_id: 's1',
          sponsor_name: 'Alice Smith', sponsor_party: 'Democrat',
          introduced_date: '2024-01-01', latest_action: 'Passed',
          latest_action_date: '2024-06-01', policy_area: 'Health',
          vote_count: '2',
        },
      ]);

      const result = await service.list({ limit: 20, offset: 0 });

      expect(result.data).toHaveLength(1);
      expect(result.data[0].title).toBe('Test Bill');
      expect(result.data[0].voteCount).toBe(2);
    });

    it('applies search query filter', async () => {
      mockQueryOne.mockResolvedValueOnce({ count: '0' });
      mockQuery.mockResolvedValueOnce([]);

      await service.list({ q: 'healthcare', limit: 20, offset: 0 });

      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining('ILIKE'),
        expect.arrayContaining(['%healthcare%'])
      );
    });
  });

  describe('getById', () => {
    it('looks up by UUID', async () => {
      mockQueryOne.mockResolvedValueOnce({
        id: 'b1', congress: 118, bill_type: 'hr', bill_number: 1,
        title: 'Test Bill', summary: 'A test',
      });
      mockQuery.mockResolvedValueOnce([]); // roll calls

      const result = await service.getById('550e8400-e29b-41d4-a716-446655440000');

      expect(result).not.toBeNull();
      expect(result!.title).toBe('Test Bill');
    });

    it('parses bill slug format (hr-119-1234)', async () => {
      mockQueryOne.mockResolvedValueOnce({
        id: 'b1', congress: 119, bill_type: 'hr', bill_number: 1234,
        title: 'Test Bill',
      });
      mockQuery.mockResolvedValueOnce([]); // roll calls

      const result = await service.getById('hr-119-1234');

      expect(result).not.toBeNull();
      expect(mockQueryOne).toHaveBeenCalledWith(
        expect.stringContaining('bill_type'),
        ['hr', 119, 1234]
      );
    });

    it('returns null for invalid slug format', async () => {
      const result = await service.getById('invalid-format');
      expect(result).toBeNull();
    });

    it('returns null when bill not found', async () => {
      mockQueryOne.mockResolvedValueOnce(null);
      const result = await service.getById('550e8400-e29b-41d4-a716-446655440000');
      expect(result).toBeNull();
    });
  });

  describe('search', () => {
    it('delegates to list with q parameter', async () => {
      mockQueryOne.mockResolvedValueOnce({ count: '0' });
      mockQuery.mockResolvedValueOnce([]);

      await service.search('climate');

      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining('ILIKE'),
        expect.arrayContaining(['%climate%'])
      );
    });
  });
});
