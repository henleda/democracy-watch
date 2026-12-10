import { describe, expect, it } from 'vitest';
import { normalizeQuestion, validateVoteTypeMap, VOTE_TYPE_MAP, VOTE_TYPES } from '../src/vote-types';

describe('the vote-type map', () => {
  it('the shipped map is normalized and uses only known codes', () => {
    expect(() => validateVoteTypeMap(VOTE_TYPE_MAP)).not.toThrow();
    expect(Object.keys(VOTE_TYPE_MAP.house).length).toBeGreaterThan(0);
    expect(Object.keys(VOTE_TYPE_MAP.senate).length).toBeGreaterThan(0);
    expect(VOTE_TYPES.map((t) => t.code)).toEqual([
      'passage', 'amendment', 'veto_override', 'cloture', 'motion', 'procedural', 'quorum', 'nomination', 'conviction',
      'treaty', 'election', 'other',
    ]);
  });

  it('normalizes a question as the link statement does: whitespace runs collapsed, then trimmed', () => {
    expect(normalizeQuestion('On the Nomination\n         ')).toBe('On the Nomination');
    expect(normalizeQuestion('\n  On Motion to\tSuspend   the Rules ')).toBe('On Motion to Suspend the Rules');
  });

  it('refuses a key that is not normalized, and a code that is not a vote type', () => {
    expect(() => validateVoteTypeMap({ house: { 'On Passage ': 'passage' }, senate: {} })).toThrow(/not normalized/);
    expect(() => validateVoteTypeMap({ house: { 'On  Passage': 'passage' }, senate: {} })).toThrow(/not normalized/);
    expect(() => validateVoteTypeMap({ house: {}, senate: { 'On Passage': 'passed' } })).toThrow(/unknown code passed/);
  });
});
