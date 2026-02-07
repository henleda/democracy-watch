import { Handler } from 'aws-lambda';
import { CongressApiClient } from './congress/client';
import { createLogger, getApiKey, query, queryOne, closePool } from '@democracy-watch/shared';

const logger = createLogger('bill-enrich');

export interface BillEnrichEvent {
  congress: number;
  type: string;
  number: number;
}

export interface BillEnrichResult {
  success: boolean;
  bill: string;
  status: 'complete' | 'not_found' | 'partial' | 'error';
  enriched?: {
    summary: boolean;
    sponsor: boolean;
    policyArea: boolean;
    subjectCount: number;
  };
  error?: string;
}

export const handler: Handler<BillEnrichEvent, BillEnrichResult> = async (event) => {
  const { congress, type, number } = event;
  const billId = `${type}-${congress}-${number}`;

  logger.info({ billId }, 'Starting bill enrichment');

  try {
    const apiKeyArn = process.env.CONGRESS_API_KEY_ARN;
    if (!apiKeyArn) {
      throw new Error('CONGRESS_API_KEY_ARN environment variable not set');
    }

    const apiKey = await getApiKey(apiKeyArn);
    const client = new CongressApiClient(apiKey);

    // Fetch bill detail
    let detail;
    try {
      const response = await client.getBill(congress, type, number);
      detail = response.bill;
    } catch (error: unknown) {
      const err = error as { message?: string };
      if (err.message?.includes('404')) {
        // Bill not found in Congress.gov
        await markBillStatus(congress, type, number, 'not_found');
        return {
          success: true,
          bill: billId,
          status: 'not_found',
        };
      }
      throw error;
    }

    // Fetch summaries if available
    let summaries: Array<{ text: string; updateDate: string; versionCode: string }> = [];
    if (detail.summaries && detail.summaries.count > 0) {
      try {
        const response = await client.getBillSummaries(congress, type, number);
        summaries = response.summaries || [];
      } catch (e) {
        logger.warn({ billId }, 'Failed to fetch summaries');
      }
    }

    // Fetch subjects if available
    let subjects: string[] = [];
    if (detail.subjects && detail.subjects.count > 0) {
      try {
        const response = await client.getBillSubjects(congress, type, number);
        subjects = response.subjects?.legislativeSubjects?.map((s) => s.name) || [];
      } catch (e) {
        logger.warn({ billId }, 'Failed to fetch subjects');
      }
    }

    // Extract best summary
    const summary = extractBestSummary(summaries);

    // Resolve sponsor ID
    const sponsorId = await resolveSponsorId(detail.sponsors?.[0]?.bioguideId);

    // Resolve policy area ID
    const policyAreaId = await resolvePolicyAreaId(detail.policyArea?.name);

    // Build full text URL
    const fullTextUrl = buildCongressGovTextUrl(congress, type, number);

    // Upsert enriched data
    await upsertEnrichedBill({
      congress,
      type,
      number,
      title: detail.title,
      summary,
      sponsorId,
      introducedDate: detail.introducedDate,
      fullTextUrl,
      policyAreaId,
      subjects,
      latestAction: detail.latestAction?.text,
      latestActionDate: detail.latestAction?.actionDate,
    });

    const enriched = {
      summary: !!summary,
      sponsor: !!sponsorId,
      policyArea: !!policyAreaId,
      subjectCount: subjects.length,
    };

    const status = summary || sponsorId || policyAreaId ? 'complete' : 'partial';

    logger.info({ billId, status, enriched }, 'Bill enrichment completed');

    return {
      success: true,
      bill: billId,
      status,
      enriched,
    };
  } catch (error) {
    logger.error({ error, billId }, 'Bill enrichment failed');
    return {
      success: false,
      bill: billId,
      status: 'error',
      error: String(error),
    };
  } finally {
    await closePool();
  }
};

function extractBestSummary(
  summaries: Array<{ text: string; updateDate: string; versionCode: string }>
): string | null {
  if (!summaries || summaries.length === 0) return null;

  const sorted = [...summaries].sort((a, b) => {
    const dateA = new Date(a.updateDate).getTime();
    const dateB = new Date(b.updateDate).getTime();
    return dateB - dateA;
  });

  const text = sorted[0]?.text;
  if (!text) return null;

  return text.replace(/<[^>]*>/g, '').trim();
}

async function resolveSponsorId(bioguideId?: string): Promise<string | null> {
  if (!bioguideId) return null;
  const result = await queryOne<{ id: string }>(
    'SELECT id FROM members.members WHERE bioguide_id = $1',
    [bioguideId]
  );
  return result?.id || null;
}

async function resolvePolicyAreaId(policyAreaName?: string): Promise<number | null> {
  if (!policyAreaName) return null;

  const existing = await queryOne<{ id: number }>(
    'SELECT id FROM public.policy_areas WHERE name = $1',
    [policyAreaName]
  );
  if (existing) return existing.id;

  try {
    const inserted = await queryOne<{ id: number }>(
      `INSERT INTO public.policy_areas (name) VALUES ($1)
       ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [policyAreaName]
    );
    return inserted?.id || null;
  } catch {
    return null;
  }
}

function buildCongressGovTextUrl(congress: number, type: string, number: number): string {
  const ordinal = getOrdinal(congress);
  const chamberPath = {
    hr: 'house-bill',
    hres: 'house-resolution',
    hjres: 'house-joint-resolution',
    hconres: 'house-concurrent-resolution',
    s: 'senate-bill',
    sres: 'senate-resolution',
    sjres: 'senate-joint-resolution',
    sconres: 'senate-concurrent-resolution',
  }[type.toLowerCase()];

  if (!chamberPath) return '';
  return `https://www.congress.gov/bill/${ordinal}-congress/${chamberPath}/${number}/text`;
}

function getOrdinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

interface EnrichedBillData {
  congress: number;
  type: string;
  number: number;
  title: string;
  summary: string | null;
  sponsorId: string | null;
  introducedDate?: string;
  fullTextUrl: string;
  policyAreaId: number | null;
  subjects: string[];
  latestAction?: string;
  latestActionDate?: string;
}

async function upsertEnrichedBill(data: EnrichedBillData): Promise<void> {
  const sql = `
    UPDATE voting.bills SET
      title = $1,
      summary = COALESCE($2, summary),
      sponsor_id = COALESCE($3, sponsor_id),
      introduced_date = COALESCE($4, introduced_date),
      full_text_url = COALESCE($5, full_text_url),
      primary_policy_area_id = COALESCE($6, primary_policy_area_id),
      subjects = COALESCE($7, subjects),
      latest_action = COALESCE($8, latest_action),
      latest_action_date = COALESCE($9, latest_action_date),
      enriched_at = NOW(),
      enrichment_status = 'complete',
      updated_at = NOW()
    WHERE congress = $10 AND bill_type = $11 AND bill_number = $12
  `;

  await query(sql, [
    data.title,
    data.summary,
    data.sponsorId,
    data.introducedDate || null,
    data.fullTextUrl,
    data.policyAreaId,
    data.subjects.length > 0 ? data.subjects : null,
    data.latestAction || null,
    data.latestActionDate || null,
    data.congress,
    data.type.toLowerCase(),
    data.number,
  ]);
}

async function markBillStatus(
  congress: number,
  type: string,
  number: number,
  status: string
): Promise<void> {
  await query(
    `UPDATE voting.bills SET enrichment_status = $1, enriched_at = NOW(), updated_at = NOW()
     WHERE congress = $2 AND bill_type = $3 AND bill_number = $4`,
    [status, congress, type.toLowerCase(), number]
  );
}
