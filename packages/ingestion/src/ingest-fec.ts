import { Handler } from 'aws-lambda';
import { FecApiClient } from './fec/client';
import { getMembersWithFecIds, getPrincipalCommitteeId } from './fec/crosswalk';
import { ingestContributions } from './fec/contributions';
import { createLogger, getApiKey, closePool } from '@democracy-watch/shared';

const logger = createLogger('ingest-fec');

interface IngestFecEvent {
  mode?: 'full' | 'incremental';
  cycle?: number;
  memberId?: string; // Optional: ingest for a specific member only
  maxMembersPerRun?: number;
}

export const handler: Handler<IngestFecEvent> = async (event) => {
  const mode = event.mode || 'incremental';
  const cycle = event.cycle || new Date().getFullYear();

  logger.info({ mode, cycle, event }, 'Starting FEC ingestion');

  try {
    const apiKeyArn = process.env.FEC_API_KEY_ARN;
    if (!apiKeyArn) {
      throw new Error('FEC_API_KEY_ARN environment variable not set');
    }

    const apiKey = await getApiKey(apiKeyArn);
    const fecClient = new FecApiClient(apiKey);

    const results = {
      membersProcessed: 0,
      totalContributions: 0,
      totalErrors: 0,
    };

    // Get members with FEC IDs
    let members = await getMembersWithFecIds();

    if (event.memberId) {
      members = members.filter(
        (m) => m.memberId === event.memberId || m.bioguideId === event.memberId
      );
    }

    const maxMembers = event.maxMembersPerRun || members.length;
    const membersToProcess = members.slice(0, maxMembers);

    logger.info(
      { totalMembers: members.length, processing: membersToProcess.length },
      'Found members with FEC IDs'
    );

    for (const member of membersToProcess) {
      try {
        // Get the principal committee for this candidate
        const committeeId = await getPrincipalCommitteeId(fecClient, member.fecId);

        if (!committeeId) {
          logger.warn(
            { fecId: member.fecId, name: member.fullName },
            'No committee found, skipping'
          );
          continue;
        }

        // Ingest contributions for this member
        const contribResult = await ingestContributions(
          fecClient,
          committeeId,
          member.fecId,
          {
            cycle,
            maxPages: mode === 'incremental' ? 5 : 50,
          }
        );

        results.membersProcessed++;
        results.totalContributions += contribResult.inserted;
        results.totalErrors += contribResult.errors;

        logger.info(
          { member: member.fullName, inserted: contribResult.inserted },
          'Member contributions ingested'
        );
      } catch (error) {
        logger.error({ error, member: member.fullName }, 'Failed to process member');
        results.totalErrors++;
      }
    }

    logger.info({ results }, 'FEC ingestion completed');

    return {
      statusCode: 200,
      body: JSON.stringify({
        success: true,
        mode,
        cycle,
        results,
      }),
    };
  } catch (error) {
    logger.error({ error }, 'FEC ingestion failed');
    throw error;
  } finally {
    await closePool();
  }
};
