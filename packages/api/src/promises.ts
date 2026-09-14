import { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { PromiseService } from './services/promise-service';
import { createResponse, createErrorResponse } from './utils/response';
import { createLogger } from '@democracy-watch/shared';

const logger = createLogger('promises-handler');
const promiseService = new PromiseService();

export async function handler(
  event: APIGatewayProxyEvent,
  context: Context
): Promise<APIGatewayProxyResult> {
  logger.info({ path: event.path, method: event.httpMethod }, 'Incoming request');

  try {
    const { resource, pathParameters, queryStringParameters, body } = event;
    const params = queryStringParameters || {};

    // POST /promises - create a new promise
    if (resource === '/promises' && event.httpMethod === 'POST') {
      if (!body) {
        return createErrorResponse(400, 'BAD_REQUEST', 'Request body is required');
      }
      return await createPromise(JSON.parse(body));
    }

    // GET /promises/{promiseId}
    if (resource === '/promises/{promiseId}' && event.httpMethod === 'GET') {
      const promiseId = pathParameters?.promiseId;
      if (!promiseId) {
        return createErrorResponse(400, 'BAD_REQUEST', 'Promise ID is required');
      }
      return await getPromise(promiseId);
    }

    // GET /members/{memberId}/promises
    if (resource === '/members/{memberId}/promises' && event.httpMethod === 'GET') {
      const memberId = pathParameters?.memberId;
      if (!memberId) {
        return createErrorResponse(400, 'BAD_REQUEST', 'Member ID is required');
      }
      return await listMemberPromises(memberId, params);
    }

    return createErrorResponse(404, 'NOT_FOUND', 'Route not found');
  } catch (error) {
    logger.error({ error }, 'Handler error');
    return createErrorResponse(500, 'INTERNAL_ERROR', 'Internal server error');
  }
}

async function createPromise(data: {
  memberId?: string;
  text?: string;
  sourceUrl?: string;
  sourceType?: string;
  sourceDate?: string;
  policyArea?: string;
}): Promise<APIGatewayProxyResult> {
  if (!data.memberId || !data.text) {
    return createErrorResponse(400, 'BAD_REQUEST', 'memberId and text are required');
  }

  const promise = await promiseService.create({
    memberId: data.memberId,
    text: data.text,
    sourceUrl: data.sourceUrl,
    sourceType: data.sourceType,
    sourceDate: data.sourceDate,
    policyArea: data.policyArea,
  });

  return createResponse(201, { data: promise });
}

async function getPromise(promiseId: string): Promise<APIGatewayProxyResult> {
  const promise = await promiseService.getById(promiseId);
  if (!promise) {
    return createErrorResponse(404, 'NOT_FOUND', 'Promise not found');
  }
  return createResponse(200, { data: promise });
}

async function listMemberPromises(
  memberId: string,
  params: Record<string, string | undefined>
): Promise<APIGatewayProxyResult> {
  const options = {
    limit: Math.min(parseInt(params.limit || '20'), 100),
    offset: parseInt(params.offset || '0'),
    status: params.status,
  };

  const result = await promiseService.listByMember(memberId, options);
  return createResponse(200, {
    data: result.data,
    meta: {
      total: result.total,
      limit: options.limit,
      offset: options.offset,
      hasMore: options.offset + result.data.length < result.total,
    },
  });
}
