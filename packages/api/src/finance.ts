import { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { FinanceService } from './services/finance-service';
import { createResponse, createErrorResponse } from './utils/response';
import { createLogger } from '@democracy-watch/shared';

const logger = createLogger('finance-handler');
const financeService = new FinanceService();

export async function handler(
  event: APIGatewayProxyEvent,
  context: Context
): Promise<APIGatewayProxyResult> {
  logger.info({ path: event.path, method: event.httpMethod }, 'Incoming request');

  try {
    const { resource, pathParameters, queryStringParameters } = event;
    const params = queryStringParameters || {};
    const memberId = pathParameters?.memberId;

    if (!memberId) {
      return createErrorResponse(400, 'BAD_REQUEST', 'Member ID is required');
    }

    // GET /members/{memberId}/finance
    if (resource === '/members/{memberId}/finance' && event.httpMethod === 'GET') {
      return await getFinanceSummary(memberId, params);
    }

    // GET /members/{memberId}/finance/industries
    if (resource === '/members/{memberId}/finance/industries' && event.httpMethod === 'GET') {
      return await getIndustryBreakdown(memberId, params);
    }

    // GET /members/{memberId}/finance/donors
    if (resource === '/members/{memberId}/finance/donors' && event.httpMethod === 'GET') {
      return await getTopDonors(memberId, params);
    }

    return createErrorResponse(404, 'NOT_FOUND', 'Route not found');
  } catch (error) {
    logger.error({ error }, 'Handler error');
    return createErrorResponse(500, 'INTERNAL_ERROR', 'Internal server error');
  }
}

async function getFinanceSummary(
  memberId: string,
  params: Record<string, string | undefined>
): Promise<APIGatewayProxyResult> {
  const cycle = params.cycle ? parseInt(params.cycle) : undefined;
  const summary = await financeService.getMemberFinanceSummary(memberId, cycle);

  if (!summary) {
    return createErrorResponse(404, 'NOT_FOUND', 'No finance data found for this member');
  }

  return createResponse(200, { data: summary });
}

async function getIndustryBreakdown(
  memberId: string,
  params: Record<string, string | undefined>
): Promise<APIGatewayProxyResult> {
  const cycle = params.cycle ? parseInt(params.cycle) : undefined;
  const limit = params.limit ? Math.min(parseInt(params.limit), 50) : undefined;

  const industries = await financeService.getMemberIndustryBreakdown(memberId, { cycle, limit });

  return createResponse(200, { data: industries });
}

async function getTopDonors(
  memberId: string,
  params: Record<string, string | undefined>
): Promise<APIGatewayProxyResult> {
  const cycle = params.cycle ? parseInt(params.cycle) : undefined;
  const limit = params.limit ? Math.min(parseInt(params.limit), 100) : undefined;

  const donors = await financeService.getMemberTopDonors(memberId, { cycle, limit });

  return createResponse(200, { data: donors });
}
