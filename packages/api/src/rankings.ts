import { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { RankingsService } from './services/rankings-service';
import { createResponse, createErrorResponse } from './utils/response';
import { createLogger } from '@democracy-watch/shared';

const logger = createLogger('rankings-handler');
const rankingsService = new RankingsService();

export async function handler(
  event: APIGatewayProxyEvent,
  context: Context
): Promise<APIGatewayProxyResult> {
  logger.info({ path: event.path, method: event.httpMethod }, 'Incoming request');

  try {
    const { resource, queryStringParameters } = event;
    const params = queryStringParameters || {};

    if (resource === '/rankings' && event.httpMethod === 'GET') {
      return await getAvailableRankings();
    }

    if (resource === '/rankings/party-alignment' && event.httpMethod === 'GET') {
      return await getPartyAlignmentRanking(params);
    }

    if (resource === '/rankings/attendance' && event.httpMethod === 'GET') {
      return await getAttendanceRanking(params);
    }

    return createErrorResponse(404, 'NOT_FOUND', 'Route not found');
  } catch (error) {
    logger.error({ error }, 'Handler error');
    return createErrorResponse(500, 'INTERNAL_ERROR', 'Internal server error');
  }
}

async function getAvailableRankings(): Promise<APIGatewayProxyResult> {
  return createResponse(200, {
    data: {
      categories: [
        { id: 'party-alignment', name: 'Party Alignment', description: 'How often members vote with their party majority' },
        { id: 'attendance', name: 'Attendance', description: 'Voting participation rate' },
      ],
    },
  });
}

async function getPartyAlignmentRanking(
  params: Record<string, string | undefined>
): Promise<APIGatewayProxyResult> {
  const options = {
    chamber: params.chamber as 'house' | 'senate' | undefined,
    party: params.party,
    limit: Math.min(parseInt(params.limit || '25'), 100),
    offset: parseInt(params.offset || '0'),
    order: (params.order || 'desc') as 'asc' | 'desc',
  };

  const result = await rankingsService.getPartyAlignmentRanking(options);
  return createResponse(200, { data: result });
}

async function getAttendanceRanking(
  params: Record<string, string | undefined>
): Promise<APIGatewayProxyResult> {
  const options = {
    chamber: params.chamber as 'house' | 'senate' | undefined,
    party: params.party,
    limit: Math.min(parseInt(params.limit || '25'), 100),
    offset: parseInt(params.offset || '0'),
    order: (params.order || 'desc') as 'asc' | 'desc',
  };

  const result = await rankingsService.getAttendanceRanking(options);
  return createResponse(200, { data: result });
}
