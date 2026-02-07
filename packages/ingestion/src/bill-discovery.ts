import { Handler } from 'aws-lambda';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { createLogger, query, closePool } from '@democracy-watch/shared';

const logger = createLogger('bill-discovery');
const s3Client = new S3Client({});
const BUCKET = process.env.RAW_DATA_BUCKET;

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
  s3Bucket: string;
  s3Key: string;
  totalCount: number;
  mode: string;
}

export const handler: Handler<BillDiscoveryEvent, BillDiscoveryResult> = async (event) => {
  const { mode = 'incremental', congress, limit = 50000 } = event;

  logger.info({ mode, congress, limit }, 'Starting bill discovery');

  if (!BUCKET) {
    throw new Error('RAW_DATA_BUCKET environment variable not set');
  }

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

    // Write bills to S3 as a JSON array
    // This is the format required by Step Functions Distributed Map S3JsonItemReader
    // Using a fixed key since CDK's S3JsonItemReader doesn't support dynamic keys
    const s3Key = 'bill-enrichment/pending-bills.json';
    const jsonArray = JSON.stringify(bills);

    await s3Client.send(new PutObjectCommand({
      Bucket: BUCKET,
      Key: s3Key,
      Body: jsonArray,
      ContentType: 'application/json',
    }));

    logger.info({ bucket: BUCKET, key: s3Key, count: bills.length }, 'Wrote bills to S3');

    return {
      s3Bucket: BUCKET,
      s3Key,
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
