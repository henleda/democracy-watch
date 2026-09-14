import { describe, it, expect, vi, beforeEach } from 'vitest';
import { APIGatewayProxyEvent, Context } from 'aws-lambda';

const { mockList, mockGetById } = vi.hoisted(() => ({
  mockList: vi.fn(),
  mockGetById: vi.fn(),
}));

vi.mock('@democracy-watch/shared', () => ({
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('../services/bill-service', () => ({
  BillService: vi.fn(() => ({
    list: mockList,
    getById: mockGetById,
  })),
}));

import { handler } from '../bills';

function createEvent(overrides: Partial<APIGatewayProxyEvent> = {}): APIGatewayProxyEvent {
  return {
    httpMethod: 'GET',
    path: '/bills',
    resource: '/bills',
    pathParameters: null,
    queryStringParameters: null,
    headers: {},
    multiValueHeaders: {},
    multiValueQueryStringParameters: null,
    body: null,
    isBase64Encoded: false,
    stageVariables: null,
    requestContext: {} as any,
    ...overrides,
  };
}

const mockContext = {} as Context;

describe('bills handler', () => {
  beforeEach(() => {
    mockList.mockReset();
    mockGetById.mockReset();
  });

  it('GET /bills returns bill list', async () => {
    mockList.mockResolvedValueOnce({
      data: [{ id: '1', title: 'Test Bill' }],
      meta: { total: 1, limit: 20, offset: 0, hasMore: false },
    });

    const result = await handler(createEvent({ resource: '/bills' }), mockContext);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body);
    expect(body.data).toHaveLength(1);
  });

  it('GET /bills/{billId} returns bill', async () => {
    mockGetById.mockResolvedValueOnce({ id: '1', title: 'Test Bill' });

    const result = await handler(
      createEvent({
        resource: '/bills/{billId}',
        pathParameters: { billId: 'hr-118-1' },
      }),
      mockContext
    );

    expect(result.statusCode).toBe(200);
  });

  it('GET /bills/{billId} returns 404 when not found', async () => {
    mockGetById.mockResolvedValueOnce(null);

    const result = await handler(
      createEvent({
        resource: '/bills/{billId}',
        pathParameters: { billId: 'hr-118-99999' },
      }),
      mockContext
    );

    expect(result.statusCode).toBe(404);
  });

  it('returns 404 for unknown routes', async () => {
    const result = await handler(
      createEvent({ resource: '/unknown' }),
      mockContext
    );

    expect(result.statusCode).toBe(404);
  });
});
