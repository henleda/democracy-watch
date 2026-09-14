import { query, createLogger } from '@democracy-watch/shared';

const logger = createLogger('rankings-service');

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

export interface RankingsResponse {
  rankings: RankedMember[];
  total: number;
  category: string;
}

export class RankingsService {
  async getPartyAlignmentRanking(options: {
    chamber?: 'house' | 'senate';
    party?: string;
    limit?: number;
    offset?: number;
    order?: 'asc' | 'desc';
  } = {}): Promise<RankingsResponse> {
    const { chamber, party, limit = 25, offset = 0, order = 'desc' } = options;

    const conditions: string[] = ['m.is_active = TRUE'];
    const params: unknown[] = [];
    let paramIndex = 1;

    if (chamber) {
      conditions.push(`m.chamber = $${paramIndex++}`);
      params.push(chamber);
    }
    if (party) {
      conditions.push(`m.party = $${paramIndex++}`);
      params.push(party);
    }

    const whereClause = conditions.join(' AND ');
    const orderDir = order === 'asc' ? 'ASC' : 'DESC';

    // Party alignment = % of votes matching party majority
    // For each member's votes, check if their position matches the majority of their party
    const sql = `
      WITH member_party_votes AS (
        SELECT
          v.member_id,
          COUNT(*) as total_votes,
          SUM(CASE
            WHEN m.party = 'Republican' AND (
              (v.position = 'Yea' AND rc.republican_yea > rc.republican_nay) OR
              (v.position = 'Nay' AND rc.republican_nay > rc.republican_yea)
            ) THEN 1
            WHEN m.party = 'Democrat' AND (
              (v.position = 'Yea' AND rc.democrat_yea > rc.democrat_nay) OR
              (v.position = 'Nay' AND rc.democrat_nay > rc.democrat_yea)
            ) THEN 1
            ELSE 0
          END) as aligned_votes
        FROM voting.votes v
        JOIN members.members m ON m.id = v.member_id
        JOIN voting.roll_calls rc ON rc.id = v.roll_call_id
        WHERE m.is_active = TRUE
          AND rc.republican_yea IS NOT NULL
          AND v.position IN ('Yea', 'Nay')
        GROUP BY v.member_id
        HAVING COUNT(*) >= 10
      )
      SELECT
        m.id, m.bioguide_id, m.full_name, m.party, m.state_code, m.chamber, m.district,
        ROUND((mpv.aligned_votes::numeric / mpv.total_votes::numeric) * 100, 1) as score,
        ROW_NUMBER() OVER (ORDER BY (mpv.aligned_votes::numeric / mpv.total_votes::numeric) ${orderDir}) as rank
      FROM member_party_votes mpv
      JOIN members.members m ON m.id = mpv.member_id
      WHERE ${whereClause}
      ORDER BY rank
      LIMIT $${paramIndex++} OFFSET $${paramIndex++}
    `;

    const rows = await query<Record<string, unknown>>(sql, [...params, limit, offset]);

    const countSql = `
      SELECT COUNT(*) as count
      FROM (
        SELECT v.member_id
        FROM voting.votes v
        JOIN members.members m ON m.id = v.member_id
        JOIN voting.roll_calls rc ON rc.id = v.roll_call_id
        WHERE m.is_active = TRUE
          AND rc.republican_yea IS NOT NULL
          AND v.position IN ('Yea', 'Nay')
          AND ${whereClause}
        GROUP BY v.member_id
        HAVING COUNT(*) >= 10
      ) sub
    `;
    const countParams = [...params]; // same filters without limit/offset
    const countResult = await query<{ count: string }>(countSql, countParams);
    const total = parseInt(countResult[0]?.count || '0');

    return {
      category: 'party-alignment',
      total,
      rankings: rows.map(row => ({
        id: row.id as string,
        bioguideId: row.bioguide_id as string,
        fullName: row.full_name as string,
        party: row.party as 'Republican' | 'Democrat' | 'Independent',
        stateCode: row.state_code as string,
        chamber: row.chamber as 'house' | 'senate',
        district: row.district as string | undefined,
        score: parseFloat(row.score as string),
        rank: parseInt(row.rank as string),
      })),
    };
  }

