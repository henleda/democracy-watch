import { query, queryOne, createLogger } from '@democracy-watch/shared';

const logger = createLogger('finance-service');

export interface FinanceSummaryResult {
  memberId: string;
  cycle: number;
  totalRaised: number;
  individualTotal: number;
  pacTotal: number;
  smallDonorTotal: number;
  largeDonorTotal: number;
  contributionCount: number;
  uniqueDonors: number;
  topIndustryCode?: string;
  topIndustryName?: string;
}

export interface IndustryBreakdownResult {
  industryCode: string;
  industryName: string;
  totalAmount: number;
  contributionCount: number;
  percentage: number;
}

export interface TopDonorResult {
  contributorName: string;
  totalAmount: number;
  contributionCount: number;
  industryCode?: string;
  industryName?: string;
}

export class FinanceService {
  async getMemberFinanceSummary(
    memberId: string,
    cycle?: number
  ): Promise<FinanceSummaryResult | null> {
    const resolvedId = await this.resolveMemberId(memberId);
    if (!resolvedId) return null;

    const currentCycle = cycle || new Date().getFullYear();

    const row = await queryOne<Record<string, unknown>>(
      `SELECT * FROM finance.member_funding_summary
       WHERE member_id = $1 AND cycle = $2`,
      [resolvedId, currentCycle]
    );

    if (!row) return null;

    return {
      memberId: row.member_id as string,
      cycle: row.cycle as number,
      totalRaised: parseFloat(row.total_raised as string) || 0,
      individualTotal: parseFloat(row.individual_total as string) || 0,
      pacTotal: parseFloat(row.pac_total as string) || 0,
      smallDonorTotal: parseFloat(row.small_donor_total as string) || 0,
      largeDonorTotal: parseFloat(row.large_donor_total as string) || 0,
      contributionCount: (row.contribution_count as number) || 0,
      uniqueDonors: (row.unique_donors as number) || 0,
      topIndustryCode: row.top_industry_code as string | undefined,
      topIndustryName: row.top_industry_name as string | undefined,
    };
  }

  async getMemberIndustryBreakdown(
    memberId: string,
    options: { cycle?: number; limit?: number } = {}
  ): Promise<IndustryBreakdownResult[]> {
    const resolvedId = await this.resolveMemberId(memberId);
    if (!resolvedId) return [];

    const currentCycle = options.cycle || new Date().getFullYear();
    const limit = options.limit || 15;

    const rows = await query<Record<string, unknown>>(
      `SELECT
        industry_code, industry_name, total_amount, contribution_count,
        ROUND((total_amount / NULLIF(SUM(total_amount) OVER (), 0)) * 100, 1) as percentage
       FROM finance.member_industry_totals
       WHERE member_id = $1 AND cycle = $2
       ORDER BY total_amount DESC
       LIMIT $3`,
      [resolvedId, currentCycle, limit]
    );

    return rows.map((row) => ({
      industryCode: row.industry_code as string,
      industryName: row.industry_name as string,
      totalAmount: parseFloat(row.total_amount as string) || 0,
      contributionCount: (row.contribution_count as number) || 0,
      percentage: parseFloat(row.percentage as string) || 0,
    }));
  }

  async getMemberTopDonors(
    memberId: string,
    options: { cycle?: number; limit?: number } = {}
  ): Promise<TopDonorResult[]> {
    const resolvedId = await this.resolveMemberId(memberId);
    if (!resolvedId) return [];

    const currentCycle = options.cycle || new Date().getFullYear();
    const limit = options.limit || 20;

    const rows = await query<Record<string, unknown>>(
      `SELECT contributor_name, total_amount, contribution_count, industry_code, industry_name
       FROM finance.member_top_donors
       WHERE member_id = $1 AND cycle = $2
       ORDER BY total_amount DESC
       LIMIT $3`,
      [resolvedId, currentCycle, limit]
    );

    return rows.map((row) => ({
      contributorName: row.contributor_name as string,
      totalAmount: parseFloat(row.total_amount as string) || 0,
      contributionCount: (row.contribution_count as number) || 0,
      industryCode: row.industry_code as string | undefined,
      industryName: row.industry_name as string | undefined,
    }));
  }

  private async resolveMemberId(memberId: string): Promise<string | null> {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(memberId);

    const result = await queryOne<{ id: string }>(
      isUuid
        ? `SELECT id FROM members.members WHERE id = $1`
        : `SELECT id FROM members.members WHERE bioguide_id = $1`,
      [memberId]
    );

    return result?.id || null;
  }
}
