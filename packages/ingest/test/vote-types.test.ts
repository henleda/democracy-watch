import { describe, expect, it } from 'vitest';
import { normalizeQuestion, validateVoteTypeMap, VOTE_TYPE_MAP, VOTE_TYPE_REFINEMENTS, VOTE_TYPES } from '../src/vote-types';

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

  it('the shipped refinements: a House special rule is procedural, under both resolution questions', () => {
    expect(() => validateVoteTypeMap(VOTE_TYPE_MAP, VOTE_TYPES, VOTE_TYPE_REFINEMENTS)).not.toThrow();
    expect(VOTE_TYPE_REFINEMENTS).toEqual(
      ['On Agreeing to the Resolution', 'On Agreeing to the Resolution, as Amended'].flatMap((question) =>
        ['Providing for consideration', 'Providing for further consideration'].map((descriptionPrefix) => ({
          chamber: 'house', question, documentType: 'hres', descriptionPrefix, code: 'procedural',
        }))
      )
    );
    // Without a refinement both questions are passage.
    expect(VOTE_TYPE_MAP.house['On Agreeing to the Resolution']).toBe('passage');
    expect(VOTE_TYPE_MAP.house['On Agreeing to the Resolution, as Amended']).toBe('passage');
  });

  it('refuses a refinement of a question the map lacks, with an empty or unnormalized prefix, or an unknown code', () => {
    const r = { chamber: 'house' as const, question: 'On Passage', documentType: 'hres', descriptionPrefix: 'Providing for', code: 'procedural' };
    const map = { house: { 'On Passage': 'passage' }, senate: {} };
    expect(() => validateVoteTypeMap(map, VOTE_TYPES, [r])).not.toThrow();
    expect(() => validateVoteTypeMap(map, VOTE_TYPES, [{ ...r, question: 'On Agreeing' }])).toThrow(/no such question/);
    expect(() => validateVoteTypeMap(map, VOTE_TYPES, [{ ...r, descriptionPrefix: '' }])).toThrow(/empty or not normalized/);
    expect(() => validateVoteTypeMap(map, VOTE_TYPES, [{ ...r, descriptionPrefix: 'Providing  for' }])).toThrow(/not normalized/);
    expect(() => validateVoteTypeMap(map, VOTE_TYPES, [{ ...r, documentType: 'H RES' }])).toThrow(/bad document type/);
    expect(() => validateVoteTypeMap(map, VOTE_TYPES, [{ ...r, code: 'rule' }])).toThrow(/unknown code rule/);
  });

  it('normalizes a question as the link statement does: whitespace runs collapsed, then trimmed', () => {
    expect(normalizeQuestion('On the Nomination\n         ')).toBe('On the Nomination');
    expect(normalizeQuestion('\n  On Motion to\tSuspend   the Rules ')).toBe('On Motion to Suspend the Rules');
    // ASCII whitespace only: Unicode spaces are part of the question (the link's class is the same).
    expect(normalizeQuestion('\u2003On\u00a0Passage\v\f')).toBe('\u2003On\u00a0Passage');
  });

  it('refuses a key that is not normalized, and a code that is not a vote type', () => {
    expect(() => validateVoteTypeMap({ house: { 'On Passage ': 'passage' }, senate: {} })).toThrow(/not normalized/);
    expect(() => validateVoteTypeMap({ house: { 'On  Passage': 'passage' }, senate: {} })).toThrow(/not normalized/);
    expect(() => validateVoteTypeMap({ house: {}, senate: { 'On Passage': 'passed' } })).toThrow(/unknown code passed/);
  });
});
