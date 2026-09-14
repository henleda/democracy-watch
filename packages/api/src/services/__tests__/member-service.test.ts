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

vi.mock('../../clients/cicero-client', () => ({
  CiceroClient: { create: vi.fn().mockResolvedValue(null) },
}));

vi.mock('../../clients/google-civic-client', () => ({
  GoogleCivicClient: { create: vi.fn().mockResolvedValue(null) },
}));

import { MemberService } from '../member-service';

describe('MemberService', () => {
  let service: MemberService;

  beforeEach(() => {
    service = new MemberService();
    mockQuery.mockReset();
    mockQueryOne.mockReset();
  });

  describe('list', () => {
    it('returns paginated members with default options', async () => {
      mockQueryOne.mockResolvedValueOnce({ count: '2' });
      mockQuery.mockResolvedValueOnce([
        { id: '1', bioguide_id: 'A001', full_name: 'Alice Smith', party: 'Democrat', state_code: 'NY', chamber: 'house', district: '12', is_active: true, deviation_score: null, party_alignment_score: null },
        { id: '2', bioguide_id: 'B001', full_name: 'Bob Jones', party: 'Republican', state_code: 'TX', chamber: 'senate', district: null, is_active: true, deviation_score: null, party_alignment_score: null },
      ]);

      const result = await service.list({ limit: 20, offset: 0, sort: 'fullName', order: 'asc' });

      expect(result.data).toHaveLength(2);
      expect(result.meta.total).toBe(2);
      expect(result.meta.hasMore).toBe(false);
      expect(result.data[0].fullName).toBe('Alice Smith');
      expect(result.data[0].party).toBe('Democrat');
    });

    it('applies state filter', async () => {
      mockQueryOne.mockResolvedValueOnce({ count: '1' });
      mockQuery.mockResolvedValueOnce([
        { id: '1', bioguide_id: 'A001', full_name: 'Alice Smith', party: 'Democrat', state_code: 'NY', chamber: 'house', district: '12', is_active: true, deviation_score: null, party_alignment_score: null },
      ]);

      const result = await service.list({ state: 'NY', limit: 20, offset: 0 });

      expect(result.data).toHaveLength(1);
      // Verify the SQL was called with state parameter
      expect(mockQueryOne).toHaveBeenCalledWith(
        expect.stringContaining('state_code'),
        expect.arrayContaining(['NY'])
      );
    });

    it('calculates hasMore correctly', async () => {
      mockQueryOne.mockResolvedValueOnce({ count: '50' });
      mockQuery.mockResolvedValueOnce(
        Array(20).fill(null).map((_, i) => ({
          id: `${i}`, bioguide_id: `M${i}`, full_name: `Member ${i}`, party: 'Democrat', state_code: 'CA', chamber: 'house', district: '1', is_active: true, deviation_score: null, party_alignment_score: null,
        }))
      );

      const result = await service.list({ limit: 20, offset: 0 });
      expect(result.meta.hasMore).toBe(true);
    });
  });

  describe('getById', () => {
    it('returns member by UUID', async () => {
      mockQueryOne.mockResolvedValueOnce({
        id: 'abc-123', bioguide_id: 'A001', first_name: 'Alice', last_name: 'Smith',
        full_name: 'Alice Smith', party: 'Democrat', state_code: 'NY', chamber: 'house',
        district: '12', is_active: true, state_name: 'New York', total_votes: 100,
        created_at: '2024-01-01', updated_at: '2024-01-01',
      });

      const result = await service.getById('550e8400-e29b-41d4-a716-446655440000');

      expect(result).not.toBeNull();
      expect(result!.fullName).toBe('Alice Smith');
    });

    it('returns member by bioguide_id', async () => {
      mockQueryOne.mockResolvedValueOnce({
        id: 'abc-123', bioguide_id: 'A001', first_name: 'Alice', last_name: 'Smith',
        full_name: 'Alice Smith', party: 'Democrat', state_code: 'NY', chamber: 'house',
        district: '12', is_active: true, state_name: 'New York', total_votes: 50,
        created_at: '2024-01-01', updated_at: '2024-01-01',
      });

      const result = await service.getById('A001');

      expect(result).not.toBeNull();
      expect(result!.bioguideId).toBe('A001');
    });

    it('returns null when member not found', async () => {
      mockQueryOne.mockResolvedValueOnce(null);
      const result = await service.getById('NONEXISTENT');
      expect(result).toBeNull();
    });
  });

  describe('getVotes', () => {
    it('returns paginated votes for member', async () => {
      mockQueryOne.mockResolvedValueOnce({ id: 'member-uuid' }); // member lookup
      mockQueryOne.mockResolvedValueOnce({ count: '1' }); // count
      mockQuery.mockResolvedValueOnce([
        {
          id: 'v1', member_id: 'member-uuid', roll_call_id: 'rc1', position: 'Yea',
          vote_date: '2024-01-15', bill_id: 'b1', congress: 118, chamber: 'house',
          roll_call_number: 42, vote_question: 'On Passage', vote_result: 'Passed',
          bill_title: 'Test Bill', bill_type: 'hr', bill_number: 123,
        },
      ]);

      const result = await service.getVotes('A001', { limit: 20, offset: 0 });

      expect(result.data).toHaveLength(1);
      expect(result.data[0].position).toBe('Yea');
      expect(result.data[0].bill?.title).toBe('Test Bill');
    });

    it('returns empty when member not found', async () => {
      mockQueryOne.mockResolvedValueOnce(null); // member lookup fails

      const result = await service.getVotes('NONEXISTENT', { limit: 20, offset: 0 });

      expect(result.data).toHaveLength(0);
      expect(result.meta.total).toBe(0);
    });
  });
});
