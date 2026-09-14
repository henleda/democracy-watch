import { describe, it, expect, vi, beforeEach } from 'vitest';
import { APIGatewayProxyEvent, Context } from 'aws-lambda';

const { mockList, mockGetById, mockGetByZipCode, mockGetVotes } = vi.hoisted(() => ({
  mockList: vi.fn(),
  mockGetById: vi.fn(),
  mockGetByZipCode: vi.fn(),
  mockGetVotes: vi.fn(),
}));

vi.mock('@democracy-watch/shared', () => ({
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('../services/member-service', () => ({
  MemberService: vi.fn(() => ({
    list: mockList,
    getById: mockGetById,
    getByZipCode: mockGetByZipCode,
    getVotes: mockGetVotes,
    confirmByAddress: vi.fn(),
  })),
}));

import { handler } from '../members';

function createEvent(overrides: Partial<APIGatewayProxyEvent> = {}): APIGatewayProxyEvent {
  return {
    httpMethod: 'GET',
    path: '/members',
    resource: '/members',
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

describe('members handler', () => {
  beforeEach(() => {
    mockList.mockReset();
    mockGetById.mockReset();
    mockGetByZipCode.mockReset();
    mockGetVotes.mockReset();
  });

  it('GET /members returns member list', async () => {
    mockList.mockResolvedValueOnce({
      data: [{ id: '1', fullName: 'Test' }],
      meta: { total: 1, limit: 20, offset: 0, hasMore: false },
    });

    const result = await handler(createEvent({ resource: '/members' }), mockContext);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body);
    expect(body.data).toHaveLength(1);
  });

  it('GET /members/{memberId} returns member', async () => {
    mockGetById.mockResolvedValueOnce({ id: '1', fullName: 'Test' });

    const result = await handler(
      createEvent({
        resource: '/members/{memberId}',
        pathParameters: { memberId: 'A001' },
      }),
      mockContext
    );

    expect(result.statusCode).toBe(200);
  });

  it('GET /members/{memberId} returns 404 when not found', async () => {
    mockGetById.mockResolvedValueOnce(null);

    const result = await handler(
      createEvent({
        resource: '/members/{memberId}',
        pathParameters: { memberId: 'INVALID' },
      }),
      mockContext
    );

    expect(result.statusCode).toBe(404);
  });

  it('GET /members/by-zip/{zipCode} validates format', async () => {
    const result = await handler(
      createEvent({
        resource: '/members/by-zip/{zipCode}',
        pathParameters: { zipCode: 'abc' },
      }),
      mockContext
    );

    expect(result.statusCode).toBe(400);
  });

  it('returns 404 for unknown routes', async () => {
    const result = await handler(
      createEvent({ resource: '/unknown', path: '/unknown' }),
      mockContext
    );

    expect(result.statusCode).toBe(404);
  });
});
