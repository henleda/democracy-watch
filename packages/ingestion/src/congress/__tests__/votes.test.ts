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
  });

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
});
