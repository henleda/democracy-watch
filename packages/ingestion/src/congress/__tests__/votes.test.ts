import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.fn();
const mockQueryOne = vi.fn();

vi.mock('@democracy-watch/shared', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  queryOne: (...args: unknown[]) => mockQueryOne(...args),
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('../house-clerk', () => ({
  fetchHouseRollCall: vi.fn().mockResolvedValue(null),
}));

vi.mock('../senate-clerk', () => ({
  fetchSenateRollCall: vi.fn().mockResolvedValue(null),
}));

import { fetchHouseRollCall } from '../house-clerk';
import { ingestVotes } from '../votes';

describe('ingestVotes', () => {
  const mockClient = {
    getHouseVotes: vi.fn(),
    getSenateVotes: vi.fn(),
    getVoteDetails: vi.fn(),
  } as any;

  beforeEach(() => {
    mockQuery.mockReset();
    mockQueryOne.mockReset();
    mockClient.getHouseVotes.mockReset();
    mockClient.getSenateVotes.mockReset();
    vi.mocked(fetchHouseRollCall).mockReset().mockResolvedValue(null);
  });

  /** Minimal House Clerk XML vote, enough to drive the full upsert path. */
  const clerkVote = (rollCallNumber: number, session = 1) => ({
    congress: 118,
    chamber: 'house',
    session,
    rollCallNumber,
    voteDate: '2024-01-15',
    voteQuestion: 'On Passage',
    voteResult: 'Passed',
    yeaTotal: 220,
    nayTotal: 210,
    presentTotal: 0,
    notVotingTotal: 5,
    billType: null,
    billNumber: null,
    memberVotes: [],
  });

  /** Routes queryOne/query by SQL so the existence check and the upsert can differ. */
  const wireDb = (rollCallAlreadyExists = false) => {
    mockQueryOne.mockImplementation(async (sql: string) => {
      if (/SELECT 1 FROM voting\.roll_calls/.test(sql)) {
        return rollCallAlreadyExists ? { '?column?': 1 } : null;
      }
      return null; // bill / member lookups
    });
    mockQuery.mockImplementation(async (sql: string) => {
      if (/INSERT INTO voting\.roll_calls/.test(sql)) return [{ id: 'rc-id' }];
      return [];
    });
  };

  it('returns empty result when no votes from API', async () => {
    mockClient.getHouseVotes.mockResolvedValueOnce({
      houseRollCallVotes: [],
      votes: [],
    });

    const result = await ingestVotes(mockClient, 118, 'full', { chamber: 'house' });

    expect(result.inserted).toBe(0);
    expect(result.rollCallsProcessed).toBe(0);
  });

  it('respects maxRollCalls chunking limit across batches', async () => {
    // First batch: 3 votes
    const votes = Array(3).fill(null).map((_, i) => ({
      congress: 118,
      rollCallNumber: i + 1,
      sessionNumber: 1,
      result: 'Passed',
      startDate: '2024-01-15T12:00:00Z',
      voteQuestion: 'On Passage',
    }));

    mockClient.getHouseVotes.mockResolvedValueOnce({
      houseRollCallVotes: votes,
    });

    // Roll call doesn't exist yet
    mockQueryOne.mockResolvedValue(null);
    // Insert roll call and votes
    mockQuery.mockResolvedValue([{ inserted: true }]);

    const result = await ingestVotes(mockClient, 118, 'full', {
      chamber: 'house',
      maxRollCalls: 3,
    });

    // Should process the batch and not request another
    expect(result.rollCallsProcessed).toBe(3);
    // Only one API call made (no second batch)
    expect(mockClient.getHouseVotes).toHaveBeenCalledTimes(1);
  });

  it('skips existing roll calls in incremental mode', async () => {
    mockClient.getHouseVotes.mockResolvedValueOnce({
      houseRollCallVotes: [
        {
          congress: 118,
          rollCallNumber: 1,
          sessionNumber: 1,
          result: 'Passed',
          startDate: '2024-01-15T12:00:00Z',
        },
      ],
    });

    // Roll call already exists
    mockQueryOne.mockResolvedValue({ id: 'existing' });

    const result = await ingestVotes(mockClient, 118, 'incremental', { chamber: 'house' });

    expect(result.inserted).toBe(0);
  });

  // --- Regression: silent vote data loss (fixed 2026-09-14) ---

  it('advances nextOffset by items consumed, not by the full page size', async () => {
    // A FULL page (250) with a chunk limit of 100. The old code set
    // nextOffset = offset + votes.length, so the next chunk resumed at 250 and
    // roll calls 101-250 were never ingested -- silently, with no error raised.
    const votes = Array(250)
      .fill(null)
      .map((_, i) => ({
        congress: 118,
        rollCallNumber: i + 1,
        sessionNumber: 1,
        result: 'Passed',
        startDate: '2024-01-15T12:00:00Z',
        voteQuestion: 'On Passage',
      }));

    mockClient.getHouseVotes.mockResolvedValue({ houseRollCallVotes: votes });
    vi.mocked(fetchHouseRollCall).mockImplementation(
      async (_year: number, n: number) => clerkVote(n) as any
    );
    wireDb(false);

    const result = await ingestVotes(mockClient, 118, 'full', {
      chamber: 'house',
      maxRollCalls: 100,
    });

    expect(result.rollCallsProcessed).toBe(100);
    expect(result.hasMore).toBe(true);
    expect(result.nextOffset).toBe(100); // was 250 -- skipped 150 roll calls per chunk
  });

  it('includes session in the roll-call existence check', async () => {
    // roll_calls is UNIQUE(congress, chamber, session, roll_call_number). Omitting
    // session made session 2's roll call N collide with session 1's, so incremental
    // mode skipped an entire session of votes.
    mockClient.getHouseVotes.mockResolvedValue({
      houseRollCallVotes: [
        {
          congress: 118,
          rollCallNumber: 1,
          sessionNumber: 2,
          result: 'Passed',
          startDate: '2024-01-15T12:00:00Z',
        },
      ],
    });
    wireDb(false);

    await ingestVotes(mockClient, 118, 'incremental', { chamber: 'house' });

    const existenceCall = mockQueryOne.mock.calls.find(
      (call) =>
        typeof call[0] === 'string' && /SELECT 1 FROM voting\.roll_calls/.test(call[0])
    );
    expect(existenceCall).toBeDefined();
    expect(existenceCall![0]).toMatch(/session = \$3/);
    expect(existenceCall![1]).toEqual([118, 'house', 2, 1]);
  });
});
