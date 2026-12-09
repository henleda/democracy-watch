/**
 * Migrations 015-017 as the ingest Worker sees them: connected as dw_app, the role Hyperdrive `dw-ingest` uses.
 *
 * Production's dw_app has data access only, through app-role.sql's grants and dw_admin's default privileges. A
 * table the Worker cannot write fails only in production unless a test writes it as dw_app, so this suite does.
 *
 * Everything runs in one transaction that afterAll rolls back, so the shared CI database keeps no rows. Each test,
 * and each expected error, runs inside a savepoint. The member, bill and roll-call parents use synthetic ids
 * (bioguide Z9..., congress 999) and a real state code, which CI's seed step loads.
 */
import { createHash, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client, DatabaseError } from 'pg';
import { APP_DATABASE_URL, requireDatabaseInCi } from './integration-db';

requireDatabaseInCi('migrations 015-017');

interface TableCase {
  table: string;
  insert: [string, unknown[]];
  update: [string, unknown[]];
  delete: [string, unknown[]];
}

describe.skipIf(!APP_DATABASE_URL)('migrations 015-017 as dw_app', () => {
  const client = new Client({ connectionString: APP_DATABASE_URL });
  const tag = randomUUID();
  const itKey = `it.${tag}`; // source group, lane pool and vote-type code
  const sha = createHash('sha256').update(tag).digest('hex');
  const runId = randomUUID();
  const memberId = randomUUID();
  const billId = randomUUID();
  const rollId = randomUUID();
  const number = 100_000 + Math.floor(Math.random() * 900_000);

  /** Runs `sql` expecting it to fail; returns the error (or null if it succeeded), leaving the transaction usable. */
  async function failure(sql: string, params: unknown[] = []): Promise<DatabaseError | null> {
    await client.query('SAVEPOINT expect_failure');
    try {
      await client.query(sql, params);
      await client.query('RELEASE SAVEPOINT expect_failure');
      return null;
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT expect_failure');
      if (err instanceof DatabaseError) return err;
      throw err;
    }
  }

  beforeAll(async () => {
    await client.connect();
    await client.query('BEGIN');
    // The parents, written through the columns 016 and 017 add to existing tables.
    await client.query(
      `INSERT INTO members.members (id, bioguide_id, first_name, last_name, full_name, party, state_code, chamber,
                                    district, fec_ids, icpsr_id, wikidata_id, ballotpedia_id, src_sha256)
       VALUES ($1, $2, 'It', 'Member', 'It Member', 'I', 'TX', 'house', '0', ARRAY['H9TX00000'], 99999, 'Q0',
               'It Member', $3)`,
      [memberId, `Z9${tag.slice(0, 8)}`, sha]
    );
    await client.query(
      `INSERT INTO voting.bills (id, congress, bill_type, bill_number, title, origin_chamber, source_update_date,
                                 src_sha256)
       VALUES ($1, 999, 'hr', $2, 'It bill', 'House', NOW(), $3)`,
      [billId, number, sha]
    );
    await client.query(
      `INSERT INTO voting.roll_calls (id, congress, chamber, session, roll_call_number, bill_id, vote_date,
                                      vote_type, vote_type_code, majority_requirement, amendment_ref, document_ref,
                                      src_sha256)
       VALUES ($1, 999, 'house', 1, $2, $3, '2026-01-02', 'YEA-AND-NAY', 'passage', '1/2', NULL, '999/hr/1', $4)`,
      [rollId, number, billId, sha]
    );
  });

  // Each test in its own savepoint, so one failing statement cannot abort the transaction for the tests after it.
  beforeEach(async () => {
    await client.query('SAVEPOINT per_test');
  });
  afterEach(async () => {
    await client.query('ROLLBACK TO SAVEPOINT per_test');
  });

  afterAll(async () => {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  });

  it('connects as dw_app', async () => {
    const { rows } = await client.query<{ current_user: string }>('SELECT current_user');
    expect(rows[0].current_user).toBe('dw_app');
  });

  it('can INSERT, UPDATE and DELETE every new table', async () => {
    // In dependency order: inserted top-down, deleted bottom-up.
    const cases: TableCase[] = [
      {
        table: 'ops.raw_objects',
        insert: [`INSERT INTO ops.raw_objects (sha256, r2_key, bytes, url) VALUES ($1, 'raw/it', 1, 'https://it')`, [sha]],
        update: ['UPDATE ops.raw_objects SET etag = $2 WHERE sha256 = $1', [sha, 'W/"1"']],
        delete: ['DELETE FROM ops.raw_objects WHERE sha256 = $1', [sha]],
      },
      {
        table: 'ops.source_files',
        insert: [`INSERT INTO ops.source_files (source, natural_key, current_sha256) VALUES ($1, 'k', $2)`, [itKey, sha]],
        update: ['UPDATE ops.source_files SET parser_version = 2 WHERE source = $1', [itKey]],
        delete: ['DELETE FROM ops.source_files WHERE source = $1', [itKey]],
      },
      {
        table: 'ops.ingest_runs',
        insert: [`INSERT INTO ops.ingest_runs (run_id, source_group, phase) VALUES ($1, $2, 'members')`, [runId, itKey]],
        update: [`UPDATE ops.ingest_runs SET status = 'succeeded', finished_at = NOW() WHERE run_id = $1`, [runId]],
        delete: ['DELETE FROM ops.ingest_runs WHERE run_id = $1', [runId]],
      },
      {
        table: 'ops.source_manifests',
        insert: [
          `INSERT INTO ops.source_manifests (run_id, source, scope, expected_count, raw_sha256)
           VALUES ($1, $2, '999/hr', 3, $3)`,
          [runId, itKey, sha],
        ],
        update: ['UPDATE ops.source_manifests SET expected_count = 4 WHERE run_id = $1', [runId]],
        delete: ['DELETE FROM ops.source_manifests WHERE run_id = $1', [runId]],
      },
      {
        table: 'ops.count_assertions',
        insert: [
          `INSERT INTO ops.count_assertions (run_id, check_name, scope, expected, actual, passed)
           VALUES ($1, 'keys', '999/hr', 3, 3, true)`,
          [runId],
        ],
        update: [`UPDATE ops.count_assertions SET detail = '{"missing": []}' WHERE run_id = $1`, [runId]],
        delete: ['DELETE FROM ops.count_assertions WHERE run_id = $1', [runId]],
      },
      {
        table: 'ops.fetch_log',
        insert: [`INSERT INTO ops.fetch_log (run_id, kind, natural_key, url) VALUES ($1, $2, 'k', 'https://it')`, [runId, itKey]],
        update: ['UPDATE ops.fetch_log SET status = 200 WHERE kind = $1', [itKey]],
        delete: ['DELETE FROM ops.fetch_log WHERE kind = $1', [itKey]],
      },
      {
        table: 'ops.drain_lanes',
        insert: ['INSERT INTO ops.drain_lanes (pool, lane) VALUES ($1, 1)', [itKey]],
        update: [`UPDATE ops.drain_lanes SET holder = 'it', lease_expires_at = NOW() WHERE pool = $1`, [itKey]],
        delete: ['DELETE FROM ops.drain_lanes WHERE pool = $1', [itKey]],
      },
      {
        table: 'members.member_terms',
        insert: [
          `INSERT INTO members.member_terms (member_id, chamber, state_code, district, party, start_date, end_date)
           VALUES ($1, 'house', 'TX', 0, 'Independent', '2025-01-03', '2027-01-03')`,
          [memberId],
        ],
        update: [`UPDATE members.member_terms SET how = 'special-election' WHERE member_id = $1`, [memberId]],
        delete: ['DELETE FROM members.member_terms WHERE member_id = $1', [memberId]],
      },
      {
        table: 'voting.vote_types',
        insert: [`INSERT INTO voting.vote_types (code, category, description) VALUES ($1, 'other', 'it')`, [itKey]],
        update: [`UPDATE voting.vote_types SET description = 'it 2' WHERE code = $1`, [itKey]],
        delete: ['DELETE FROM voting.vote_types WHERE code = $1', [itKey]],
      },
      {
        table: 'voting.vote_type_map',
        insert: [`INSERT INTO voting.vote_type_map (chamber, raw_value, code) VALUES ('house', $1, $1)`, [itKey]],
        update: [`UPDATE voting.vote_type_map SET code = 'other' WHERE raw_value = $1`, [itKey]],
        delete: ['DELETE FROM voting.vote_type_map WHERE raw_value = $1', [itKey]],
      },
      {
        table: 'voting.votes',
        insert: [
          `INSERT INTO voting.votes (roll_call_id, member_id, position, position_raw, party_at_vote, vote_date)
           VALUES ($1, $2, 'Yea', 'Yea', 'I', '2026-01-02')`,
          [rollId, memberId],
        ],
        update: [`UPDATE voting.votes SET position = 'Nay', position_raw = 'Nay' WHERE roll_call_id = $1`, [rollId]],
        delete: ['DELETE FROM voting.votes WHERE roll_call_id = $1', [rollId]],
      },
      {
        table: 'voting.roll_call_party_totals',
        insert: [
          `INSERT INTO voting.roll_call_party_totals (roll_call_id, party, yea, nay, present, not_voting, other)
           VALUES ($1, 'I', 1, 0, 0, 0, 0)`,
          [rollId],
        ],
        update: ['UPDATE voting.roll_call_party_totals SET yea = 0, nay = 1 WHERE roll_call_id = $1', [rollId]],
        delete: ['DELETE FROM voting.roll_call_party_totals WHERE roll_call_id = $1', [rollId]],
      },
      {
        table: 'voting.bill_actions',
        insert: [
          `INSERT INTO voting.bill_actions (bill_id, seq, action_date, text) VALUES ($1, 0, '2026-01-02', 'Introduced')`,
          [billId],
        ],
        update: [`UPDATE voting.bill_actions SET action_code = 'Intro-H' WHERE bill_id = $1`, [billId]],
        delete: ['DELETE FROM voting.bill_actions WHERE bill_id = $1', [billId]],
      },
      {
        table: 'voting.bill_cosponsors',
        insert: [
          'INSERT INTO voting.bill_cosponsors (bill_id, member_id, is_original) VALUES ($1, $2, true)',
          [billId, memberId],
        ],
        update: [`UPDATE voting.bill_cosponsors SET withdrawn_date = '2026-02-01' WHERE bill_id = $1`, [billId]],
        delete: ['DELETE FROM voting.bill_cosponsors WHERE bill_id = $1', [billId]],
      },
      {
        table: 'voting.bill_summaries',
        insert: [`INSERT INTO voting.bill_summaries (bill_id, seq, text) VALUES ($1, 0, 'It summary')`, [billId]],
        update: [`UPDATE voting.bill_summaries SET version_code = '00' WHERE bill_id = $1`, [billId]],
        delete: ['DELETE FROM voting.bill_summaries WHERE bill_id = $1', [billId]],
      },
      {
        table: 'voting.bill_recorded_votes',
        insert: [
          `INSERT INTO voting.bill_recorded_votes (bill_id, chamber, congress, session, roll_number)
           VALUES ($1, 'house', 999, 1, $2)`,
          [billId, number],
        ],
        update: ['UPDATE voting.bill_recorded_votes SET roll_number = roll_number + 1 WHERE bill_id = $1', [billId]],
        delete: ['DELETE FROM voting.bill_recorded_votes WHERE bill_id = $1', [billId]],
      },
    ];

    // "Every": the list above is the set of tables the three migrations create, no more and no fewer.
    const created = ['015_ops_ingest.sql', '016_members.sql', '017_voting.sql'].flatMap((f) =>
      [...readFileSync(join(__dirname, '..', 'migrations', f), 'utf-8').matchAll(/^CREATE TABLE (\S+)/gm)].map((m) => m[1])
    );
    expect(cases.map((c) => c.table).sort()).toEqual(created.sort());

    for (const c of cases) {
      expect((await client.query(...c.insert)).rowCount, `INSERT ${c.table}`).toBe(1);
      expect((await client.query(...c.update)).rowCount, `UPDATE ${c.table}`).toBe(1);
    }
    for (const c of [...cases].reverse()) {
      expect((await client.query(...c.delete)).rowCount, `DELETE ${c.table}`).toBe(1);
    }
  });

  it('can nextval the fetch_log sequence', async () => {
    const a = await client.query<{ id: string }>(`SELECT nextval('ops.fetch_log_id_seq') AS id`);
    const b = await client.query<{ id: string }>(`SELECT nextval('ops.fetch_log_id_seq') AS id`);
    expect(BigInt(b.rows[0].id)).toBeGreaterThan(BigInt(a.rows[0].id));
  });

  it.each(['public', 'ops', 'members', 'voting'])('cannot CREATE TABLE in %s', async (schema) => {
    const err = await failure(`CREATE TABLE ${schema}.it_${tag.slice(0, 8)} (id INT)`);
    expect(err?.code).toBe('42501'); // insufficient_privilege
  });

  it('allows one running run per source group (idx_ingest_runs_one_running)', async () => {
    const group = `${itKey}.mutex`;
    await client.query(`INSERT INTO ops.ingest_runs (source_group, phase) VALUES ($1, 'members')`, [group]);

    const err = await failure(`INSERT INTO ops.ingest_runs (source_group, phase) VALUES ($1, 'votes')`, [group]);
    expect(err?.code).toBe('23505'); // unique_violation
    expect(err?.constraint).toBe('idx_ingest_runs_one_running');

    // The index is partial: finished runs of the group, and running runs of other groups, are unaffected.
    await client.query(`INSERT INTO ops.ingest_runs (source_group, phase, status) VALUES ($1, 'done', 'succeeded')`, [group]);
    await client.query(`INSERT INTO ops.ingest_runs (source_group, phase) VALUES ($1, 'members')`, [`${group}.other`]);
  });
});
