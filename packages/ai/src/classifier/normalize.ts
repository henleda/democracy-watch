/**
 * Normalize employer and occupation strings for consistent matching.
 */
export function normalizeEmployer(employer: string | null): string {
  if (!employer) return '';

  return employer
    .toUpperCase()
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[.,;:!?'"]+/g, '')
    .replace(/\bINC\b/g, '')
    .replace(/\bLLC\b/g, '')
    .replace(/\bLLP\b/g, '')
    .replace(/\bCORP\b/g, '')
    .replace(/\bCO\b/g, '')
    .replace(/\bLTD\b/g, '')
    .replace(/\bTHE\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeOccupation(occupation: string | null): string {
  if (!occupation) return '';

  return occupation
    .toUpperCase()
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[.,;:!?'"]+/g, '')
    .trim();
}

/**
 * Generate a cache key from employer + occupation for classification lookups.
 */
export function getCacheKey(employer: string | null, occupation: string | null): string {
  return `${normalizeEmployer(employer)}|${normalizeOccupation(occupation)}`;
}
