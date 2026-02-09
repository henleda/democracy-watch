import { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { MemberService } from './services/member-service';
import { createResponse, createErrorResponse } from './utils/response';
import { createLogger } from '@democracy-watch/shared';

const logger = createLogger('members-handler');
const memberService = new MemberService();

export async function handler(
  event: APIGatewayProxyEvent,
  context: Context
): Promise<APIGatewayProxyResult> {
  logger.info({ path: event.path, method: event.httpMethod }, 'Incoming request');

  try {
    const { resource, pathParameters, queryStringParameters } = event;

    // GET /health - health check endpoint
    if (resource === '/health' && event.httpMethod === 'GET') {
      return createResponse(200, {
        status: 'healthy',
        timestamp: new Date().toISOString(),
        version: process.env.npm_package_version || '1.0.0',
      });
    }

    // GET /members
    if (resource === '/members' && event.httpMethod === 'GET') {
      return await listMembers(queryStringParameters || {});
    }

    // GET /members/by-zip/{zipCode}
    if (resource === '/members/by-zip/{zipCode}' && event.httpMethod === 'GET') {
      const zipCode = pathParameters?.zipCode;
      if (!zipCode) {
        return createErrorResponse(400, 'BAD_REQUEST', 'Zip code is required');
      }
      return await getMembersByZip(zipCode);
    }

    // GET /members/by-zip/{zipCode}/confirm?address=...&city=...&state=...
    if (resource === '/members/by-zip/{zipCode}/confirm' && event.httpMethod === 'GET') {
      const zipCode = pathParameters?.zipCode;
      if (!zipCode) {
        return createErrorResponse(400, 'BAD_REQUEST', 'Zip code is required');
      }
      return await confirmRepresentative(zipCode, queryStringParameters || {});
    }

    // GET /members/{memberId}
    if (resource === '/members/{memberId}' && event.httpMethod === 'GET') {
      const memberId = pathParameters?.memberId;
      if (!memberId) {
        return createErrorResponse(400, 'BAD_REQUEST', 'Member ID is required');
      }
      return await getMember(memberId);
    }

    // GET /members/{memberId}/votes
    if (resource === '/members/{memberId}/votes' && event.httpMethod === 'GET') {
      const memberId = pathParameters?.memberId;
      if (!memberId) {
        return createErrorResponse(400, 'BAD_REQUEST', 'Member ID is required');
      }
      return await getMemberVotes(memberId, queryStringParameters || {});
    }

    return createErrorResponse(404, 'NOT_FOUND', 'Route not found');
  } catch (error) {
    logger.error({ error }, 'Handler error');
    return createErrorResponse(500, 'INTERNAL_ERROR', 'Internal server error');
  }
}

async function listMembers(
  params: Record<string, string | undefined>
): Promise<APIGatewayProxyResult> {
  const options = {
    state: params.state,
    party: params.party,
    chamber: params.chamber as 'house' | 'senate' | undefined,
    active: params.active === 'false' ? false : true,
    limit: Math.min(parseInt(params.limit || '20'), 100),
    offset: parseInt(params.offset || '0'),
    sort: params.sort || 'fullName',
    order: (params.order || 'asc') as 'asc' | 'desc',
  };

  const result = await memberService.list(options);
  return createResponse(200, result);
}

async function getMember(memberId: string): Promise<APIGatewayProxyResult> {
  const member = await memberService.getById(memberId);
  if (!member) {
    return createErrorResponse(404, 'NOT_FOUND', 'Member not found');
  }
  return createResponse(200, { data: member });
}

async function getMembersByZip(zipCode: string): Promise<APIGatewayProxyResult> {
  if (!/^\d{5}$/.test(zipCode)) {
    return createErrorResponse(400, 'BAD_REQUEST', 'ZIP code must be exactly 5 digits');
  }

  const result = await memberService.getByZipCode(zipCode);
  if (!result) {
    return createErrorResponse(
      404,
      'NOT_FOUND',
      `No representatives found for ZIP code ${zipCode}. This may be an invalid or non-residential ZIP code.`
    );
  }
  return createResponse(200, { data: result });
}

async function confirmRepresentative(
  zipCode: string,
  params: Record<string, string | undefined>
): Promise<APIGatewayProxyResult> {
  const { address, city, state } = params;

  if (!address || !city || !state) {
    return createErrorResponse(
      400,
      'BAD_REQUEST',
      'Missing required parameters: address, city, state'
    );
  }

  const result = await memberService.confirmByAddress(address, city, state, zipCode);
  if (!result) {
    return createErrorResponse(
      502,
      'GEOCODING_FAILED',
      'Unable to confirm district for this address. Please check the address and try again.'
    );
  }

  return createResponse(200, { data: result });
}

async function getMemberVotes(
  memberId: string,
  params: Record<string, string | undefined>
): Promise<APIGatewayProxyResult> {
  const options = {
    limit: Math.min(parseInt(params.limit || '20'), 100),
    offset: parseInt(params.offset || '0'),
  };

  const result = await memberService.getVotes(memberId, options);
  return createResponse(200, result);
}
