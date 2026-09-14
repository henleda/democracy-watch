// API_URL is server-side runtime variable, NEXT_PUBLIC_API_URL is build-time
// For SSR, we need the full URL; for client-side, /api works via rewrites
function getApiBase(): string {
  // Server-side: use API_URL (runtime) or NEXT_PUBLIC_API_URL (build-time)
  if (typeof window === 'undefined') {
    return process.env.API_URL || process.env.NEXT_PUBLIC_API_URL || '/api';
  }
  // Client-side: use NEXT_PUBLIC_API_URL or /api (which gets rewritten)
  return process.env.NEXT_PUBLIC_API_URL || '/api';
}

interface ApiResponse<T> {
  data: T;
  meta?: {
    total?: number;
    offset?: number;
    limit?: number;
  };
}

async function fetchApi<T>(endpoint: string): Promise<T> {
  const apiBase = getApiBase();
  const res = await fetch(`${apiBase}${endpoint}`, {
    next: { revalidate: 300 }, // Cache for 5 minutes
  });

  if (!res.ok) {
    throw new Error(`API error: ${res.status}`);
  }

  return res.json();
}

export interface MemberListItem {
  id: string;
  bioguideId: string;
  fullName: string;
  party: 'Republican' | 'Democrat' | 'Independent';
  stateCode: string;
  district?: string;
  chamber: 'house' | 'senate';
  isActive: boolean;
  deviationScore?: number;
  partyAlignmentScore?: number;
}

export interface Member extends MemberListItem {
  firstName?: string;
  lastName?: string;
  websiteUrl?: string;
  twitterHandle?: string;
  totalVotes?: number;
  promisesTracked?: number;
}

export interface ZipCodeResult {
  zipCode: string;
  state: {
    code: string;
    name: string;
  };
  senators: MemberListItem[];
  representatives: {
    confirmed: boolean;
    count: number;
    districts: Array<{ districtId: string; member: MemberListItem }>;
    message?: string;
  };
}

export interface ConfirmResult {
  confirmed: boolean;
  addressUsed: string;
  districtId: string;
  senators: MemberListItem[];
  representative: MemberListItem | null;
}

export interface Vote {
  id: string;
  memberId: string;
  rollCallId: string;
  position: 'Yea' | 'Nay' | 'Present' | 'Not Voting';
  voteDate: string;
  billId?: string;
  createdAt: string;
  rollCall: {
    id: string;
    congress: number;
    chamber: string;
    rollCallNumber: number;
    voteQuestion?: string;
    voteResult?: string;
  };
  bill?: {
    id: string;
    title: string;
    billType: string;
    billNumber: number;
  };
}

export async function getMembersByZip(
  zipCode: string
): Promise<ApiResponse<ZipCodeResult>> {
  return fetchApi(`/v1/members/by-zip/${zipCode}`);
}

export async function confirmRepresentative(
  zipCode: string,
  address: string,
  city: string,
  state: string
): Promise<ApiResponse<ConfirmResult>> {
  const params = new URLSearchParams({ address, city, state });
  const apiBase = getApiBase();
  const res = await fetch(`${apiBase}/v1/members/by-zip/${zipCode}/confirm?${params}`);
  if (!res.ok) throw new Error(`API error: ${res.status}`);
  return res.json();
}

export async function getMembers(params?: {
  state?: string;
  party?: string;
  chamber?: string;
  limit?: number;
  offset?: number;
}): Promise<ApiResponse<MemberListItem[]>> {
  const searchParams = new URLSearchParams();
  if (params?.state) searchParams.set('state', params.state);
  if (params?.party) searchParams.set('party', params.party);
  if (params?.chamber) searchParams.set('chamber', params.chamber);
  if (params?.limit) searchParams.set('limit', params.limit.toString());
  if (params?.offset) searchParams.set('offset', params.offset.toString());

  const query = searchParams.toString();
  return fetchApi(`/v1/members${query ? `?${query}` : ''}`);
}

export async function getMember(memberId: string): Promise<ApiResponse<Member>> {
  return fetchApi(`/v1/members/${memberId}`);
}

export async function getMemberVotes(
  memberId: string,
  params?: { limit?: number; offset?: number }
): Promise<ApiResponse<Vote[]>> {
  const searchParams = new URLSearchParams();
  if (params?.limit) searchParams.set('limit', params.limit.toString());
  if (params?.offset) searchParams.set('offset', params.offset.toString());

  const query = searchParams.toString();
  return fetchApi(`/v1/members/${memberId}/votes${query ? `?${query}` : ''}`);
}

// Bill types
export interface BillListItem {
  id: string;
  congress: number;
  billType: string;
  billNumber: number;
  title: string;
  summary?: string;
  sponsorId?: string;
  sponsorName?: string;
  sponsorParty?: string;
  introducedDate?: string;
  latestAction?: string;
  latestActionDate?: string;
  policyArea?: string;
  voteCount?: number;
}

export interface BillRollCall {
  id: string;
  chamber: string;
  rollCallNumber: number;
  voteDate: string;
  voteQuestion?: string;
  voteResult?: string;
  yeaTotal?: number;
  nayTotal?: number;
  republicanYea?: number;
  republicanNay?: number;
  democratYea?: number;
  democratNay?: number;
}

