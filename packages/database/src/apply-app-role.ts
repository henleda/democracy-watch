/**
 * Create or refresh the dw_app login (src/roles/app-role.sql) and set its password, without the plaintext ever
 * reaching the server's logs.
 *
 *   DATABASE_URL     admin connection (dw_admin), e.g. with sslmode=verify-full&sslrootcert=...
 *   DW_APP_SECRET_ID Secrets Manager id of `democracy-watch/dw_app` ({ username, password }), or, for local use,
 *   DW_APP_PASSWORD  the password itself.
 *
 * Re-run after any migration that adds a schema (the grants are per schema).
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { pgConfigFromUrl } from '@democracy-watch/shared';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

const SCRAM_ITERATIONS = 4096;

/**
 * A PostgreSQL SCRAM-SHA-256 verifier (RFC 5802/7677), the same string psql's \password sends. Postgres SASLpreps
 * the password before hashing; for printable ASCII that is the identity, so only that is accepted here.
 */
export function scramSha256Verifier(password: string, salt: Buffer = randomBytes(16), iterations = SCRAM_ITERATIONS): string {
  if (!/^[\x21-\x7e]{16,}$/.test(password)) {
    throw new Error('password must be at least 16 printable ASCII characters with no spaces');
  }
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const hmac = (key: Buffer, data: string) => createHmac('sha256', key).update(data).digest();
  const storedKey = createHash('sha256').update(hmac(salted, 'Client Key')).digest();
  const serverKey = hmac(salted, 'Server Key');
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

async function appPassword(): Promise<string> {
  if (process.env.DW_APP_PASSWORD) return process.env.DW_APP_PASSWORD;
  const id = process.env.DW_APP_SECRET_ID;
  if (!id) throw new Error('Set DW_APP_SECRET_ID (Secrets Manager) or DW_APP_PASSWORD');
  const res = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: id }));
  let secret: { username?: string; password?: string };
  try {
    secret = JSON.parse(res.SecretString ?? '{}');
  } catch {
    // Never rethrow: V8's JSON.parse message quotes the start of the input, which would be the password.
    throw new Error(`secret ${id} is not JSON`);
  }
  if (secret.username !== 'dw_app' || !secret.password) throw new Error(`secret ${id} is not a dw_app credential`);
  return secret.password;
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL (the dw_admin connection) must be set');

  const verifier = scramSha256Verifier(await appPassword());
  // DDL cannot take bind parameters, so the verifier is inlined; it is base64 plus '$' and ':' only.
  if (!/^SCRAM-SHA-256\$\d+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/.test(verifier)) {
    throw new Error('unexpected verifier format');
  }

  const client = new Client(pgConfigFromUrl(url, (p) => readFileSync(p, 'utf-8')));
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(readFileSync(join(__dirname, 'roles', 'app-role.sql'), 'utf-8'));
    await client.query(`ALTER ROLE dw_app PASSWORD '${verifier}'`);
    await client.query('COMMIT');
    console.log('dw_app: role, grants and password applied');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('apply-app-role failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
