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

import { FinanceService } from '../finance-service';

describe('FinanceService', () => {
  let service: FinanceService;

  beforeEach(() => {
    service = new FinanceService();
    mockQuery.mockReset();
    mockQueryOne.mockReset();
  });

  describe('getMemberFinanceSummary', () => {
    it('returns summary for member', async () => {
      mockQueryOne
        .mockResolvedValueOnce({ id: 'member-uuid' }) // resolveMemberId
        .mockResolvedValueOnce({
          member_id: 'member-uuid',
          cycle: 2024,
          total_raised: '1000000',
          individual_total: '750000',
          pac_total: '250000',
          small_donor_total: '100000',
          large_donor_total: '900000',
          contribution_count: 500,
          unique_donors: 200,
          top_industry_code: 'F0000',
          top_industry_name: 'Finance',
        });

      const result = await service.getMemberFinanceSummary('A001');

      expect(result).not.toBeNull();
      expect(result!.totalRaised).toBe(1000000);
      expect(result!.individualTotal).toBe(750000);
    });

    it('returns null when member not found', async () => {
      mockQueryOne.mockResolvedValueOnce(null);
      const result = await service.getMemberFinanceSummary('INVALID');
      expect(result).toBeNull();
    });
  });

  describe('getMemberIndustryBreakdown', () => {
    it('returns industry breakdown', async () => {
      mockQueryOne.mockResolvedValueOnce({ id: 'member-uuid' });
      mockQuery.mockResolvedValueOnce([
        { industry_code: 'F0000', industry_name: 'Finance', total_amount: '500000', contribution_count: 100, percentage: '50.0' },
        { industry_code: 'K1000', industry_name: 'Lawyers', total_amount: '300000', contribution_count: 50, percentage: '30.0' },
      ]);

      const result = await service.getMemberIndustryBreakdown('A001');

      expect(result).toHaveLength(2);
      expect(result[0].totalAmount).toBe(500000);
      expect(result[0].percentage).toBe(50.0);
    });
  });

  describe('getMemberTopDonors', () => {
    it('returns top donors', async () => {
      mockQueryOne.mockResolvedValueOnce({ id: 'member-uuid' });
      mockQuery.mockResolvedValueOnce([
        { contributor_name: 'John Doe', total_amount: '5000', contribution_count: 3, industry_code: 'F0000', industry_name: 'Finance' },
      ]);

      const result = await service.getMemberTopDonors('A001');

      expect(result).toHaveLength(1);
      expect(result[0].contributorName).toBe('John Doe');
    });
  });
});
