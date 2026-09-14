import { describe, it, expect } from 'vitest';
import { applyPreRules } from '../pre-rules';

describe('applyPreRules', () => {
  it('classifies retired contributors', () => {
    expect(applyPreRules('RETIRED', 'RETIRED')?.industryCode).toBe('Z9600');
    expect(applyPreRules('retired', null)?.industryCode).toBe('Z9600');
    expect(applyPreRules('N/A', 'RETIRED')?.industryCode).toBe('Z9600');
  });

  it('classifies homemakers and unemployed', () => {
    expect(applyPreRules('HOMEMAKER', null)?.industryCode).toBe('Z9500');
    expect(applyPreRules('NOT EMPLOYED', null)?.industryCode).toBe('Z9500');
    expect(applyPreRules('NONE', null)?.industryCode).toBe('Z9500');
  });

  it('classifies students', () => {
    expect(applyPreRules('STUDENT', 'STUDENT')?.industryCode).toBe('Z9700');
    expect(applyPreRules(null, 'STUDENT')?.industryCode).toBe('Z9700');
  });

  it('classifies self-employed attorneys', () => {
    const result = applyPreRules('SELF-EMPLOYED', 'ATTORNEY');
    expect(result?.industryCode).toBe('K1000');
    expect(result?.industryName).toBe('Lawyers/Law Firms');
  });

  it('classifies self-employed physicians', () => {
    const result = applyPreRules('SELF EMPLOYED', 'PHYSICIAN');
    expect(result?.industryCode).toBe('H0100');
  });

  it('classifies self-employed real estate', () => {
    const result = applyPreRules('SELF-EMPLOYED', 'REAL ESTATE AGENT');
    expect(result?.industryCode).toBe('F5100');
  });

  it('classifies self-employed software engineers', () => {
    const result = applyPreRules('SELF-EMPLOYED', 'SOFTWARE ENGINEER');
    expect(result?.industryCode).toBe('C5120');
  });

  it('returns unknown for information requested', () => {
    expect(applyPreRules('INFORMATION REQUESTED', null)?.industryCode).toBe('Z9999');
    expect(applyPreRules('', null)?.industryCode).toBe('Z9999');
    expect(applyPreRules(null, null)?.industryCode).toBe('Z9999');
  });

  it('returns null when no rule matches (needs AI)', () => {
    expect(applyPreRules('GOOGLE', 'SOFTWARE ENGINEER')).toBeNull();
    expect(applyPreRules('GOLDMAN SACHS', 'MANAGING DIRECTOR')).toBeNull();
  });

  it('sets method to rule', () => {
    const result = applyPreRules('RETIRED', null);
    expect(result?.method).toBe('rule');
  });

  it('sets appropriate confidence levels', () => {
    expect(applyPreRules('RETIRED', null)?.confidence).toBe(1.0);
    expect(applyPreRules('INFORMATION REQUESTED', null)?.confidence).toBe(0.5);
    expect(applyPreRules('SELF-EMPLOYED', 'CONSULTANT')?.confidence).toBe(0.7);
  });
});
