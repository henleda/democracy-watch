import { Pool } from 'pg';
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';

interface DbCredentials {
  host: string;
  port: number;
  dbname: string;
  username: string;
  password: string;
}

async function getCredentials(): Promise<DbCredentials> {
  const secretArn = process.env.DATABASE_SECRET_ARN;
  if (!secretArn) {
    throw new Error('DATABASE_SECRET_ARN must be set');
  }

  const client = new SecretsManagerClient({});
  const response = await client.send(
    new GetSecretValueCommand({ SecretId: secretArn })
  );

  if (!response.SecretString) {
    throw new Error('Secret has no string value');
  }

  return JSON.parse(response.SecretString);
}

export async function handler(): Promise<{ statusCode: number; body: string }> {
  console.log('Running data quality diagnostics...');

  const credentials = await getCredentials();

  const pool = new Pool({
    host: credentials.host,
    port: credentials.port,
    database: credentials.dbname,
    user: credentials.username,
    password: credentials.password,
    ssl: { rejectUnauthorized: false },
  });

  try {
    const diagnostics: Record<string, unknown> = {};

    // 1. Overall counts
    const counts = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM members.members) AS total_members,
        (SELECT COUNT(*) FROM members.members WHERE is_active = true) AS active_members,
        (SELECT COUNT(*) FROM voting.bills) AS total_bills,
        (SELECT COUNT(*) FROM voting.roll_calls) AS total_roll_calls,
        (SELECT COUNT(*) FROM voting.votes) AS total_votes
    `);
    diagnostics.counts = counts.rows[0];

    // 2. Members missing external IDs (needed for FEC pipeline)
    const memberIds = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fec_id IS NULL AND is_active = true) AS active_missing_fec_id,
        COUNT(*) FILTER (WHERE opensecrets_id IS NULL AND is_active = true) AS active_missing_opensecrets_id,
        COUNT(*) FILTER (WHERE fec_id IS NOT NULL AND is_active = true) AS active_with_fec_id,
        COUNT(*) FILTER (WHERE opensecrets_id IS NOT NULL AND is_active = true) AS active_with_opensecrets_id,
        COUNT(*) FILTER (WHERE website_url IS NULL AND is_active = true) AS active_missing_website
      FROM members.members
    `);
    diagnostics.member_external_ids = memberIds.rows[0];

    // 3. Roll calls missing party breakdown
    const partyBreakdown = await pool.query(`
      SELECT
        COUNT(*) AS total_roll_calls,
        COUNT(*) FILTER (WHERE party_breakdown IS NULL) AS missing_party_breakdown,
        COUNT(*) FILTER (WHERE party_breakdown IS NOT NULL) AS has_party_breakdown
      FROM voting.roll_calls
    `);
    diagnostics.party_breakdown = partyBreakdown.rows[0];

    // 4. Votes missing bill_id
    const voteBills = await pool.query(`
      SELECT
        COUNT(*) AS total_votes,
        COUNT(*) FILTER (WHERE bill_id IS NULL) AS missing_bill_id,
        COUNT(*) FILTER (WHERE bill_id IS NOT NULL) AS has_bill_id
      FROM voting.votes
    `);
    diagnostics.vote_bill_links = voteBills.rows[0];

    // 5. Roll calls missing bill_id
    const rollCallBills = await pool.query(`
      SELECT
        COUNT(*) AS total_roll_calls,
        COUNT(*) FILTER (WHERE bill_id IS NULL) AS missing_bill_id,
        COUNT(*) FILTER (WHERE bill_id IS NOT NULL) AS has_bill_id
      FROM voting.roll_calls
    `);
    diagnostics.roll_call_bill_links = rollCallBills.rows[0];

    // 6. Vote position distribution
    const votePositions = await pool.query(`
      SELECT position, COUNT(*) AS count
      FROM voting.votes
      GROUP BY position
      ORDER BY count DESC
    `);
    diagnostics.vote_positions = votePositions.rows;

    // 7. Members by chamber
    const memberChamber = await pool.query(`
      SELECT chamber, COUNT(*) AS count, COUNT(*) FILTER (WHERE is_active = true) AS active
      FROM members.members
      GROUP BY chamber
    `);
    diagnostics.members_by_chamber = memberChamber.rows;

    // 8. Members by party (active only)
    const memberParty = await pool.query(`
      SELECT party, COUNT(*) AS count
      FROM members.members
      WHERE is_active = true
      GROUP BY party
      ORDER BY count DESC
    `);
    diagnostics.active_members_by_party = memberParty.rows;

    // 9. Bills by congress
    const billsByCongress = await pool.query(`
      SELECT congress, COUNT(*) AS count
      FROM voting.bills
      GROUP BY congress
      ORDER BY congress DESC
      LIMIT 5
    `);
    diagnostics.bills_by_congress = billsByCongress.rows;

    // 10. Roll calls by congress and chamber
    const rollCallsByCongress = await pool.query(`
      SELECT congress, chamber, COUNT(*) AS count
      FROM voting.roll_calls
      GROUP BY congress, chamber
      ORDER BY congress DESC, chamber
      LIMIT 10
    `);
    diagnostics.roll_calls_by_congress = rollCallsByCongress.rows;

    // 11. Check existing schemas
    const schemas = await pool.query(`
      SELECT schema_name FROM information_schema.schemata
      WHERE schema_name NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      ORDER BY schema_name
    `);
    diagnostics.schemas = schemas.rows.map((r) => r.schema_name);

    // 12. Check executed migrations
    const migrations = await pool.query(`
      SELECT version, executed_at
      FROM public.schema_migrations
      ORDER BY version
    `);
    diagnostics.executed_migrations = migrations.rows;

    // 13. Finance schema status (check if tables exist and have data)
    try {
      const financeStatus = await pool.query(`
        SELECT
          (SELECT COUNT(*) FROM finance.raw_contributions) AS raw_contributions,
          (SELECT COUNT(*) FROM finance.classification_cache) AS classification_cache,
          (SELECT COUNT(*) FROM finance.member_industry_totals) AS member_industry_totals,
          (SELECT COUNT(*) FROM finance.member_top_donors) AS member_top_donors,
          (SELECT COUNT(*) FROM finance.member_funding_summary) AS member_funding_summary
      `);
      diagnostics.finance_data = financeStatus.rows[0];
    } catch {
      diagnostics.finance_data = 'finance schema not yet created or tables missing';
    }

    // 14. Stats endpoint data check (what the home page shows)
    const statsCheck = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM members.members WHERE is_active = true) AS member_count,
        (SELECT COUNT(*) FROM voting.bills) AS bill_count,
        (SELECT COUNT(*) FROM voting.votes) AS vote_count,
        (SELECT COUNT(*) FROM voting.roll_calls) AS roll_call_count
    `);
    diagnostics.stats_endpoint_data = statsCheck.rows[0];

    // 15. Sample of members missing fec_id (first 10)
    const sampleMissing = await pool.query(`
      SELECT bioguide_id, full_name, party, state, chamber
      FROM members.members
      WHERE is_active = true AND fec_id IS NULL
      ORDER BY full_name
      LIMIT 10
    `);
    diagnostics.sample_active_members_missing_fec_id = sampleMissing.rows;

    console.log('Diagnostics complete', JSON.stringify(diagnostics, null, 2));

    return {
      statusCode: 200,
      body: JSON.stringify(diagnostics, null, 2),
    };
  } finally {
    await pool.end();
  }
}
