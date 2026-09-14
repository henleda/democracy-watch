import { query, createLogger } from '@democracy-watch/shared';
import { FecApiClient, FecScheduleAResult } from './client';

const logger = createLogger('fec-contributions');

export interface ContributionIngestResult {
  inserted: number;
  updated: number;
  errors: number;
  totalProcessed: number;
}

/**
 * Ingest Schedule A (individual contributions) for a given committee/member.
 * Uses cursor-based pagination via last_index to page through results.
 * Writes to the existing finance.raw_contributions table.
 */
export async function ingestContributions(
  fecClient: FecApiClient,
  committeeId: string,
  candidateId: string,
  options: {
    cycle?: number;
    maxPages?: number;
  } = {}
): Promise<ContributionIngestResult> {
  const result: ContributionIngestResult = {
    inserted: 0,
    updated: 0,
    errors: 0,
    totalProcessed: 0,
  };

  const cycle = options.cycle || new Date().getFullYear();
  const maxPages = options.maxPages || 50;
  let pageCount = 0;
  let lastIndex: string | undefined;
  let lastDate: string | undefined;

  logger.info({ committeeId, candidateId, cycle }, 'Starting contribution ingestion');

  while (pageCount < maxPages) {
    try {
      const response = await fecClient.getScheduleA(committeeId, {
        twoYearTransactionPeriod: cycle,
        perPage: 100,
        lastIndex,
        lastContributionReceiptDate: lastDate,
      });

      const contributions = response.results;
      if (contributions.length === 0) break;

      for (const contrib of contributions) {
        try {
          await upsertContribution(contrib, candidateId, cycle);
          result.inserted++;
        } catch (error) {
          logger.error({ error, subId: contrib.sub_id }, 'Failed to upsert contribution');
          result.errors++;
        }
        result.totalProcessed++;
      }

      // Check for cursor-based pagination
      if (response.pagination.last_indexes) {
        lastIndex = response.pagination.last_indexes.last_index;
        lastDate = response.pagination.last_indexes.last_contribution_receipt_date;
      } else {
        break;
      }

      pageCount++;

      if (pageCount % 10 === 0) {
        logger.info(
          { pageCount, inserted: result.inserted, committeeId },
          'Contribution ingestion progress'
        );
      }
    } catch (error) {
      logger.error({ error, committeeId, pageCount }, 'Failed to fetch contributions page');
      result.errors++;
      break;
    }
  }

  logger.info({ result, committeeId }, 'Contribution ingestion completed');
  return result;
}

/**
 * Upsert a single contribution into finance.raw_contributions.
 * Uses fec_transaction_id (sub_id) as the unique key to avoid duplicates.
 */
async function upsertContribution(
  contrib: FecScheduleAResult,
  candidateId: string,
  cycle: number
): Promise<void> {
  const sql = `
    INSERT INTO finance.raw_contributions (
      fec_transaction_id, committee_id, candidate_id,
      contributor_name, contributor_employer, contributor_occupation,
      contributor_city, contributor_state, contributor_zip,
      contribution_amount, contribution_date,
      transaction_type, cycle
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
    ON CONFLICT (fec_transaction_id)
    DO UPDATE SET
      contribution_amount = EXCLUDED.contribution_amount,
      contributor_name = EXCLUDED.contributor_name,
      contributor_employer = EXCLUDED.contributor_employer,
      contributor_occupation = EXCLUDED.contributor_occupation
  `;

  await query(sql, [
    contrib.sub_id,
    contrib.committee_id,
    candidateId,
    contrib.contributor_name,
    contrib.contributor_employer,
    contrib.contributor_occupation,
    contrib.contributor_city,
    contrib.contributor_state,
    contrib.contributor_zip,
    contrib.contribution_receipt_amount,
    contrib.contribution_receipt_date,
    contrib.receipt_type,
    cycle,
  ]);
}
