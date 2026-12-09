import { readFileSync } from 'fs';
import { Pool, PoolConfig } from 'pg';
import type { Queryable } from '../ledger/types';
import { getDatabaseCredentials } from './secrets';
import { pgConfigFromUrl } from './ssl-config';

let pool: Pool | null = null;

export interface DatabaseCredentials {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
}

export async function getPool(): Promise<Pool> {
  if (pool) {
    return pool;
  }

  const config: PoolConfig = {
    ...(await connectionConfig()),
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  };

  pool = new Pool(config);

  pool.on('error', (err) => {
    console.error('Unexpected database pool error:', err);
  });

  return pool;
}

/**
 * DATABASE_URL wins when set (local, CI, Hyperdrive), with TLS taken from its `sslmode`. Otherwise the AWS
 * Secrets Manager secret named by DATABASE_SECRET_ARN, over TLS without certificate verification, as before.
 */
async function connectionConfig(): Promise<PoolConfig> {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl) {
    return pgConfigFromUrl(databaseUrl, (path) => readFileSync(path, 'utf-8'));
  }
  const credentials = await getDatabaseCredentials();
  return {
    host: credentials.host,
    port: credentials.port,
    database: credentials.database,
    user: credentials.username,
    password: credentials.password,
    ssl: { rejectUnauthorized: false },
  };
}

/** The process-wide pool as the ledger's database handle, for Node callers (Workers pass a per-invocation client). */
export function nodeDb(): Promise<Queryable> {
  return getPool();
}

export async function query<T>(text: string, params?: unknown[]): Promise<T[]> {
  const pool = await getPool();
  const result = await pool.query(text, params);
  return result.rows as T[];
}

export async function queryOne<T>(text: string, params?: unknown[]): Promise<T | null> {
  const rows = await query<T>(text, params);
  return rows[0] || null;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
