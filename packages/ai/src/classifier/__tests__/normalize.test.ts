import { describe, it, expect } from 'vitest';
import { normalizeEmployer, normalizeOccupation, getCacheKey } from '../normalize';

describe('normalizeEmployer', () => {
  it('uppercases input', () => {
    expect(normalizeEmployer('Google')).toBe('GOOGLE');
  });

  it('strips corporate suffixes', () => {
    expect(normalizeEmployer('Acme Inc.')).toBe('ACME');
    expect(normalizeEmployer('BigCorp LLC')).toBe('BIGCORP');
    expect(normalizeEmployer('Legal LLP')).toBe('LEGAL');
  });

  it('normalizes whitespace', () => {
    expect(normalizeEmployer('  Multiple   Spaces  ')).toBe('MULTIPLE SPACES');
  });

  it('strips punctuation', () => {
    expect(normalizeEmployer('O\'Brien & Associates, Inc.')).toBe('OBRIEN & ASSOCIATES');
  });

  it('handles null/empty', () => {
    expect(normalizeEmployer(null)).toBe('');
    expect(normalizeEmployer('')).toBe('');
  });
});

describe('normalizeOccupation', () => {
  it('uppercases and trims', () => {
    expect(normalizeOccupation('  software engineer  ')).toBe('SOFTWARE ENGINEER');
  });

  it('handles null', () => {
    expect(normalizeOccupation(null)).toBe('');
  });
});

describe('getCacheKey', () => {
  it('combines employer and occupation', () => {
    const key = getCacheKey('Google Inc.', 'Software Engineer');
    expect(key).toBe('GOOGLE|SOFTWARE ENGINEER');
  });

  it('handles null values', () => {
    expect(getCacheKey(null, null)).toBe('|');
  });
});
