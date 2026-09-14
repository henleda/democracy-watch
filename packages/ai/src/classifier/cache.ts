import { query, queryOne, createLogger } from '@democracy-watch/shared';
import { normalizeEmployer, normalizeOccupation } from './normalize';

const logger = createLogger('classification-cache');

export interface CachedClassification {
  industryCode: string;
  industryName: string;
  confidence: number;
}

export async function lookupCache(
  employer: string | null,
  occupation: string | null
): Promise<CachedClassification | null> {
  const normEmployer = normalizeEmployer(employer);
  const normOccupation = normalizeOccupation(occupation);

  if (!normEmployer && !normOccupation) return null;

  const result = await queryOne<{
    industry_code: string;
    industry_name: string;
    confidence: number;
  }>(
    `SELECT industry_code, industry_name, confidence
     FROM finance.classification_cache
     WHERE employer = $1 AND occupation = $2`,
    [normEmployer, normOccupation]
  );

  if (result) {
    // Increment hit count
    await query(
      `UPDATE finance.classification_cache
       SET hit_count = hit_count + 1, updated_at = NOW()
       WHERE employer = $1 AND occupation = $2`,
      [normEmployer, normOccupation]
    );

    return {
      industryCode: result.industry_code,
      industryName: result.industry_name,
      confidence: result.confidence,
    };
  }

  return null;
}

export async function writeCache(
  employer: string | null,
  occupation: string | null,
  industryCode: string,
  industryName: string,
  confidence: number
): Promise<void> {
  const normEmployer = normalizeEmployer(employer);
  const normOccupation = normalizeOccupation(occupation);

  await query(
    `INSERT INTO finance.classification_cache (employer, occupation, industry_code, industry_name, confidence)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (employer, occupation)
     DO UPDATE SET
       industry_code = EXCLUDED.industry_code,
       industry_name = EXCLUDED.industry_name,
       confidence = EXCLUDED.confidence,
       hit_count = finance.classification_cache.hit_count + 1,
       updated_at = NOW()`,
    [normEmployer, normOccupation, industryCode, industryName, confidence]
  );
}
