import { Handler } from 'aws-lambda';
import { createLogger, query, closePool } from '@democracy-watch/shared';

const logger = createLogger('bill-discovery');

export interface BillDiscoveryEvent {
  mode: 'backfill' | 'incremental';
  congress?: number;
  limit?: number;
}

export interface BillIdentifier {
  congress: number;
  type: string;
  number: number;
}

export interface BillDiscoveryResult {
  bills: BillIdentifier[];
  totalCount: number;
  mode: string;
}

export const handler: Handler<BillDiscoveryEvent, BillDiscoveryResult> = async (event) => {
  const { mode = 'incremental', congress, limit = 50000 } = event;

  logger.info({ mode, congress, limit }, 'Starting bill discovery');

  try {
    let bills: BillIdentifier[];

    if (mode === 'backfill') {
      // Find all bills that haven't been enriched yet
      const sql = `
        SELECT congress, bill_type as type, bill_number as number
        FROM voting.bills
        WHERE enriched_at IS NULL
          AND enrichment_status = 'pending'
          ${congress ? 'AND congress = $1' : ''}
        ORDER BY congress DESC, bill_number
        LIMIT ${limit}
      `;
      bills = await query<BillIdentifier>(sql, congress ? [congress] : []);
    } else {
      // Incremental: find recently updated bills that need enrichment
      const sql = `
        SELECT congress, bill_type as type, bill_number as number
        FROM voting.bills
        WHERE updated_at > (NOW() - INTERVAL '24 hours')
          AND (enriched_at IS NULL OR updated_at > enriched_at)
          ${congress ? 'AND congress = $1' : ''}
        ORDER BY updated_at DESC
        LIMIT ${limit}
      `;
      bills = await query<BillIdentifier>(sql, congress ? [congress] : []);
    }

    logger.info({ mode, congress, count: bills.length }, 'Bill discovery completed');

    return {
      bills,
      totalCount: bills.length,
      mode,
    };
  } catch (error) {
    logger.error({ error }, 'Bill discovery failed');
    throw error;
  } finally {
    await closePool();
  }
};
