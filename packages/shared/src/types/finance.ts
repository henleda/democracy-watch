export interface FinanceSummary {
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

export interface IndustryBreakdown {
  industryCode: string;
  industryName: string;
  totalAmount: number;
  contributionCount: number;
  percentage: number;
}

export interface TopDonor {
  contributorName: string;
  totalAmount: number;
  contributionCount: number;
  industryCode?: string;
  industryName?: string;
}
