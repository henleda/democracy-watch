import { query, queryOne, createLogger } from '@democracy-watch/shared';

const logger = createLogger('promise-service');

export interface PromiseRecord {
  id: string;
  memberId: string;
  text: string;
  sourceUrl?: string;
  sourceType?: string;
  sourceDate?: string;
  policyArea?: string;
  status: string;
  createdAt: string;
}

export interface PromiseWithAlignments extends PromiseRecord {
  alignments: PromiseAlignment[];
}

export interface PromiseAlignment {
  id: string;
  billId?: string;
  billTitle?: string;
  rollCallId?: string;
  alignmentScore: number;
  explanation?: string;
  confidence: number;
}

export class PromiseService {
  async create(data: {
    memberId: string;
    text: string;
    sourceUrl?: string;
    sourceType?: string;
    sourceDate?: string;
    policyArea?: string;
  }): Promise<PromiseRecord> {
    const result = await queryOne<Record<string, unknown>>(
      `INSERT INTO promises.promises (member_id, text, source_url, source_type, source_date, policy_area)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [data.memberId, data.text, data.sourceUrl, data.sourceType, data.sourceDate, data.policyArea]
    );

    if (!result) throw new Error('Failed to create promise');

    return this.mapRowToPromise(result);
  }

  async getById(id: string): Promise<PromiseWithAlignments | null> {
    const row = await queryOne<Record<string, unknown>>(
      `SELECT * FROM promises.promises WHERE id = $1`,
      [id]
    );

    if (!row) return null;

    const alignments = await query<Record<string, unknown>>(
      `SELECT pva.*, b.title as bill_title
       FROM promises.promise_vote_alignments pva
       LEFT JOIN voting.bills b ON b.id = pva.bill_id
       WHERE pva.promise_id = $1
       ORDER BY ABS(pva.alignment_score) DESC`,
      [id]
    );

    return {
      ...this.mapRowToPromise(row),
      alignments: alignments.map((a) => ({
        id: a.id as string,
        billId: a.bill_id as string | undefined,
        billTitle: a.bill_title as string | undefined,
        rollCallId: a.roll_call_id as string | undefined,
        alignmentScore: parseFloat(a.alignment_score as string),
        explanation: a.explanation as string | undefined,
        confidence: parseFloat(a.confidence as string),
      })),
    };
  }

  async listByMember(
    memberId: string,
    options: { limit?: number; offset?: number; status?: string } = {}
  ): Promise<{ data: PromiseRecord[]; total: number }> {
    const { limit = 20, offset = 0, status } = options;

    const resolvedId = await this.resolveMemberId(memberId);
    if (!resolvedId) return { data: [], total: 0 };

    const conditions = ['member_id = $1'];
    const params: unknown[] = [resolvedId];
    let paramIndex = 2;

    if (status) {
      conditions.push(`status = $${paramIndex++}`);
      params.push(status);
    }

    const whereClause = conditions.join(' AND ');

    const countResult = await queryOne<{ count: string }>(
      `SELECT COUNT(*) as count FROM promises.promises WHERE ${whereClause}`,
      params
    );
    const total = parseInt(countResult?.count || '0');

    const rows = await query<Record<string, unknown>>(
      `SELECT * FROM promises.promises
       WHERE ${whereClause}
       ORDER BY created_at DESC
       LIMIT $${paramIndex++} OFFSET $${paramIndex++}`,
      [...params, limit, offset]
    );

    return {
      data: rows.map((r) => this.mapRowToPromise(r)),
      total,
    };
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

  private mapRowToPromise(row: Record<string, unknown>): PromiseRecord {
    return {
      id: row.id as string,
      memberId: row.member_id as string,
      text: row.text as string,
      sourceUrl: row.source_url as string | undefined,
      sourceType: row.source_type as string | undefined,
      sourceDate: row.source_date as string | undefined,
      policyArea: row.policy_area as string | undefined,
      status: row.status as string,
      createdAt: row.created_at as string,
    };
  }
}
