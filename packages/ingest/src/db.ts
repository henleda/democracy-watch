import { Client } from 'pg';
import { createLogger, describeError } from './log';

const log = createLogger();

/**
 * One pg Client per invocation through Hyperdrive dw-ingest (transaction-mode pooling: no session state, SET only
 * inside a transaction). Closed after `fn` settles; the close runs in waitUntil so it never delays the result.
 */
export async function withClient<T>(env: Env, ctx: ExecutionContext, fn: (c: Client) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString: env.HYPERDRIVE_INGEST.connectionString,
    connectionTimeoutMillis: 10_000,
    query_timeout: 55_000, // under Hyperdrive's 60 s cap; dw_app's own statement_timeout is 30 s
  });
  // Without a listener an 'error' event is thrown as unhandled. Once closing, pg-cloudflare's end() makes workerd
  // reject the pending read with a code-less TypeError: expected, not a real error.
  let closing = false;
  client.on('error', (e) => {
    if (!closing) log.error('ingest_db_client_error', describeError(e));
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    closing = true;
    ctx.waitUntil(client.end().catch(() => {}));
  }
}

/**
 * BEGIN; fn; COMMIT, or ROLLBACK and rethrow. Never put network I/O inside `fn`: idle-in-transaction is 60 s.
 * Clock-reading ledger calls (reap, claim, takeTokens) don't belong inside either: NOW() freezes in a transaction.
 */
export async function inTransaction<T>(c: Client, fn: () => Promise<T>): Promise<T> {
  await c.query('BEGIN');
  try {
    const r = await fn();
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  }
}
