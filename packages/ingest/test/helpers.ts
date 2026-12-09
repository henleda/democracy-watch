import { env } from 'cloudflare:test';
import type { LedgerLogger, Queryable } from '@democracy-watch/shared/ledger';
import { Client } from 'pg';
import type { Deps } from '../src/lanes';

/** vitest.config.ts sets DB_TESTS only when the dw_app connection string is configured (always in CI). */
export const DB_TESTS = Boolean((env as Env & { DB_TESTS?: string }).DB_TESTS);

/** `it.<label>.<uuid>`: kinds, pools, buckets, sources and groups that no other suite or test can see. */
export function itName(label: string): string {
  return `it.${label}.${crypto.randomUUID()}`;
}

export function withEnv(overrides: Partial<Env>): Env {
  return { ...env, ...overrides };
}

export interface LogLine {
  level: 'info' | 'warn' | 'error';
  event: string;
  fields?: Record<string, unknown>;
}

export function recordingLogger(): LedgerLogger & { lines: LogLine[] } {
  const lines: LogLine[] = [];
  return {
    lines,
    info: (event, fields) => lines.push({ level: 'info', event, fields }),
    warn: (event, fields) => lines.push({ level: 'warn', event, fields }),
    error: (event, fields) => lines.push({ level: 'error', event, fields }),
  };
}

export function testDeps(overrides: Partial<Deps> = {}): Deps {
  return {
    env,
    fetch: () => Promise.reject(new Error('no upstream in this test')),
    raw: env.RAW,
    log: recordingLogger(),
    workerId: 'test-worker',
    now: () => new Date(),
    faultPoint: () => {},
    ...overrides,
  };
}

/**
 * A Queryable that records what it was sent and answers with `answer`'s rows (default none). By default a token
 * request (tryConsume's `RETURNING tokens`) is granted, so a bucket never blocks a unit test.
 */
export function fakeDb(
  answer: (text: string, params: unknown[]) => unknown[] = (text) => (/RETURNING tokens/.test(text) ? [{ tokens: '1' }] : [])
): Queryable & { sql: string[]; params: unknown[][] } {
  const sql: string[] = [];
  const params: unknown[][] = [];
  return {
    sql,
    params,
    query: (async (text: string, p?: unknown[]) => {
      sql.push(text);
      params.push(p ?? []);
      const rows = answer(text, p ?? []) as Record<string, unknown>[];
      return { rows, rowCount: rows.length };
    }) as Queryable['query'],
  };
}

export type Route = (request: Request, n: number) => Response | Promise<Response>;

/**
 * The injected upstream: serves `routes` by exact URL, counts requests per URL and keeps every init it was given.
 * An unknown URL is a test bug and throws.
 */
export function fixtureServer(routes: Record<string, Route>) {
  const counts = new Map<string, number>();
  const inits: RequestInit[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const route = routes[url];
    if (!route) throw new Error(`fixtureServer: no route for ${url}`);
    const n = (counts.get(url) ?? 0) + 1;
    counts.set(url, n);
    inits.push(init ?? {});
    return route(new Request(url, init), n);
  }) as typeof fetch;
  return { fetch: fetchImpl, counts, inits, total: () => [...counts.values()].reduce((a, b) => a + b, 0) };
}

/** A connected dw_app client of the test's own (closed with endClient). */
export async function connect(): Promise<Client> {
  const client = new Client({ connectionString: env.HYPERDRIVE_INGEST.connectionString });
  client.on('error', () => {}); // pg-cloudflare's end() surfaces a code-less error; see src/db.ts
  await client.connect();
  return client;
}

export async function endClient(client: Client): Promise<void> {
  await client.query('ROLLBACK').catch(() => undefined); // a failed assertion can leave a transaction open
  await client.end().catch(() => undefined);
}

/** Wraps a client so every query is counted (the lane tests' "exit after one query"). */
export function countingClient(client: Client): { client: Client; queries: () => number } {
  let n = 0;
  const proxy = new Proxy(client, {
    get(target, prop) {
      if (prop === 'query') {
        return (...args: unknown[]) => {
          n++;
          return (target.query as (...a: unknown[]) => unknown)(...args);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { client: proxy, queries: () => n };
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
