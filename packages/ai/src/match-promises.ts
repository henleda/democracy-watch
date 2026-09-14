import { Handler } from 'aws-lambda';
import { query, queryOne, createLogger, closePool } from '@democracy-watch/shared';
import { PromiseMatcher } from './matching/promise-matcher';

const logger = createLogger('match-promises');

interface MatchEvent {
  promiseId?: string;
  batchSize?: number;
}

export const handler: Handler<MatchEvent> = async (event) => {
  const batchSize = event.batchSize || 20;

  logger.info({ batchSize, promiseId: event.promiseId }, 'Starting promise matching');

  try {
    const matcher = new PromiseMatcher();

    let promises: Array<{ id: string; text: string; member_id: string }>;

    if (event.promiseId) {
      const p = await queryOne<{ id: string; text: string; member_id: string }>(
        `SELECT id, text, member_id FROM promises.promises WHERE id = $1 AND embedding IS NOT NULL`,
        [event.promiseId]
      );
      promises = p ? [p] : [];
    } else {
      promises = await query<{ id: string; text: string; member_id: string }>(
        `SELECT p.id, p.text, p.member_id
         FROM promises.promises p
         WHERE p.embedding IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM promises.promise_vote_alignments pva WHERE pva.promise_id = p.id
           )
         ORDER BY p.created_at DESC
         LIMIT $1`,
        [batchSize]
      );
    }

    logger.info({ count: promises.length }, 'Processing promises');

    let matched = 0;
    let errors = 0;

    for (const promise of promises) {
      try {
        const relatedBills = await matcher.findRelatedBills(promise.id);

        for (const bill of relatedBills) {
          // Get bill summary
          const billDetail = await queryOne<{ summary: string }>(
            `SELECT summary FROM voting.bills WHERE id = $1`,
            [bill.billId]
          );

          // Get member's vote on this bill
          const vote = await queryOne<{ position: string; roll_call_id: string }>(
            `SELECT v.position, v.roll_call_id
             FROM voting.votes v
             JOIN voting.roll_calls rc ON rc.id = v.roll_call_id
             WHERE v.member_id = $1 AND rc.bill_id = $2
             LIMIT 1`,
            [promise.member_id, bill.billId]
          );

          const alignment = await matcher.scoreAlignment(
            promise.text,
            bill.title,
            billDetail?.summary || null,
            vote?.position || null
          );

          // Store alignment
          await query(
            `INSERT INTO promises.promise_vote_alignments
             (promise_id, bill_id, roll_call_id, alignment_score, explanation, confidence)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (promise_id, roll_call_id) DO UPDATE SET
               alignment_score = EXCLUDED.alignment_score,
               explanation = EXCLUDED.explanation,
               confidence = EXCLUDED.confidence`,
            [promise.id, bill.billId, vote?.roll_call_id || null, alignment.score, alignment.explanation, alignment.confidence]
          );

          matched++;
        }
      } catch (error) {
        logger.error({ error, promiseId: promise.id }, 'Failed to match promise');
        errors++;
      }
    }

    logger.info({ matched, errors }, 'Promise matching completed');

    return {
      statusCode: 200,
      body: JSON.stringify({ success: true, matched, errors }),
    };
  } catch (error) {
    logger.error({ error }, 'Promise matching failed');
    throw error;
  } finally {
    await closePool();
  }
};
