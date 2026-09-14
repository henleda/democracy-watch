import { createLogger } from '@democracy-watch/shared';

const logger = createLogger('fec-api-client');

export interface FecPaginationOptions {
  page?: number;
  perPage?: number;
}

export interface FecApiResponse<T> {
  results: T[];
  pagination: {
    page: number;
    per_page: number;
    count: number;
    pages: number;
  };
}

export class FecApiClient {
  private baseUrl = 'https://api.open.fec.gov/v1';
  private requestCount = 0;
  private lastRequestTime = 0;
  private minRequestInterval = 3600; // ms between requests (1000/hr = 1 per 3.6s)

  constructor(private apiKey: string) {}

  private async rateLimit(): Promise<void> {
    const now = Date.now();
    const elapsed = now - this.lastRequestTime;
    if (elapsed < this.minRequestInterval) {
      await new Promise((resolve) =>
        setTimeout(resolve, this.minRequestInterval - elapsed)
      );
    }
    this.lastRequestTime = Date.now();
    this.requestCount++;
  }

  private async fetch<T>(endpoint: string, params: Record<string, string> = {}): Promise<T> {
    await this.rateLimit();

    const url = new URL(`${this.baseUrl}${endpoint}`);
    url.searchParams.set('api_key', this.apiKey);

    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, value);
      }
    }

    logger.debug({ endpoint, requestCount: this.requestCount }, 'FEC API request');

    const response = await fetch(url.toString());

    if (!response.ok) {
      const error = await response.text();
      logger.error({ status: response.status, error }, 'FEC API error');
      throw new Error(`FEC API error: ${response.status} - ${error}`);
    }

    return response.json() as Promise<T>;
  }

  async getCandidateByFecId(fecCandidateId: string): Promise<FecApiResponse<FecCandidate>> {
    return this.fetch<FecApiResponse<FecCandidate>>(`/candidate/${fecCandidateId}`);
  }

  async getScheduleA(
    committeeId: string,
    options: FecPaginationOptions & {
      twoYearTransactionPeriod?: number;
      lastIndex?: string;
      lastContributionReceiptDate?: string;
    } = {}
  ): Promise<FecScheduleAResponse> {
    const params: Record<string, string> = {
      per_page: (options.perPage || 100).toString(),
      sort: '-contribution_receipt_date',
      committee_id: committeeId,
    };

    if (options.twoYearTransactionPeriod) {
      params.two_year_transaction_period = options.twoYearTransactionPeriod.toString();
    }
    if (options.lastIndex) {
      params.last_index = options.lastIndex;
    }
    if (options.lastContributionReceiptDate) {
      params.last_contribution_receipt_date = options.lastContributionReceiptDate;
    }

    return this.fetch<FecScheduleAResponse>('/schedules/schedule_a/', params);
  }

  async getCandidateCommittees(candidateId: string): Promise<FecApiResponse<FecCommittee>> {
    return this.fetch<FecApiResponse<FecCommittee>>(`/candidate/${candidateId}/committees/`);
  }
}

export interface FecCandidate {
  candidate_id: string;
  name: string;
  party: string;
  state: string;
  district: string;
  office: string;
  incumbent_challenge: string;
  cycles: number[];
  principal_committees?: Array<{
    committee_id: string;
    name: string;
    designation: string;
  }>;
}

export interface FecCommittee {
  committee_id: string;
  name: string;
  designation: string;
  committee_type: string;
  cycles: number[];
}

export interface FecScheduleAResult {
  contribution_receipt_amount: number;
  contribution_receipt_date: string;
  contributor_name: string;
  contributor_employer: string | null;
  contributor_occupation: string | null;
  contributor_city: string | null;
  contributor_state: string | null;
  contributor_zip: string | null;
  contributor_aggregate_ytd: number | null;
  entity_type: string | null;
  receipt_type: string;
  sub_id: string;
  line_number: string | null;
  is_individual: boolean;
  committee_id: string;
  memo_text: string | null;
}

export interface FecScheduleAResponse {
  results: FecScheduleAResult[];
  pagination: {
    page: number;
    per_page: number;
    count: number;
    pages: number;
    last_indexes: {
      last_index: string;
      last_contribution_receipt_date: string;
    } | null;
  };
}
