import { query, queryOne, createLogger } from '@democracy-watch/shared';
import { FecApiClient } from './client';

const logger = createLogger('fec-crosswalk');

export interface MemberFecMapping {
  memberId: string;
  bioguideId: string;
  fecId: string;
  fullName: string;
}

/**
 * Get all active members that have an FEC candidate ID.
 * This requires member enrichment to have populated fec_id on members.members.
 */
export async function getMembersWithFecIds(): Promise<MemberFecMapping[]> {
  const rows = await query<{
    id: string;
    bioguide_id: string;
    fec_id: string;
    full_name: string;
  }>(
    `SELECT id, bioguide_id, fec_id, full_name
     FROM members.members
     WHERE is_active = TRUE AND fec_id IS NOT NULL
     ORDER BY full_name`
  );

  return rows.map((row) => ({
    memberId: row.id,
    bioguideId: row.bioguide_id,
    fecId: row.fec_id,
    fullName: row.full_name,
  }));
}

/**
 * Get the principal committee ID for a given FEC candidate ID.
 * Caches the result in the finance.fec_committee_cache table.
 */
export async function getPrincipalCommitteeId(
  fecClient: FecApiClient,
  candidateId: string
): Promise<string | null> {
  // Check cache first
  const cached = await queryOne<{ committee_id: string }>(
    `SELECT committee_id FROM finance.fec_committee_cache
     WHERE candidate_id = $1`,
    [candidateId]
  );

  if (cached) {
    return cached.committee_id;
  }

  try {
    const response = await fecClient.getCandidateCommittees(candidateId);
    const principal = response.results.find(
      (c) => c.designation === 'P' || c.committee_type === 'H'
    );

    if (principal) {
      // Cache the mapping
      await query(
        `INSERT INTO finance.fec_committee_cache (candidate_id, committee_id, committee_name)
         VALUES ($1, $2, $3)
         ON CONFLICT (candidate_id) DO UPDATE SET
           committee_id = EXCLUDED.committee_id,
           committee_name = EXCLUDED.committee_name,
           updated_at = NOW()`,
        [candidateId, principal.committee_id, principal.name]
      );

      return principal.committee_id;
    }

    logger.warn({ candidateId }, 'No principal committee found');
    return null;
  } catch (error) {
    logger.error({ error, candidateId }, 'Failed to fetch committees');
    return null;
  }
}
