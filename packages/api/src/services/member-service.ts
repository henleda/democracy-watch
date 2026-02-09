import { query, queryOne, createLogger, getApiKey } from '@democracy-watch/shared';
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
    districts: Array<{
      districtId: string;
      member: MemberListItem;
    }>;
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
    // Query all districts for this zip and join with members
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
      district_id: string;
      is_multi_district: boolean;
      state_name: string;
    }>(`
      WITH zip_districts AS (
        SELECT
          district_id, state_code, district_number, is_at_large,
          (COUNT(*) OVER ()) > 1 AS is_multi_district
        FROM members.zip_to_districts
        WHERE zip_code = $1
      )
      SELECT
        m.id, m.bioguide_id, m.full_name, m.party, m.state_code, m.chamber,
        m.district, m.is_active, m.deviation_score, m.party_alignment_score,
        zd.district_id, zd.is_multi_district,
        s.name as state_name
      FROM zip_districts zd
      JOIN members.members m ON (
        m.state_code = zd.state_code
        AND m.is_active = TRUE
        AND (
          m.chamber = 'senate'
          OR (m.chamber = 'house' AND m.district = zd.district_number::text)
          OR (m.chamber = 'house' AND zd.is_at_large AND m.district IS NULL)
        )
      )
      JOIN public.states s ON s.code = zd.state_code
      ORDER BY m.chamber DESC, m.full_name
    `, [zipCode]);

    if (rows.length === 0) {
      logger.debug({ zipCode }, 'No representatives found for ZIP code');
      return null;
    }

    const state = { code: rows[0].state_code, name: rows[0].state_name };
    const isMultiDistrict = rows[0].is_multi_district;

    // Separate senators (deduplicated) and house members (grouped by district)
    const senators: MemberListItem[] = [];
    const seenSenators = new Set<string>();
    const districtMap = new Map<string, { districtId: string; member: MemberListItem }>();

    for (const row of rows) {
      const member = this.mapRowToListItem(row);

      if (row.chamber === 'senate') {
        if (!seenSenators.has(row.bioguide_id)) {
          seenSenators.add(row.bioguide_id);
          senators.push(member);
        }
      } else if (row.chamber === 'house') {
        if (!districtMap.has(row.district_id)) {
          districtMap.set(row.district_id, { districtId: row.district_id, member });
        }
      }
    }

    const districts = Array.from(districtMap.values());

    return {
      zipCode,
      state,
      senators,
      representatives: {
        confirmed: districts.length === 1,
        count: districts.length,
        districts,
        message: districts.length > 1
          ? `Your ZIP code (${zipCode}) spans ${districts.length} congressional districts. Enter your street address to confirm which representative serves your exact location.`
          : undefined,
      },
    };
  }

  async confirmByAddress(
    address: string,
    city: string,
    state: string,
    zip: string
  ): Promise<ConfirmResult | null> {
    const fullAddress = `${address}, ${city}, ${state} ${zip}`;

    const civicApiKeyArn = process.env.GOOGLE_CIVIC_API_KEY_ARN;
    if (!civicApiKeyArn) {
      logger.warn('GOOGLE_CIVIC_API_KEY_ARN not configured');
      return null;
    }

    const civicApiKey = await getApiKey(civicApiKeyArn);

    const civicUrl = new URL('https://www.googleapis.com/civicinfo/v2/representatives');
    civicUrl.searchParams.set('address', fullAddress);
    civicUrl.searchParams.set('key', civicApiKey);
    civicUrl.searchParams.set('roles', 'legislatorLowerBody');

    const civicResponse = await fetch(civicUrl.toString());
    if (!civicResponse.ok) {
      logger.error({ status: civicResponse.status }, 'Google Civic API error');
      return null;
    }

    const civicData = await civicResponse.json() as {
      divisions?: Record<string, unknown>;
    };

    // Extract congressional district from division keys
    // Format: ocd-division/country:us/state:tx/cd:21
    let districtId: string | null = null;
    let districtNumber: string | null = null;
    const stateUpper = state.toUpperCase();

    for (const divisionKey of Object.keys(civicData.divisions || {})) {
      const cdMatch = divisionKey.match(/\/cd:(\d+)$/);
      if (cdMatch) {
        districtNumber = cdMatch[1];
        districtId = `${stateUpper}-${parseInt(districtNumber)}`;
        break;
      }
    }

    if (!districtId) {
      logger.debug({ address: fullAddress }, 'No district found in Civic API response');
      return null;
    }

    // Look up the representative for this confirmed district
    const memberRows = await query<{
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
      WHERE state_code = $1
        AND is_active = TRUE
        AND (
          chamber = 'senate'
          OR (chamber = 'house' AND district = $2)
        )
      ORDER BY chamber DESC, full_name
    `, [stateUpper, districtNumber]);

    const senators: MemberListItem[] = [];
    let representative: MemberListItem | null = null;

    for (const row of memberRows) {
      const member = this.mapRowToListItem(row);
      if (row.chamber === 'senate') {
        senators.push(member);
      } else if (row.chamber === 'house' && !representative) {
        representative = member;
      }
    }

    return {
      confirmed: true,
      addressUsed: fullAddress,
      districtId,
      senators,
      representative,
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

  private mapRowToListItem(row: {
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
