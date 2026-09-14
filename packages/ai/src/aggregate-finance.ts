import { Handler } from 'aws-lambda';
import { query, createLogger, closePool } from '@democracy-watch/shared';

const logger = createLogger('aggregate-finance');

interface AggregateEvent {
  cycle?: number;
  memberId?: string;
}

export const handler: Handler<AggregateEvent> = async (event) => {
  const cycle = event.cycle || new Date().getFullYear();

  logger.info({ cycle, memberId: event.memberId }, 'Starting finance aggregation');

  try {
    const results = {
      industryTotals: 0,
      topDonors: 0,
      fundingSummaries: 0,
    };

    const memberFilter = event.memberId ? `AND rc.member_id = '${event.memberId}'` : '';

    // Step 1: Aggregate industry totals
    logger.info('Aggregating industry totals');
    const industryResult = await query<{ count: string }>(`
      INSERT INTO finance.member_industry_totals (member_id, industry_code, industry_name, total_amount, contribution_count, cycle)
      SELECT
        member_id,
        industry_code,
        industry_name,
        SUM(contribution_amount) as total_amount,
        COUNT(*) as contribution_count,
        $1 as cycle
      FROM finance.raw_contributions
      WHERE industry_code IS NOT NULL
        AND EXTRACT(YEAR FROM contribution_date) BETWEEN $1 - 1 AND $1
        ${memberFilter}
      GROUP BY member_id, industry_code, industry_name
      ON CONFLICT (member_id, industry_code, cycle)
      DO UPDATE SET
        total_amount = EXCLUDED.total_amount,
        contribution_count = EXCLUDED.contribution_count,
        industry_name = EXCLUDED.industry_name,
        updated_at = NOW()
      RETURNING id
    `, [cycle]);
    results.industryTotals = industryResult.length;

    // Step 2: Aggregate top donors
    logger.info('Aggregating top donors');
    const donorResult = await query<{ count: string }>(`
      INSERT INTO finance.member_top_donors (member_id, contributor_name, total_amount, contribution_count, industry_code, industry_name, cycle)
      SELECT
        member_id,
        contributor_name,
        SUM(contribution_amount) as total_amount,
        COUNT(*) as contribution_count,
        MODE() WITHIN GROUP (ORDER BY industry_code) as industry_code,
        MODE() WITHIN GROUP (ORDER BY industry_name) as industry_name,
        $1 as cycle
      FROM finance.raw_contributions
      WHERE contributor_name IS NOT NULL
        AND EXTRACT(YEAR FROM contribution_date) BETWEEN $1 - 1 AND $1
        ${memberFilter}
      GROUP BY member_id, contributor_name
      HAVING SUM(contribution_amount) >= 200
      ON CONFLICT (member_id, contributor_name, cycle)
      DO UPDATE SET
        total_amount = EXCLUDED.total_amount,
        contribution_count = EXCLUDED.contribution_count,
        industry_code = EXCLUDED.industry_code,
        industry_name = EXCLUDED.industry_name,
        updated_at = NOW()
      RETURNING id
    `, [cycle]);
    results.topDonors = donorResult.length;

    // Step 3: Generate funding summaries
    logger.info('Generating funding summaries');
    const summaryResult = await query<{ count: string }>(`
      INSERT INTO finance.member_funding_summary (
        member_id, cycle, total_raised, individual_total, pac_total,
        small_donor_total, large_donor_total, contribution_count, unique_donors,
        top_industry_code, top_industry_name
      )
      SELECT
        rc.member_id,
        $1 as cycle,
        SUM(rc.contribution_amount) as total_raised,
        SUM(CASE WHEN rc.is_individual THEN rc.contribution_amount ELSE 0 END) as individual_total,
        SUM(CASE WHEN NOT rc.is_individual THEN rc.contribution_amount ELSE 0 END) as pac_total,
        SUM(CASE WHEN rc.contribution_amount < 200 THEN rc.contribution_amount ELSE 0 END) as small_donor_total,
        SUM(CASE WHEN rc.contribution_amount >= 200 THEN rc.contribution_amount ELSE 0 END) as large_donor_total,
        COUNT(*) as contribution_count,
        COUNT(DISTINCT rc.contributor_name) as unique_donors,
        (
          SELECT mit.industry_code FROM finance.member_industry_totals mit
          WHERE mit.member_id = rc.member_id AND mit.cycle = $1
          ORDER BY mit.total_amount DESC LIMIT 1
        ) as top_industry_code,
        (
          SELECT mit.industry_name FROM finance.member_industry_totals mit
          WHERE mit.member_id = rc.member_id AND mit.cycle = $1
          ORDER BY mit.total_amount DESC LIMIT 1
        ) as top_industry_name
      FROM finance.raw_contributions rc
      WHERE EXTRACT(YEAR FROM rc.contribution_date) BETWEEN $1 - 1 AND $1
        ${memberFilter}
      GROUP BY rc.member_id
      ON CONFLICT (member_id, cycle)
      DO UPDATE SET
        total_raised = EXCLUDED.total_raised,
        individual_total = EXCLUDED.individual_total,
        pac_total = EXCLUDED.pac_total,
        small_donor_total = EXCLUDED.small_donor_total,
        large_donor_total = EXCLUDED.large_donor_total,
        contribution_count = EXCLUDED.contribution_count,
        unique_donors = EXCLUDED.unique_donors,
        top_industry_code = EXCLUDED.top_industry_code,
        top_industry_name = EXCLUDED.top_industry_name,
        updated_at = NOW()
      RETURNING id
    `, [cycle]);
    results.fundingSummaries = summaryResult.length;

    logger.info({ results }, 'Finance aggregation completed');

    return {
      statusCode: 200,
      body: JSON.stringify({ success: true, cycle, results }),
    };
  } catch (error) {
    logger.error({ error }, 'Finance aggregation failed');
    throw error;
  } finally {
    await closePool();
  }
};
