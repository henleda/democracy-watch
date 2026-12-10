/**
 * The congress calendar, in UTC. Pure functions: callers pass the date (the run's clock), so tests use fixed dates.
 */

/** The first congress the ingest plans. */
export const FIRST_CONFIGURED_CONGRESS = 118;

/** A congress starts on January 3 of the odd year after the election. */
export function congressOn(date: Date): number {
  const y = date.getUTCFullYear();
  const beforeJan3 = date.getUTCMonth() === 0 && date.getUTCDate() < 3;
  const effectiveYear = beforeJan3 ? y - 1 : y;
  return Math.floor((effectiveYear - 1789) / 2) + 1;
}

/** The calendar year of a session (the House Clerk's URL year): 2c + 1787 + (s - 1). */
export function houseYear(congress: number, session: 1 | 2): number {
  return 2 * congress + 1787 + (session - 1);
}

/** The day a congress begins, `YYYY-MM-DD`: January 3 of its first session's year (when congressOn turns over). */
export function congressStart(congress: number): string {
  return `${houseYear(congress, 1)}-01-03`;
}

/** Every congress from the 118th through the current one, so the 120th stays planned after the 121st begins. */
export function configuredCongresses(date: Date): number[] {
  const cur = congressOn(date);
  return Array.from({ length: cur - FIRST_CONFIGURED_CONGRESS + 1 }, (_, i) => FIRST_CONFIGURED_CONGRESS + i);
}

/** Only sessions whose calendar year has started. */
export function sessionsToPlan(congress: number, date: Date): (1 | 2)[] {
  return ([1, 2] as const).filter((s) => houseYear(congress, s) <= date.getUTCFullYear());
}

/** "Zero so far" is acceptable for a session only until Feb 15 of its year (00:00 UTC). */
export function emptyIsOk(congress: number, session: 1 | 2, date: Date): boolean {
  return date < new Date(Date.UTC(houseYear(congress, session), 1, 15));
}
