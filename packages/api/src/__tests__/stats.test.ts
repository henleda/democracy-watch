import { describe, it, expect, vi, beforeEach } from 'vitest';
import { APIGatewayProxyEvent, Context } from 'aws-lambda';

const { mockGetStats } = vi.hoisted(() => ({
  mockGetStats: vi.fn(),
}));

vi.mock('@democracy-watch/shared', () => ({
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('../services/stats-service', () => ({
  StatsService: vi.fn(() => ({
    getStats: mockGetStats,
  })),
}));

import { handler } from '../stats';

function createEvent(overrides: Partial<APIGatewayProxyEvent> = {}): APIGatewayProxyEvent {
  return {
    httpMethod: 'GET',
    path: '/stats',
    resource: '/stats',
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

describe('stats handler', () => {
  beforeEach(() => {
    mockGetStats.mockReset();
  });

  it('GET /stats returns statistics', async () => {
    mockGetStats.mockResolvedValueOnce({
      memberCount: 535,
      billCount: 1000,
      voteCount: 500000,
      rollCallCount: 2000,
    });

    const result = await handler(createEvent({ resource: '/stats' }), mockContext);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body);
    expect(body.data.memberCount).toBe(535);
  });

  it('returns 404 for unknown routes', async () => {
    const result = await handler(
      createEvent({ resource: '/unknown' }),
      mockContext
    );

    expect(result.statusCode).toBe(404);
  });
});
