import { query, queryOne, createLogger } from '@democracy-watch/shared';
import { CiceroClient } from '../clients/cicero-client';
import { GoogleCivicClient } from '../clients/google-civic-client';
import {
  Member,
  MemberListItem,
  MemberVote,
  PaginatedResponse,
  MemberListOptions,
  ListOptions,
} from '@democracy-watch/shared';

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

const logger = createLogger('member-service');

export class MemberService {
  private ciceroClient: CiceroClient | null | undefined = undefined;
  private ciceroClientPromise: Promise<CiceroClient | null> | null = null;

  private async getCiceroClient(): Promise<CiceroClient | null> {
    // Return cached client if already initialized
    if (this.ciceroClient !== undefined) {
      return this.ciceroClient;
    }

    // Ensure only one initialization happens
    if (!this.ciceroClientPromise) {
      this.ciceroClientPromise = CiceroClient.create().then((client) => {
        this.ciceroClient = client;
        return client;
      });
    }

    return this.ciceroClientPromise;
  }
  async list(options: MemberListOptions): Promise<PaginatedResponse<MemberListItem>> {
    const {
      state,
      party,
      chamber,
      active = true,
      limit = 20,
      offset = 0,
      sort = 'full_name',
      order = 'asc',
    } = options;

    const conditions: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;

    if (state) {
      conditions.push(`state_code = $${paramIndex++}`);
      params.push(state);
    }
    if (party) {
      conditions.push(`party = $${paramIndex++}`);
      params.push(party);
    }
    if (chamber) {
      conditions.push(`chamber = $${paramIndex++}`);
      params.push(chamber);
    }
    if (active !== undefined) {
      conditions.push(`is_active = $${paramIndex++}`);
      params.push(active);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sortColumn = this.mapSortColumn(sort);
    const orderDir = order === 'desc' ? 'DESC' : 'ASC';

    const countQuery = `SELECT COUNT(*) as count FROM members.members ${whereClause}`;
    const countResult = await queryOne<{ count: string }>(countQuery, params);
    const total = parseInt(countResult?.count || '0');

    const dataQuery = `
      SELECT
        id, bioguide_id, full_name, party, state_code, chamber, district,
        is_active, deviation_score, party_alignment_score
      FROM members.members
      ${whereClause}
      ORDER BY ${sortColumn} ${orderDir}
      LIMIT $${paramIndex++} OFFSET $${paramIndex++}
    `;

    const rows = await query<{
      id: string;
      bioguide_id: string;
      full_name: string;
      party: string;
      state_code: string;
      chamber: string;
      district: string | null;
      is_active: boolean;
      deviation_score: number | null;
      party_alignment_score: number | null;
    }>(dataQuery, [...params, limit, offset]);

    const data: MemberListItem[] = rows.map((row) => ({
      id: row.id,
      bioguideId: row.bioguide_id,
      fullName: row.full_name,
      party: row.party as 'Republican' | 'Democrat' | 'Independent',
      stateCode: row.state_code,
      chamber: row.chamber as 'house' | 'senate',
      district: row.district || undefined,
      isActive: row.is_active,
      deviationScore: row.deviation_score || undefined,
      partyAlignmentScore: row.party_alignment_score || undefined,
    }));

    return {
      data,
      meta: {
        total,
        limit,
        offset,
        hasMore: offset + data.length < total,
      },
    };
  }

  async getById(id: string): Promise<Member | null> {
    // Check if id looks like a UUID (36 chars with hyphens)
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

    const sql = isUuid
      ? `
        SELECT m.*, s.name as state_name,
          (SELECT COUNT(*) FROM voting.votes v WHERE v.member_id = m.id) as total_votes
        FROM members.members m
        JOIN public.states s ON s.code = m.state_code
        WHERE m.id = $1
      `
      : `
        SELECT m.*, s.name as state_name,
          (SELECT COUNT(*) FROM voting.votes v WHERE v.member_id = m.id) as total_votes
        FROM members.members m
        JOIN public.states s ON s.code = m.state_code
        WHERE m.bioguide_id = $1
      `;

    const row = await queryOne<Record<string, unknown>>(sql, [id]);
    if (!row) return null;

    return this.mapRowToMember(row);
  }

  async getByZipCode(zipCode: string): Promise<ZipCodeResult | null> {
    // Step 1: Try database lookup (cached ZIPs from previous lookups or seed data)
    let districts = await this.lookupDistrictsFromDb(zipCode);

    // Step 2: If not found in database, try Cicero API fallback
    if (districts.length === 0) {
      const cicero = await this.getCiceroClient();

      if (cicero) {
        logger.info({ zipCode }, 'ZIP not in database, trying Cicero API');

        const ciceroResult = await cicero.getDistrictByZip(zipCode);

        if (ciceroResult) {
          const stateInfo = await queryOne<{ name: string }>(
            'SELECT name FROM public.states WHERE code = $1',
            [ciceroResult.stateCode]
          );

          if (stateInfo) {
            districts = [{
              state_code: ciceroResult.stateCode,
              district_number: ciceroResult.districtNumber,
              district_id: `${ciceroResult.stateCode}-${ciceroResult.districtNumber}`,
              state_name: stateInfo.name,
            }];

            await cicero.cacheResult(zipCode, ciceroResult);
          }
        }
      } else {
        logger.debug({ zipCode }, 'Cicero client not available for fallback lookup');
      }
    }

    if (districts.length === 0) {
      logger.debug({ zipCode }, 'No district found for ZIP code');
      return null;
    }

    const stateCode = districts[0].state_code;
    const stateName = districts[0].state_name;

    // Step 3: Get senators (same for all districts in a state)
    const senators = await this.getSenators(stateCode);

    // Step 4: Get house rep for each district
    const houseDistricts = await Promise.all(
      districts.map(async (d) => {
        const rep = await this.getHouseRep(stateCode, d.district_number);
        return {
          districtId: d.district_id,
          member: rep,
        };
      })
    );

    // Filter out districts where we couldn't find the rep in our DB
    const validDistricts = houseDistricts.filter(
      (d): d is { districtId: string; member: MemberListItem } => d.member !== null
    );

    const confirmed = districts.length === 1;

    return {
      zipCode,
      state: { code: stateCode, name: stateName },
      senators,
      representatives: {
        confirmed,
        count: validDistricts.length,
        districts: validDistricts,
        message: confirmed
          ? undefined
          : `This ZIP code spans ${districts.length} congressional districts. Enter your address below for an exact match.`,
      },
    };
  }

  private googleCivicClient: GoogleCivicClient | null | undefined = undefined;
  private googleCivicClientPromise: Promise<GoogleCivicClient | null> | null = null;

  private async getGoogleCivicClient(): Promise<GoogleCivicClient | null> {
    if (this.googleCivicClient !== undefined) {
      return this.googleCivicClient;
    }
    if (!this.googleCivicClientPromise) {
      this.googleCivicClientPromise = GoogleCivicClient.create().then((client) => {
        this.googleCivicClient = client;
        return client;
      });
    }
    return this.googleCivicClientPromise;
  }

  async confirmByAddress(
    zipCode: string,
    address: string,
    city: string,
    state: string
  ): Promise<ConfirmResult | null> {
    const civic = await this.getGoogleCivicClient();
    if (!civic) {
      logger.warn('Google Civic client not available for address confirmation');
      return null;
    }

    const result = await civic.getDistrictByAddress(address, city, state, zipCode);
    if (!result) return null;

    const senators = await this.getSenators(result.stateCode);
    const representative = await this.getHouseRep(result.stateCode, result.districtNumber);
    const districtId = `${result.stateCode}-${result.districtNumber}`;

    return {
      confirmed: true,
      addressUsed: `${address}, ${city}, ${state} ${zipCode}`,
      districtId,
      senators,
      representative,
    };
  }

  private async lookupDistrictsFromDb(zipCode: string): Promise<Array<{
    state_code: string;
    district_number: string;
    district_id: string;
    state_name: string;
  }>> {
    const districtQuery = `
      SELECT
        zd.state_code,
        CASE WHEN zd.is_at_large THEN 'AL'
             ELSE LPAD(zd.district_number::text, 2, '0')
        END as district_number,
        zd.district_id,
        s.name as state_name
      FROM members.zip_to_districts zd
      JOIN public.states s ON s.code = zd.state_code
      WHERE zd.zip_code = $1
      ORDER BY zd.district_number
    `;

    return query<{
      state_code: string;
      district_number: string;
      district_id: string;
      state_name: string;
    }>(districtQuery, [zipCode]);
  }

  private async getSenators(stateCode: string): Promise<MemberListItem[]> {
    const rows = await query<{
      id: string;
      bioguide_id: string;
      full_name: string;
      party: string;
      state_code: string;
      chamber: string;
      district: string | null;
      is_active: boolean;
      deviation_score: number | null;
      party_alignment_score: number | null;
    }>(`
      SELECT id, bioguide_id, full_name, party, state_code, chamber, district,
             is_active, deviation_score, party_alignment_score
      FROM members.members
      WHERE state_code = $1 AND chamber = 'senate' AND is_active = TRUE
      ORDER BY full_name
    `, [stateCode]);

    return rows.map((row) => this.mapRowToMemberListItem(row));
  }

  private async getHouseRep(
    stateCode: string,
    districtNumber: string | null
  ): Promise<MemberListItem | null> {
    // At-large districts are stored as '0' in members table but may come in as 'AL'
    const dbDistrict = districtNumber === 'AL' ? '0' : districtNumber;

    const row = await queryOne<{
      id: string;
      bioguide_id: string;
      full_name: string;
      party: string;
      state_code: string;
      chamber: string;
      district: string | null;
      is_active: boolean;
      deviation_score: number | null;
      party_alignment_score: number | null;
    }>(`
      SELECT id, bioguide_id, full_name, party, state_code, chamber, district,
             is_active, deviation_score, party_alignment_score
      FROM members.members
      WHERE state_code = $1 AND chamber = 'house' AND district = $2 AND is_active = TRUE
      LIMIT 1
    `, [stateCode, dbDistrict]);

    return row ? this.mapRowToMemberListItem(row) : null;
  }

  private mapRowToMemberListItem(row: {
    id: string;
    bioguide_id: string;
    full_name: string;
    party: string;
    state_code: string;
    chamber: string;
    district: string | null;
    is_active: boolean;
    deviation_score: number | null;
    party_alignment_score: number | null;
  }): MemberListItem {
    return {
      id: row.id,
      bioguideId: row.bioguide_id,
      fullName: row.full_name,
      party: row.party as 'Republican' | 'Democrat' | 'Independent',
      stateCode: row.state_code,
      chamber: row.chamber as 'house' | 'senate',
      district: row.district || undefined,
      isActive: row.is_active,
      deviationScore: row.deviation_score || undefined,
      partyAlignmentScore: row.party_alignment_score || undefined,
    };
  }

  async getVotes(
    memberId: string,
    options: ListOptions
  ): Promise<PaginatedResponse<MemberVote>> {
    const { limit = 20, offset = 0 } = options;

    // First resolve the member's UUID (memberId can be UUID or bioguide_id)
    const memberLookup = await queryOne<{ id: string }>(
      `SELECT id FROM members.members WHERE id::text = $1 OR bioguide_id = $1`,
      [memberId]
    );

    if (!memberLookup) {
      return { data: [], meta: { total: 0, limit, offset, hasMore: false } };
    }

    const resolvedMemberId = memberLookup.id;

    const countQuery = `
      SELECT COUNT(*) as count
      FROM voting.votes v
      WHERE v.member_id = $1
    `;
    const countResult = await queryOne<{ count: string }>(countQuery, [resolvedMemberId]);
    const total = parseInt(countResult?.count || '0');

    const dataQuery = `
      SELECT
        v.id, v.member_id, v.roll_call_id, v.position,
        COALESCE(v.vote_date, rc.vote_date) as vote_date,
        v.bill_id,
        rc.congress, rc.chamber, rc.roll_call_number, rc.vote_question, rc.vote_result,
        b.id as bill_id, b.title as bill_title, b.bill_type, b.bill_number
      FROM voting.votes v
      JOIN voting.roll_calls rc ON rc.id = v.roll_call_id
      LEFT JOIN voting.bills b ON b.id = v.bill_id
      WHERE v.member_id = $1
      ORDER BY COALESCE(v.vote_date, rc.vote_date) DESC NULLS LAST
      LIMIT $2 OFFSET $3
    `;

    const rows = await query<Record<string, unknown>>(dataQuery, [resolvedMemberId, limit, offset]);

    const data: MemberVote[] = rows.map((row) => ({
      id: row.id as string,
      memberId: row.member_id as string,
      rollCallId: row.roll_call_id as string,
      position: row.position as 'Yea' | 'Nay' | 'Present' | 'Not Voting',
      voteDate: row.vote_date as string,
      billId: row.bill_id as string | undefined,
      createdAt: '',
      rollCall: {
        id: row.roll_call_id as string,
        congress: row.congress as number,
        chamber: row.chamber as string,
        rollCallNumber: row.roll_call_number as number,
        voteQuestion: row.vote_question as string | undefined,
        voteResult: row.vote_result as string | undefined,
      },
      bill: row.bill_id
        ? {
            id: row.bill_id as string,
            title: row.bill_title as string,
            billType: row.bill_type as string,
            billNumber: row.bill_number as number,
          }
        : undefined,
    }));

    return {
      data,
      meta: {
        total,
        limit,
        offset,
        hasMore: offset + data.length < total,
      },
    };
  }

  private mapSortColumn(sort: string): string {
    const mapping: Record<string, string> = {
      fullName: 'full_name',
      name: 'full_name',
      state: 'state_code',
      party: 'party',
      deviation: 'deviation_score',
      alignment: 'party_alignment_score',
    };
    return mapping[sort] || 'full_name';
  }

  private mapRowToMember(row: Record<string, unknown>): Member {
    return {
      id: row.id as string,
      bioguideId: row.bioguide_id as string,
      thomasId: row.thomas_id as string | undefined,
      govtrackId: row.govtrack_id as number | undefined,
      openSecretsId: row.opensecrets_id as string | undefined,
      fecId: row.fec_id as string | undefined,
      firstName: row.first_name as string,
      lastName: row.last_name as string,
      fullName: row.full_name as string,
      party: row.party as 'Republican' | 'Democrat' | 'Independent',
      stateCode: row.state_code as string,
      chamber: row.chamber as 'house' | 'senate',
      district: row.district as string | undefined,
      currentTermStart: row.current_term_start as string | undefined,
      currentTermEnd: row.current_term_end as string | undefined,
      isActive: row.is_active as boolean,
      websiteUrl: row.website_url as string | undefined,
      twitterHandle: row.twitter_handle as string | undefined,
      totalVotes: (row.total_votes as number) || 0,
      promisesTracked: (row.promises_tracked as number) || 0,
      deviationScore: row.deviation_score as number | undefined,
      partyAlignmentScore: row.party_alignment_score as number | undefined,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
  }
}
