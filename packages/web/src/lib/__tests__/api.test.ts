import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// Set env for server-side behavior
process.env.API_URL = 'https://api.democracy.watch/v1';

describe('API client', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    vi.resetModules();
  });

  it('getMembers fetches from correct endpoint', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: [], meta: { total: 0 } }),
    });

    const { getMembers } = await import('../api');
    await getMembers();

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/v1/members'),
      expect.any(Object)
    );
  });

  it('getMembers passes filter parameters', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: [], meta: { total: 0 } }),
    });

    const { getMembers } = await import('../api');
    await getMembers({ state: 'TX', party: 'Republican', limit: 10 });

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain('state=TX');
    expect(calledUrl).toContain('party=Republican');
    expect(calledUrl).toContain('limit=10');
  });

  it('getMembers omits empty parameters', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: [], meta: { total: 0 } }),
    });

    const { getMembers } = await import('../api');
    await getMembers({});

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toMatch(/\/v1\/members$/);
  });

  it('getMember fetches member by ID', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { id: '1', fullName: 'Test' } }),
    });

    const { getMember } = await import('../api');
    const result = await getMember('A001');

    expect(result.data.fullName).toBe('Test');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/v1/members/A001'),
      expect.any(Object)
    );
  });

  it('getMemberVotes passes pagination params', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: [], meta: { total: 0 } }),
    });

    const { getMemberVotes } = await import('../api');
    await getMemberVotes('A001', { limit: 5, offset: 10 });

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain('/v1/members/A001/votes');
    expect(calledUrl).toContain('limit=5');
    expect(calledUrl).toContain('offset=10');
  });

  it('getMemberVotes works without pagination params', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: [], meta: { total: 0 } }),
    });

    const { getMemberVotes } = await import('../api');
    await getMemberVotes('A001');

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toMatch(/\/v1\/members\/A001\/votes$/);
  });

  it('getBills passes search and filter params', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: [], meta: { total: 0 } }),
    });

    const { getBills } = await import('../api');
    await getBills({ q: 'healthcare', congress: 118 });

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain('q=healthcare');
    expect(calledUrl).toContain('congress=118');
  });

  it('getBills passes sort and order params', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: [], meta: { total: 0 } }),
    });

    const { getBills } = await import('../api');
    await getBills({ sort: 'date', order: 'desc' });

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain('sort=date');
    expect(calledUrl).toContain('order=desc');
  });

  it('getBill fetches single bill by ID', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { id: 'b1', title: 'Test Bill' } }),
    });

    const { getBill } = await import('../api');
    const result = await getBill('hr-118-1234');

    expect(result.data.title).toBe('Test Bill');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/v1/bills/hr-118-1234'),
      expect.any(Object)
    );
  });

  it('throws on non-ok response', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
    });

    const { getMember } = await import('../api');
    await expect(getMember('invalid')).rejects.toThrow('API error: 500');
  });

  it('throws on 404 response', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
    });

    const { getBill } = await import('../api');
    await expect(getBill('nonexistent')).rejects.toThrow('API error: 404');
  });

  it('getStats uses longer cache duration', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { memberCount: 535 } }),
    });

    const { getStats } = await import('../api');
    await getStats();

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/v1/stats'),
      expect.objectContaining({
        next: { revalidate: 3600 },
      })
    );
  });

  it('getMembersByZip fetches from correct endpoint', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          data: { zipCode: '78209', senators: [], representatives: { count: 0, districts: [] } },
        }),
    });

    const { getMembersByZip } = await import('../api');
    await getMembersByZip('78209');

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/v1/members/by-zip/78209'),
      expect.any(Object)
    );
  });

  it('confirmRepresentative passes address params', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { confirmed: true } }),
    });

    const { confirmRepresentative } = await import('../api');
    await confirmRepresentative('78209', '123 Main St', 'San Antonio', 'TX');

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain('/v1/members/by-zip/78209/confirm');
    expect(calledUrl).toContain('address=123+Main+St');
    expect(calledUrl).toContain('city=San+Antonio');
    expect(calledUrl).toContain('state=TX');
  });

  it('confirmRepresentative throws on non-ok response', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 502,
    });

    const { confirmRepresentative } = await import('../api');
    await expect(
      confirmRepresentative('78209', '123 Main St', 'San Antonio', 'TX')
    ).rejects.toThrow('API error: 502');
  });

  it('getPartyAlignmentRanking passes filter params', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { rankings: [], total: 0, category: 'party-alignment' } }),
    });

    const { getPartyAlignmentRanking } = await import('../api');
    await getPartyAlignmentRanking({ chamber: 'senate', party: 'Democrat', limit: 10 });

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain('/v1/rankings/party-alignment');
    expect(calledUrl).toContain('chamber=senate');
    expect(calledUrl).toContain('party=Democrat');
    expect(calledUrl).toContain('limit=10');
  });

  it('getAttendanceRanking passes filter params', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { rankings: [], total: 0, category: 'attendance' } }),
    });

    const { getAttendanceRanking } = await import('../api');
    await getAttendanceRanking({ order: 'asc' });

    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain('/v1/rankings/attendance');
    expect(calledUrl).toContain('order=asc');
  });

  it('getRankingCategories fetches from correct endpoint', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { categories: [] } }),
    });

    const { getRankingCategories } = await import('../api');
    await getRankingCategories();

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/v1/rankings'),
      expect.any(Object)
    );
  });
});
