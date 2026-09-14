import { Handler } from 'aws-lambda';
import { query, createLogger, closePool } from '@democracy-watch/shared';
import { BedrockEmbeddings } from './embeddings/bedrock-embeddings';

const logger = createLogger('embed-promises');

interface EmbedEvent {
  batchSize?: number;
}

export const handler: Handler<EmbedEvent> = async (event) => {
  const batchSize = event.batchSize || 50;

  logger.info({ batchSize }, 'Starting promise embedding generation');

  try {
    const embeddings = new BedrockEmbeddings();

    // Get promises without embeddings
    const promises = await query<{ id: string; text: string }>(
      `SELECT id, text FROM promises.promises
       WHERE embedding IS NULL
       ORDER BY created_at DESC
       LIMIT $1`,
      [batchSize]
    );

    logger.info({ count: promises.length }, 'Found promises needing embeddings');

    let embedded = 0;
    let errors = 0;

    for (const promise of promises) {
      try {
        const embedding = await embeddings.generateEmbedding(promise.text);

        await query(
          `UPDATE promises.promises
           SET embedding = $2::vector, updated_at = NOW()
           WHERE id = $1`,
          [promise.id, `[${embedding.join(',')}]`]
        );

        embedded++;
      } catch (error) {
        logger.error({ error, promiseId: promise.id }, 'Failed to embed promise');
        errors++;
      }
    }

    logger.info({ embedded, errors }, 'Promise embedding completed');

    return {
      statusCode: 200,
      body: JSON.stringify({ success: true, embedded, errors }),
    };
  } catch (error) {
    logger.error({ error }, 'Promise embedding failed');
    throw error;
  } finally {
    await closePool();
  }
};
