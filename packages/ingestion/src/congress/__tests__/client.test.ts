import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@democracy-watch/shared', () => ({
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { CongressApiClient } from '../client';

describe('CongressApiClient', () => {
  let client: CongressApiClient;

  beforeEach(() => {
    client = new CongressApiClient('test-api-key');
    vi.restoreAllMocks();
  });

  it('includes API key in requests', async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ members: [] }),
    });
    vi.stubGlobal('fetch', mockFetch);

    await client.getMembers(118);

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain('api_key=test-api-key');
    expect(calledUrl).toContain('format=json');
  });

  it('throws on HTTP errors', async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 429,
      text: () => Promise.resolve('Rate limited'),
    });
    vi.stubGlobal('fetch', mockFetch);

    await expect(client.getMembers(118)).rejects.toThrow('429');
  });

  it('passes pagination parameters', async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ members: [] }),
    });
    vi.stubGlobal('fetch', mockFetch);

    await client.getMembers(118, { limit: 50, offset: 100 });

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain('limit=50');
    expect(calledUrl).toContain('offset=100');
  });

  it('fetches member detail by bioguide ID', async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ member: { bioguideId: 'A001', name: 'Test' } }),
    });
    vi.stubGlobal('fetch', mockFetch);

    const result = await client.getMember('A001');

    expect(result.member.bioguideId).toBe('A001');
    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain('/member/A001');
  });

  it('constructs correct bill detail URL', async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ bill: { title: 'Test Bill' } }),
    });
    vi.stubGlobal('fetch', mockFetch);

    await client.getBill(118, 'hr', 1);

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain('/bill/118/hr/1');
  });
});
