import { describe, expect, it } from 'vitest';
import { configuredCongresses, congressOn, congressStart, emptyIsOk, houseYear, sessionsToPlan } from '../src/calendar';

const at = (iso: string) => new Date(iso);

describe('the congress calendar', () => {
  it('congressStart is January 3 of the first session year, the day congressOn turns over', () => {
    expect(congressStart(118)).toBe('2023-01-03');
    expect(congressStart(119)).toBe('2025-01-03');
    expect(congressStart(120)).toBe('2027-01-03');
    for (const c of [118, 119, 120, 901]) {
      expect(congressOn(new Date(`${congressStart(c)}T00:00:00Z`))).toBe(c);
      expect(congressOn(new Date(Date.parse(`${congressStart(c)}T00:00:00Z`) - 1))).toBe(c - 1);
    }
  });

  it('a congress starts on January 3 of the odd year (UTC)', () => {
    expect(congressOn(at('2027-01-02T23:59:59.999Z'))).toBe(119);
    expect(congressOn(at('2027-01-02T12:00:00Z'))).toBe(119);
    expect(congressOn(at('2027-01-03T00:00:00Z'))).toBe(120);
    expect(congressOn(at('2027-01-03T12:00:00Z'))).toBe(120); // the noon swearing-in is still the 3rd
    expect(congressOn(at('2027-01-04T12:00:00Z'))).toBe(120);
    expect(congressOn(at('2027-02-16T12:00:00Z'))).toBe(120);
  });

  it('the even year belongs to the congress that began the year before, January 1-2 included', () => {
    expect(congressOn(at('2026-01-01T00:00:00Z'))).toBe(119);
    expect(congressOn(at('2026-01-02T12:00:00Z'))).toBe(119);
    expect(congressOn(at('2026-01-03T12:00:00Z'))).toBe(119);
    expect(congressOn(at('2026-12-31T23:59:59Z'))).toBe(119);
    expect(congressOn(at('2025-01-02T12:00:00Z'))).toBe(118);
    expect(congressOn(at('2025-01-03T12:00:00Z'))).toBe(119);
    expect(congressOn(at('2023-01-03T00:00:00Z'))).toBe(118);
    expect(congressOn(at('1789-03-04T00:00:00Z'))).toBe(1);
  });

  it("a session's year: 2c + 1787 + (s - 1)", () => {
    expect(houseYear(118, 1)).toBe(2023);
    expect(houseYear(118, 2)).toBe(2024);
    expect(houseYear(119, 1)).toBe(2025);
    expect(houseYear(119, 2)).toBe(2026);
    expect(houseYear(120, 1)).toBe(2027);
    expect(houseYear(120, 2)).toBe(2028);
  });

  it('plans only sessions whose calendar year has started', () => {
    expect(sessionsToPlan(120, at('2027-03-01T00:00:00Z'))).toEqual([1]);
    expect(sessionsToPlan(120, at('2027-01-03T12:00:00Z'))).toEqual([1]);
    expect(sessionsToPlan(120, at('2027-12-31T23:59:59Z'))).toEqual([1]);
    expect(sessionsToPlan(120, at('2028-01-01T00:00:00Z'))).toEqual([1, 2]);
    expect(sessionsToPlan(119, at('2027-03-01T00:00:00Z'))).toEqual([1, 2]);
    expect(sessionsToPlan(121, at('2027-03-01T00:00:00Z'))).toEqual([]);
  });

  it('"zero so far" is fine for a session until February 15 of its year, and an error from then on', () => {
    expect(emptyIsOk(120, 1, at('2027-01-02T12:00:00Z'))).toBe(true);
    expect(emptyIsOk(120, 1, at('2027-01-03T12:00:00Z'))).toBe(true);
    expect(emptyIsOk(120, 1, at('2027-01-04T12:00:00Z'))).toBe(true);
    expect(emptyIsOk(120, 1, at('2027-02-14T23:59:59.999Z'))).toBe(true);
    expect(emptyIsOk(120, 1, at('2027-02-15T00:00:00Z'))).toBe(false);
    expect(emptyIsOk(120, 1, at('2027-02-16T12:00:00Z'))).toBe(false);
    // Each session gets the same grace.
    expect(emptyIsOk(120, 2, at('2028-01-10T12:00:00Z'))).toBe(true);
    expect(emptyIsOk(120, 2, at('2028-02-14T23:59:59.999Z'))).toBe(true);
    expect(emptyIsOk(120, 2, at('2028-02-16T12:00:00Z'))).toBe(false);
    // Session 2's grace doesn't start in session 1's year.
    expect(emptyIsOk(119, 1, at('2026-01-10T12:00:00Z'))).toBe(false);
  });

  it('configures every congress from the 118th through the current one', () => {
    expect(configuredCongresses(at('2026-12-09T00:00:00Z'))).toEqual([118, 119]);
    expect(configuredCongresses(at('2027-01-02T12:00:00Z'))).toEqual([118, 119]);
    expect(configuredCongresses(at('2027-01-03T12:00:00Z'))).toEqual([118, 119, 120]);
    // The 120th stays planned after the 121st begins.
    expect(configuredCongresses(at('2029-01-03T00:00:00Z'))).toEqual([118, 119, 120, 121]);
  });
});
