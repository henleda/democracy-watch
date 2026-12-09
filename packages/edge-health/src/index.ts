import { Client } from 'pg';

// `now()` is STABLE, so Hyperdrive never caches this query: every call is a real round trip to RDS.
// Without it, Hyperdrive would answer from its cache (max_age 60 s) and the probe could stay green with
// the database down. Keep it.
export const PROBE_SQL = "SELECT extversion, now() AS ts FROM pg_extension WHERE extname = 'vector'";

// The same lookup without `now()`, which Hyperdrive may answer from its cache. Only `?cached=1` uses it, to measure
// a cache hit against the real round trip (Task 18). It says nothing about whether the database is up, so the
// dead-man's switch must never call it.
export const CACHED_PROBE_SQL = "SELECT extversion FROM pg_extension WHERE extname = 'vector'";

// A dead database must turn this probe red quickly, not hang until the Worker is killed.
const TIMEOUT_MS = 5_000;

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow',
};

function json(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extra } });
}

// Only the error's class, its SQLSTATE/errno code and a fixed label are logged: never the message, which can name
// hosts, users or (for some driver errors) parts of the connection string. Errors from Hyperdrive or Postgres carry a
// SQLSTATE; pg's own failures carry none, so a label from pg's fixed messages tells them apart.
const KINDS: ReadonlyArray<[RegExp, string]> = [
  [/^Query read timeout$/, 'query_timeout'],
  [/^timeout expired$/, 'connect_timeout'],
  [/^Connection terminated unexpectedly$/, 'terminated'],
  [/socket/i, 'socket'],
];

function describe(error: unknown): { name: string; code?: string; kind?: string } {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return { name: error.name, code };
    return { name: error.name, kind: KINDS.find(([pattern]) => pattern.test(error.message))?.[1] ?? 'other' };
  }
  return { name: typeof error };
}

async function probe(env: Env, ctx: ExecutionContext, cached: boolean): Promise<Response> {
  const started = Date.now();
  const client = new Client({
    connectionString: env.HYPERDRIVE.connectionString,
    connectionTimeoutMillis: TIMEOUT_MS,
    query_timeout: TIMEOUT_MS,
  });
  // Without a listener, an 'error' event would be thrown as unhandled. Once we start closing, the
  // error is expected: pg-cloudflare closes its own socket in end(), workerd then rejects the pending read
  // with a code-less TypeError, and pg only ignores ECONNRESET/EPIPE while ending. It is not a health signal.
  let closing = false;
  client.on('error', (error) => {
    if (!closing) console.error(JSON.stringify({ event: 'health_db_client_error', ...describe(error) }));
  });

  try {
    await client.connect();
    // connect_ms is the Worker to Hyperdrive leg (Hyperdrive runs in the same location); query_ms is the query,
    // which for the live probe is a round trip to RDS in us-east-1.
    const connected = Date.now();
    const { rows } = await client.query<{ extversion: string }>(cached ? CACHED_PROBE_SQL : PROBE_SQL);
    const done = Date.now();
    const timing = { ms: done - started, connect_ms: connected - started, query_ms: done - connected, cached };
    const pgvector = rows[0]?.extversion ?? null;
    if (pgvector === null) {
      console.error(JSON.stringify({ event: 'health_db_no_pgvector', ...timing }));
      return json({ ok: false, pgvector: null, ...timing }, 503);
    }
    return json({ ok: true, pgvector, ...timing }, 200);
  } catch (error) {
    console.error(JSON.stringify({ event: 'health_db_failed', ms: Date.now() - started, ...describe(error) }));
    return json({ ok: false }, 503);
  } finally {
    // Closing after the response is sent keeps it off the measured path; Hyperdrive keeps the pool.
    closing = true;
    ctx.waitUntil(client.end().catch(() => {}));
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname !== '/health/db') {
      return json({ error: 'not found' }, 404);
    }
    if (request.method !== 'GET') {
      return json({ error: 'method not allowed' }, 405, { allow: 'GET' });
    }

    // One shared key per variant: the cap is on database work per Cloudflare location, not per caller. The cached
    // variant has its own key, so measuring it can never starve the live probe.
    const cached = searchParams.get('cached') === '1';
    const { success } = await env.DB_PROBE_LIMITER.limit({ key: cached ? 'health-db-cached' : 'health-db' });
    if (!success) {
      return json({ ok: false, error: 'rate limited' }, 429, { 'retry-after': '10' });
    }

    return probe(env, ctx, cached);
  },
} satisfies ExportedHandler<Env>;
