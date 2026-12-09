import { createExecutionContext, env, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { Client } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { CACHED_PROBE_SQL, PROBE_SQL } from '../src/index';

// The database tests reach a real Postgres with pgvector (the CI service container, after migrations). Offline they
// skip: vitest.config.ts sets DB_TESTS only when a connection string is configured.
const DB_TESTS = Boolean((env as Env & { DB_TESTS?: string }).DB_TESTS);
const ORIGIN = 'https://edge-health.example';

interface Probe {
  ok: boolean;
  pgvector: string | null;
  ms: number;
  connect_ms: number;
  query_ms: number;
  cached: boolean;
}

// The binding's connection string, with one part changed, to aim the Worker at a database that fails.
function variant(change: (url: URL) => void): string {
  const url = new URL(env.HYPERDRIVE.connectionString);
  change(url);
  return url.toString();
}

async function callWith(overrides: Partial<Env>, path = '/health/db'): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`), { ...env, ...overrides }, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

function hyperdrive(connectionString: string): Hyperdrive {
  return { ...env.HYPERDRIVE, connectionString };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.skipIf(!DB_TESTS)('GET /health/db against Postgres', () => {
  it('answers 200 with the pgvector version and the round-trip time', async () => {
    const res = await SELF.fetch(`${ORIGIN}/health/db`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json<Probe>();
    expect(body.ok).toBe(true);
    expect(body.pgvector).toMatch(/^\d+\.\d+/);
    expect(body.cached).toBe(false);
    expect(body.ms).toBeGreaterThanOrEqual(0);
    expect(body.connect_ms + body.query_ms).toBe(body.ms);
    expect(Object.keys(body).sort()).toEqual(['cached', 'connect_ms', 'ms', 'ok', 'pgvector', 'query_ms']);
  });

  it('answers ?cached=1 with the same shape, marked cached', async () => {
    const res = await SELF.fetch(`${ORIGIN}/health/db?cached=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json<Probe>();
    expect(body).toMatchObject({ ok: true, cached: true });
    expect(body.pgvector).toMatch(/^\d+\.\d+/);
  });

  it('logs nothing on success, including while the connection closes', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await callWith({});
    expect(res.status).toBe(200);
    // The socket's failed read surfaces a few ticks after end() resolves; give it time to show up.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(errors).not.toHaveBeenCalled();
  });

  it('answers 503 with a generic body, and logs no secret, when the password is wrong', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await callWith({
      HYPERDRIVE: hyperdrive(variant((u) => { u.password = 'not-the-password-zq9'; })),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false });
    const logged = errors.mock.calls.flat().join('\n');
    expect(logged).toContain('health_db_failed');
    expect(logged).toContain('28P01'); // invalid_password
    expect(logged).not.toContain('not-the-password-zq9');
    expect(logged).not.toContain('password authentication');
  });

  it('answers 503 when the database has no pgvector', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await callWith({
      // The server's maintenance database exists everywhere and never has the extension.
      HYPERDRIVE: hyperdrive(variant((u) => { u.pathname = '/postgres'; })),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, pgvector: null });
    expect(errors.mock.calls.flat().join('\n')).toContain('health_db_no_pgvector');
  });

});

describe('GET /health/db without a database', () => {
  it('keeps now() in the probe so Hyperdrive never answers it from cache', () => {
    expect(PROBE_SQL).toMatch(/\bnow\(\)/);
  });

  it('keeps the cached variant free of volatile functions, so Hyperdrive can cache it', () => {
    expect(CACHED_PROBE_SQL).not.toMatch(/now\(|random\(|clock_|current_/i);
    expect(CACHED_PROBE_SQL).toBe(PROBE_SQL.replace(', now() AS ts', ''));
  });

  it('sends the now() probe on plain /health/db and the cacheable query only on ?cached=1', async () => {
    // The dead-man's switch depends on this: if the plain path ever sent the cacheable query, Hyperdrive could
    // answer it from cache with RDS down. No database here; the client is stubbed and records what it is sent.
    const seen: string[] = [];
    vi.spyOn(Client.prototype, 'connect').mockImplementation(async () => {});
    vi.spyOn(Client.prototype, 'end').mockImplementation(async () => {});
    vi.spyOn(Client.prototype, 'query').mockImplementation((async (sql: string) => {
      seen.push(sql);
      return { rows: [{ extversion: '0.8.1' }] };
    }) as never);
    for (const path of ['/health/db', '/health/db?cached=0', '/health/db?cached=true', '/health/db?cached=1']) {
      const res = await callWith({}, path);
      expect(res.status, path).toBe(200);
    }
    expect(seen).toEqual([PROBE_SQL, PROBE_SQL, PROBE_SQL, CACHED_PROBE_SQL]);
  });

  it('limits the live probe and the cached variant under separate keys', async () => {
    const keys: string[] = [];
    const limiter = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) };
    for (const path of ['/health/db', '/health/db?cached=1', '/health/db?cached=0']) {
      const res = await callWith({ DB_PROBE_LIMITER: limiter }, path);
      expect(res.status, path).toBe(429);
    }
    expect(keys).toEqual(['health-db', 'health-db-cached', 'health-db']);
  });

  it('answers 503 when nothing is listening', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await callWith({
      HYPERDRIVE: hyperdrive(variant((u) => { u.hostname = '127.0.0.1'; u.port = '1'; })),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false });
    // A refused connection has no SQLSTATE, so the log carries a fixed label instead of the message.
    const [line] = errors.mock.calls.flat().filter((l) => String(l).includes('health_db_failed'));
    expect(JSON.parse(String(line))).toMatchObject({ event: 'health_db_failed', kind: expect.any(String) });
    expect(String(line)).not.toContain('127.0.0.1');
  });

  it('answers 429 without touching the database once the limiter says no', async () => {
    const untouchable = {
      get connectionString(): string {
        throw new Error('the database was reached');
      },
    } as unknown as Hyperdrive;
    const res = await callWith({
      DB_PROBE_LIMITER: { limit: async () => ({ success: false }) },
      HYPERDRIVE: untouchable,
    });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('10');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});

describe('everything else', () => {
  it('returns 404 for any other path', async () => {
    for (const path of ['/', '/health', '/health/db/', '/health/dbx', '/robots.txt']) {
      const res = await SELF.fetch(`${ORIGIN}${path}`);
      expect(res.status, path).toBe(404);
      expect(res.headers.get('cache-control'), path).toBe('no-store');
    }
  });

  it('returns 405 for methods other than GET on /health/db', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'HEAD']) {
      const res = await SELF.fetch(`${ORIGIN}/health/db`, { method });
      expect(res.status, method).toBe(405);
      expect(res.headers.get('allow'), method).toBe('GET');
    }
  });
});