export interface BillDetail extends BillListItem {
  fullTextUrl?: string;
  subjects?: string[];
  rollCalls?: BillRollCall[];
}

export async function getBills(params?: {
  q?: string;
  congress?: number;
  chamber?: string;
  policyArea?: string;
  sponsorId?: string;
  limit?: number;
  offset?: number;
  sort?: string;
  order?: 'asc' | 'desc';
}): Promise<ApiResponse<BillListItem[]>> {
  const searchParams = new URLSearchParams();
  if (params?.q) searchParams.set('q', params.q);
  if (params?.congress) searchParams.set('congress', params.congress.toString());
  if (params?.chamber) searchParams.set('chamber', params.chamber);
  if (params?.policyArea) searchParams.set('policyArea', params.policyArea);
  if (params?.sponsorId) searchParams.set('sponsorId', params.sponsorId);
  if (params?.limit) searchParams.set('limit', params.limit.toString());
  if (params?.offset) searchParams.set('offset', params.offset.toString());
  if (params?.sort) searchParams.set('sort', params.sort);
  if (params?.order) searchParams.set('order', params.order);

  const query = searchParams.toString();
  return fetchApi(`/v1/bills${query ? `?${query}` : ''}`);
}

export async function getBill(billId: string): Promise<ApiResponse<BillDetail>> {
  return fetchApi(`/v1/bills/${billId}`);
}

// Stats types
export interface PlatformStats {
  memberCount: number;
  billCount: number;
  voteCount: number;
  rollCallCount: number;
}

export async function getStats(): Promise<ApiResponse<PlatformStats>> {
  const apiBase = getApiBase();
  const res = await fetch(`${apiBase}/v1/stats`, {
    next: { revalidate: 3600 }, // Cache for 1 hour
  });

  if (!res.ok) {
    throw new Error(`API error: ${res.status}`);
  }

  return res.json();
}

// Rankings types
export interface RankedMember {
  id: string;
  bioguideId: string;
  fullName: string;
  party: 'Republican' | 'Democrat' | 'Independent';
  stateCode: string;
  chamber: 'house' | 'senate';
  district?: string;
  score: number;
  rank: number;
}

export interface RankingsData {
  rankings: RankedMember[];
  total: number;
  category: string;
}

export interface RankingCategory {
  id: string;
  name: string;
  description: string;
}

export async function getRankingCategories(): Promise<ApiResponse<{ categories: RankingCategory[] }>> {
  return fetchApi('/v1/rankings');
}

export async function getPartyAlignmentRanking(params?: {
  chamber?: string;
  party?: string;
  limit?: number;
  offset?: number;
  order?: 'asc' | 'desc';
}): Promise<ApiResponse<RankingsData>> {
  const searchParams = new URLSearchParams();
  if (params?.chamber) searchParams.set('chamber', params.chamber);
  if (params?.party) searchParams.set('party', params.party);
  if (params?.limit) searchParams.set('limit', params.limit.toString());
  if (params?.offset) searchParams.set('offset', params.offset.toString());
  if (params?.order) searchParams.set('order', params.order);

  const query = searchParams.toString();
  return fetchApi(`/v1/rankings/party-alignment${query ? `?${query}` : ''}`);
}

export async function getAttendanceRanking(params?: {
  chamber?: string;
  party?: string;
  limit?: number;
  offset?: number;
  order?: 'asc' | 'desc';
}): Promise<ApiResponse<RankingsData>> {
  const searchParams = new URLSearchParams();
  if (params?.chamber) searchParams.set('chamber', params.chamber);
  if (params?.party) searchParams.set('party', params.party);
  if (params?.limit) searchParams.set('limit', params.limit.toString());
  if (params?.offset) searchParams.set('offset', params.offset.toString());
  if (params?.order) searchParams.set('order', params.order);

  const query = searchParams.toString();
  return fetchApi(`/v1/rankings/attendance${query ? `?${query}` : ''}`);
}

// Finance types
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

export async function getMemberFinance(memberId: string, cycle?: number): Promise<ApiResponse<FinanceSummary>> {
  const params = cycle ? `?cycle=${cycle}` : '';
  return fetchApi(`/v1/members/${memberId}/finance${params}`);
}

export async function getMemberIndustries(memberId: string, params?: {
  cycle?: number;
  limit?: number;
}): Promise<ApiResponse<IndustryBreakdown[]>> {
  const searchParams = new URLSearchParams();
  if (params?.cycle) searchParams.set('cycle', params.cycle.toString());
  if (params?.limit) searchParams.set('limit', params.limit.toString());
  const query = searchParams.toString();
  return fetchApi(`/v1/members/${memberId}/finance/industries${query ? `?${query}` : ''}`);
}

export async function getMemberDonors(memberId: string, params?: {
  cycle?: number;
  limit?: number;
}): Promise<ApiResponse<TopDonor[]>> {
  const searchParams = new URLSearchParams();
  if (params?.cycle) searchParams.set('cycle', params.cycle.toString());
  if (params?.limit) searchParams.set('limit', params.limit.toString());
  const query = searchParams.toString();
  return fetchApi(`/v1/members/${memberId}/finance/donors${query ? `?${query}` : ''}`);
}
