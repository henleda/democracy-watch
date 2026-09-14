import { Handler } from 'aws-lambda';
import { query, createLogger, closePool } from '@democracy-watch/shared';
import { applyPreRules } from './classifier/pre-rules';
import { lookupCache, writeCache } from './classifier/cache';
import { BedrockClassifier } from './classifier/bedrock-client';

const logger = createLogger('classify-donors');

interface ClassifyEvent {
  batchSize?: number;
  dryRun?: boolean;
}

export const handler: Handler<ClassifyEvent> = async (event) => {
  const batchSize = event.batchSize || 500;
  const dryRun = event.dryRun || false;

  logger.info({ batchSize, dryRun }, 'Starting donor classification');

  try {
    const classifier = new BedrockClassifier();

    const results = {
      ruleMatches: 0,
      cacheHits: 0,
      aiClassified: 0,
      errors: 0,
      totalProcessed: 0,
    };

    // Get unclassified contributions
    const unclassified = await query<{
      id: string;
      contributor_employer: string | null;
      contributor_occupation: string | null;
    }>(
      `SELECT id, contributor_employer, contributor_occupation
       FROM finance.raw_contributions
       WHERE industry_code IS NULL
       ORDER BY contribution_date DESC
       LIMIT $1`,
      [batchSize]
    );

    logger.info({ count: unclassified.length }, 'Found unclassified contributions');

    // Batch for AI classification
    const needsAi: Array<{
      id: string;
      employer: string;
      occupation: string;
    }> = [];

    // Step 1: Apply rules and cache
    for (const contrib of unclassified) {
      results.totalProcessed++;

      // Try pre-rules first
      const ruleResult = applyPreRules(
        contrib.contributor_employer,
        contrib.contributor_occupation
      );

      if (ruleResult) {
        if (!dryRun) {
          await updateClassification(
            contrib.id,
            ruleResult.industryCode,
            ruleResult.industryName,
            ruleResult.confidence,
            ruleResult.method
          );
        }
        results.ruleMatches++;
        continue;
      }

      // Try cache
      const cacheResult = await lookupCache(
        contrib.contributor_employer,
        contrib.contributor_occupation
      );

      if (cacheResult) {
        if (!dryRun) {
          await updateClassification(
            contrib.id,
            cacheResult.industryCode,
            cacheResult.industryName,
            cacheResult.confidence,
            'cache'
          );
        }
        results.cacheHits++;
        continue;
      }

      // Need AI classification
      needsAi.push({
        id: contrib.id,
        employer: contrib.contributor_employer || '',
        occupation: contrib.contributor_occupation || '',
      });
    }

    // Step 2: AI classification for remaining
    if (needsAi.length > 0 && !dryRun) {
      logger.info({ count: needsAi.length }, 'Sending to AI for classification');

      const aiResults = await classifier.classifyBatch(
        needsAi.map((c) => ({ employer: c.employer, occupation: c.occupation }))
      );

      for (let i = 0; i < needsAi.length; i++) {
        const contrib = needsAi[i];
        const classification = aiResults[i];

        if (classification) {
          await updateClassification(
            contrib.id,
            classification.industryCode,
            classification.industryName,
            classification.confidence,
            'ai'
          );

          // Write to cache for future lookups
          await writeCache(
            contrib.employer,
            contrib.occupation,
            classification.industryCode,
            classification.industryName,
            classification.confidence
          );

          results.aiClassified++;
        } else {
          results.errors++;
        }
      }
    }

    logger.info({ results }, 'Donor classification completed');

    return {
      statusCode: 200,
      body: JSON.stringify({ success: true, results }),
    };
  } catch (error) {
    logger.error({ error }, 'Donor classification failed');
    throw error;
  } finally {
    await closePool();
  }
};

async function updateClassification(
  contributionId: string,
  industryCode: string,
  industryName: string,
  confidence: number,
  method: string
): Promise<void> {
  await query(
    `UPDATE finance.raw_contributions
     SET industry_code = $2,
         industry_name = $3,
         classification_confidence = $4,
         classification_method = $5,
         updated_at = NOW()
     WHERE id = $1`,
    [contributionId, industryCode, industryName, confidence, method]
  );
}
