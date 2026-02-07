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
      if (congress) {
        const sql = `
          SELECT congress, bill_type as type, bill_number as number
          FROM voting.bills
          WHERE enriched_at IS NULL
            AND enrichment_status = 'pending'
            AND congress = $1
          ORDER BY congress DESC, bill_number
          LIMIT $2
        `;
        bills = await query<BillIdentifier>(sql, [congress, limit]);
      } else {
        const sql = `
          SELECT congress, bill_type as type, bill_number as number
          FROM voting.bills
          WHERE enriched_at IS NULL
            AND enrichment_status = 'pending'
          ORDER BY congress DESC, bill_number
          LIMIT $1
        `;
        bills = await query<BillIdentifier>(sql, [limit]);
      }
    } else {
      // Incremental: find recently updated bills that need enrichment
      if (congress) {
        const sql = `
          SELECT congress, bill_type as type, bill_number as number
          FROM voting.bills
          WHERE updated_at > (NOW() - INTERVAL '24 hours')
            AND (enriched_at IS NULL OR updated_at > enriched_at)
            AND congress = $1
          ORDER BY updated_at DESC
          LIMIT $2
        `;
        bills = await query<BillIdentifier>(sql, [congress, limit]);
      } else {
        const sql = `
          SELECT congress, bill_type as type, bill_number as number
          FROM voting.bills
          WHERE updated_at > (NOW() - INTERVAL '24 hours')
            AND (enriched_at IS NULL OR updated_at > enriched_at)
          ORDER BY updated_at DESC
          LIMIT $1
        `;
        bills = await query<BillIdentifier>(sql, [limit]);
      }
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