  async getAttendanceRanking(options: {
    chamber?: 'house' | 'senate';
    party?: string;
    limit?: number;
    offset?: number;
    order?: 'asc' | 'desc';
  } = {}): Promise<RankingsResponse> {
    const { chamber, party, limit = 25, offset = 0, order = 'desc' } = options;

    const conditions: string[] = ['m.is_active = TRUE'];
    const params: unknown[] = [];
    let paramIndex = 1;

    if (chamber) {
      conditions.push(`m.chamber = $${paramIndex++}`);
      params.push(chamber);
    }
    if (party) {
      conditions.push(`m.party = $${paramIndex++}`);
      params.push(party);
    }

    const whereClause = conditions.join(' AND ');
    const orderDir = order === 'asc' ? 'ASC' : 'DESC';

    // Attendance = % of roll calls where member voted (not 'Not Voting')
    const sql = `
      WITH chamber_roll_calls AS (
        SELECT chamber, COUNT(*) as total_roll_calls
        FROM voting.roll_calls
        WHERE congress = (SELECT MAX(congress) FROM voting.roll_calls)
        GROUP BY chamber
      ),
      member_attendance AS (
        SELECT
          v.member_id,
          m.chamber,
          COUNT(*) as votes_cast,
          SUM(CASE WHEN v.position != 'Not Voting' THEN 1 ELSE 0 END) as present_votes
        FROM voting.votes v
        JOIN members.members m ON m.id = v.member_id
        JOIN voting.roll_calls rc ON rc.id = v.roll_call_id
        WHERE m.is_active = TRUE
          AND rc.congress = (SELECT MAX(congress) FROM voting.roll_calls)
        GROUP BY v.member_id, m.chamber
        HAVING COUNT(*) >= 10
      )
      SELECT
        m.id, m.bioguide_id, m.full_name, m.party, m.state_code, m.chamber, m.district,
        ROUND((ma.present_votes::numeric / GREATEST(crc.total_roll_calls, 1)::numeric) * 100, 1) as score,
        ROW_NUMBER() OVER (ORDER BY (ma.present_votes::numeric / GREATEST(crc.total_roll_calls, 1)::numeric) ${orderDir}) as rank
      FROM member_attendance ma
      JOIN members.members m ON m.id = ma.member_id
      JOIN chamber_roll_calls crc ON crc.chamber = m.chamber
      WHERE ${whereClause}
      ORDER BY rank
      LIMIT $${paramIndex++} OFFSET $${paramIndex++}
    `;

    const rows = await query<Record<string, unknown>>(sql, [...params, limit, offset]);

    const countSql = `
      SELECT COUNT(*) as count
      FROM (
        SELECT v.member_id
        FROM voting.votes v
        JOIN members.members m ON m.id = v.member_id
        JOIN voting.roll_calls rc ON rc.id = v.roll_call_id
        WHERE m.is_active = TRUE
          AND rc.congress = (SELECT MAX(congress) FROM voting.roll_calls)
          AND ${whereClause}
        GROUP BY v.member_id
        HAVING COUNT(*) >= 10
      ) sub
    `;
    const countResult = await query<{ count: string }>(countSql, [...params]);
    const total = parseInt(countResult[0]?.count || '0');

    return {
      category: 'attendance',
      total,
      rankings: rows.map(row => ({
        id: row.id as string,
        bioguideId: row.bioguide_id as string,
        fullName: row.full_name as string,
        party: row.party as 'Republican' | 'Democrat' | 'Independent',
        stateCode: row.state_code as string,
        chamber: row.chamber as 'house' | 'senate',
        district: row.district as string | undefined,
        score: parseFloat(row.score as string),
        rank: parseInt(row.rank as string),
      })),
    };
  }
}
