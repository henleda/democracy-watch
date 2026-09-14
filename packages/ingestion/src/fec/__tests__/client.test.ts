import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@democracy-watch/shared', () => ({
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { FecApiClient } from '../client';

describe('FecApiClient', () => {
  let client: FecApiClient;

  beforeEach(() => {
    client = new FecApiClient('test-fec-key');
    vi.restoreAllMocks();
  });

  it('includes API key in requests', async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ results: [], pagination: { page: 1 } }),
    });
    vi.stubGlobal('fetch', mockFetch);

    await client.getCandidateByFecId('H0TX21001');

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain('api_key=test-fec-key');
  });

  it('throws on API errors', async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 429,
      text: () => Promise.resolve('Rate limited'),
    });
    vi.stubGlobal('fetch', mockFetch);

    await expect(client.getCandidateByFecId('invalid')).rejects.toThrow('429');
  });

  it('passes committee ID for Schedule A requests', async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ results: [], pagination: { page: 1, last_indexes: null } }),
    });
    vi.stubGlobal('fetch', mockFetch);

    await client.getScheduleA('C00123456');

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain('committee_id=C00123456');
  });
});
