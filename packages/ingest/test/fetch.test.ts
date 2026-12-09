import { HttpError } from '@democracy-watch/shared/ledger';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ATTEMPT_TIMEOUT_MS,
  checks,
  ContentCheckError,
  fetchSource,
  JSON_PARSE_MAX_BYTES,
  OfflineError,
  USER_AGENT,
  type FetchSourceRequest,
} from '../src/fetch';
// Real captures (2026-12-09). roll999 is what the Clerk answers for a roll that doesn't exist: HTTP 200,
// application/xml, 65 bytes. vote_119_2_09999 is the Senate's 301 body for a vote that doesn't exist; its Location
// was https://www.senate.gov/legislative/roll-call-vote-not-available.htm.
import roll010 from './fixtures/clerk.house.gov/evs/2025/roll010.xml?raw';
import roll999 from './fixtures/clerk.house.gov/evs/2025/roll999.xml?raw';
import senate00001 from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_00001.xml?raw';
import senate301 from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_09999.xml?raw';
import { connect, DB_TESTS, endClient, fakeDb, fixtureServer, itName, testDeps, withEnv } from './helpers';

const HOUSE_URL = 'https://clerk.house.gov/evs/2025/roll010.xml';
const SENATE_URL = 'https://www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_09999.xml';
const noSleep = async () => {};
/** UTF-8 bytes: the roll has non-ASCII names, so its string length is smaller. */
const ROLL010_BYTES = new TextEncoder().encode(roll010).byteLength;

const xml = (body: string, status = 200) =>
  new Response(body, { status, headers: { 'content-type': 'application/xml; charset=UTF-8' } });

function request(overrides: Partial<FetchSourceRequest> = {}): FetchSourceRequest {
  return {
    url: HOUSE_URL,
    bucket: null,
    kind: 'it.fetch',
    naturalKey: 'house/119/1/10',
    check: checks.house,
    retry: { sleep: noSleep },
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('fetchSource', () => {
  it('retries the House 65-byte error body and never returns it as ok', async () => {
    expect(roll999).toHaveLength(65);
    const upstream = fixtureServer({ [HOUSE_URL]: (_req, n) => xml(n <= 2 ? roll999 : roll010) });
    const db = fakeDb();
    const res = await fetchSource(testDeps({ fetch: upstream.fetch }), db, request());
    expect(res.status).toBe('ok');
    expect(new TextDecoder().decode(res.bytes)).toBe(roll010);
    expect(upstream.counts.get(HOUSE_URL)).toBe(3);
    // One ops.fetch_log row per attempt, the rejected ones included.
    const logged = db.params.filter((_, i) => db.sql[i].includes('INSERT INTO ops.fetch_log'));
    expect(logged.map((p) => [p[4], p[6]])).toEqual([[200, 65], [200, 65], [200, ROLL010_BYTES]]);
  });

  it('gives up on a body that is always the 65-byte error: ContentCheckError, never ok', async () => {
    const upstream = fixtureServer({ [HOUSE_URL]: () => xml(roll999) });
    const err = await fetchSource(testDeps({ fetch: upstream.fetch }), fakeDb(), request()).catch((e) => e);
    expect(err).toBeInstanceOf(ContentCheckError);
    expect(err).toMatchObject({ attempts: 4, bytes: 65 });
    expect(upstream.counts.get(HOUSE_URL)).toBe(4);
  });

  it('calls a Senate 301 missing, without following it', async () => {
    const upstream = fixtureServer({
      [SENATE_URL]: () =>
        new Response(senate301, {
          status: 301,
          headers: {
            location: 'https://www.senate.gov/legislative/roll-call-vote-not-available.htm',
            'content-type': 'text/html; charset=iso-8859-1',
          },
        }),
    });
    const res = await fetchSource(
      testDeps({ fetch: upstream.fetch }),
      fakeDb(),
      request({ url: SENATE_URL, check: checks.senate, redirect: 'manual' })
    );
    expect(res).toMatchObject({ status: 'missing', httpStatus: 301 });
    expect(res.bytes).toBeUndefined();
    expect(upstream.inits[0].redirect).toBe('manual');
    expect(upstream.total()).toBe(1);
  });

  it('accepts a real Senate vote', async () => {
    const url = 'https://www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_00001.xml';
    const upstream = fixtureServer({ [url]: () => xml(senate00001) });
    const res = await fetchSource(testDeps({ fetch: upstream.fetch }), fakeDb(), request({ url, check: checks.senate }));
    expect(res.status).toBe('ok');
  });

  it('answers a 304 to a conditional GET with not-modified, sending both validators', async () => {
    const upstream = fixtureServer({ [HOUSE_URL]: () => new Response(null, { status: 304 }) });
    const res = await fetchSource(
      testDeps({ fetch: upstream.fetch }),
      fakeDb(),
      request({ conditional: { etag: 'W/"abc"', lastModified: 'Tue, 08 Dec 2026 10:00:00 GMT' } })
    );
    expect(res).toMatchObject({ status: 'not-modified', httpStatus: 304 });
    const headers = new Headers(upstream.inits[0].headers);
    expect(headers.get('if-none-match')).toBe('W/"abc"');
    expect(headers.get('if-modified-since')).toBe('Tue, 08 Dec 2026 10:00:00 GMT');
  });

  it("doesn't take a 304 to an unconditional GET for not-modified", async () => {
    const upstream = fixtureServer({ [HOUSE_URL]: () => new Response(null, { status: 304 }) });
    await expect(fetchSource(testDeps({ fetch: upstream.fetch }), fakeDb(), request())).rejects.toBeInstanceOf(HttpError);
  });

  it("sends cache: 'no-store', the project's User-Agent and a per-attempt timeout of at least 30 s", async () => {
    // Spike S1: without no-store Cloudflare's subrequest cache answered repeat fetches; the govinfo hr listing took
    // up to 10.4 s to its first byte.
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const upstream = fixtureServer({ [HOUSE_URL]: () => xml(roll010) });
    await fetchSource(testDeps({ fetch: upstream.fetch }), fakeDb(), request({ retry: { timeoutMs: 1_000 } }));
    const [init] = upstream.inits;
    expect(init.cache).toBe('no-store');
    expect(new Headers(init.headers).get('user-agent')).toBe(USER_AGENT);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(ATTEMPT_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
    expect(timeout).toHaveBeenCalledTimes(1);
    expect(timeout.mock.calls[0][0]).toBeGreaterThanOrEqual(30_000);
  });

  it('sends a byte range', async () => {
    const upstream = fixtureServer({ [HOUSE_URL]: () => new Response(roll010.slice(0, 256), { status: 206 }) });
    const res = await fetchSource(testDeps({ fetch: upstream.fetch }), fakeDb(), request({ range: { start: 0, end: 255 } }));
    expect(res.status).toBe('ok');
    expect(new Headers(upstream.inits[0].headers).get('range')).toBe('bytes=0-255');
  });

  it.each([429, 503])('penalizes the bucket on %i, honouring Retry-After, then retries', async (status) => {
    const upstream = fixtureServer({
      [HOUSE_URL]: (_req, n) => (n === 1 ? new Response('slow down', { status, headers: { 'retry-after': '7' } }) : xml(roll010)),
    });
    const db = fakeDb();
    const res = await fetchSource(testDeps({ fetch: upstream.fetch }), db, request({ bucket: 'clerk.house.gov' }));
    expect(res.status).toBe('ok');
    const penalties = db.params.filter((_, i) => /SET blocked_until/.test(db.sql[i]));
    expect(penalties).toEqual([['clerk.house.gov', 7_000]]);
  });

  it('retries a 500 without penalizing the bucket', async () => {
    const upstream = fixtureServer({ [HOUSE_URL]: (_req, n) => (n === 1 ? new Response('oops', { status: 500 }) : xml(roll010)) });
    const db = fakeDb();
    expect((await fetchSource(testDeps({ fetch: upstream.fetch }), db, request({ bucket: 'clerk.house.gov' }))).status).toBe('ok');
    expect(db.sql.filter((s) => /SET blocked_until/.test(s))).toEqual([]);
  });

  it('takes a token before every attempt', async () => {
    const upstream = fixtureServer({ [HOUSE_URL]: (_req, n) => xml(n <= 2 ? roll999 : roll010) });
    const db = fakeDb();
    await fetchSource(testDeps({ fetch: upstream.fetch }), db, request({ bucket: 'clerk.house.gov' }));
    expect(db.sql.filter((s) => /RETURNING tokens/.test(s))).toHaveLength(3);
  });

  it("doesn't retry a 404, whatever the content check says", async () => {
    const upstream = fixtureServer({ [HOUSE_URL]: () => new Response('<html>not found</html>', { status: 404 }) });
    const err = await fetchSource(testDeps({ fetch: upstream.fetch }), fakeDb(), request()).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 404, transient: false });
    expect(upstream.total()).toBe(1);
  });

  it('retries a network failure, logging an attempt with no status', async () => {
    let n = 0;
    const flaky = (async () => {
      if (++n === 1) throw new TypeError('Network connection lost.');
      return xml(roll010);
    }) as typeof fetch;
    const db = fakeDb();
    expect((await fetchSource(testDeps({ fetch: flaky }), db, request())).status).toBe('ok');
    const logged = db.params.filter((_, i) => db.sql[i].includes('INSERT INTO ops.fetch_log'));
    expect(logged.map((p) => p[4])).toEqual([null, 200]);
  });

  it('throws with INGEST_OFFLINE set, before any request', async () => {
    const upstream = fixtureServer({ [HOUSE_URL]: () => xml(roll010) });
    const deps = testDeps({ env: withEnv({ INGEST_OFFLINE: '1' }), fetch: upstream.fetch });
    const db = fakeDb();
    await expect(fetchSource(deps, db, request())).rejects.toBeInstanceOf(OfflineError);
    expect(upstream.total()).toBe(0);
    expect(db.sql).toEqual([]);
  });
});

describe('content checks', () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const res = (body: string | Uint8Array, status = 200) => ({
    status,
    headers: new Headers(),
    bytes: typeof body === 'string' ? bytes(body) : body,
  });

  it('house: the real roll and its first 256 bytes pass; the 65-byte body and HTML are retried', () => {
    expect(checks.house(res(roll010))).toBe('ok');
    expect(checks.house(res(roll010.slice(0, 256)))).toBe('ok');
    expect(checks.house(res(roll999))).toBe('retry');
    expect(checks.house(res('<html><body>maintenance</body></html>'))).toBe('retry');
  });

  it('senate: 301 is missing, XML is ok, an HTML challenge page is retried', () => {
    expect(checks.senate(res(senate301, 301))).toBe('missing');
    expect(checks.senate(res(senate00001))).toBe('ok');
    expect(checks.senate(res('<!DOCTYPE html><html>challenge</html>'))).toBe('retry');
  });

  it('json: must parse (a truncated body is retried)', () => {
    expect(checks.json(res('[{"id":{"bioguide":"C000127"}}]'))).toBe('ok');
    expect(checks.json(res('[{"id":{"bioguide":"C000127"}'))).toBe('retry');
    expect(checks.json(res('<html>'))).toBe('retry');
  });

  it('json: above the parse limit, the outer pair must match', () => {
    const big = '[' + '"x",'.repeat(JSON_PARSE_MAX_BYTES / 4) + '"x"]';
    expect(big.length).toBeGreaterThan(JSON_PARSE_MAX_BYTES);
    expect(checks.json(res(big))).toBe('ok');
    expect(checks.json(res(big.slice(0, -1)))).toBe('retry');
  });

  it('zip: starts with PK', () => {
    expect(checks.zip(res(new Uint8Array([0x50, 0x4b, 0x03, 0x04])))).toBe('ok');
    expect(checks.zip(res('<html>'))).toBe('retry');
  });
});

describe.skipIf(!DB_TESTS)('fetchSource against Postgres', () => {
  // `slow` refills so slowly that a token count is exact; `fast` refills at once, so a block is all that delays it.
  const slow = itName('bucket-slow');
  const fast = itName('bucket-fast');
  const kind = itName('fetch');

  beforeAll(async () => {
    const c = await connect();
    try {
      await c.query(
        `INSERT INTO ops.rate_limit_buckets (bucket_key, capacity, refill_per_sec, tokens)
         VALUES ($1, 10, 0.001, 10), ($2, 2, 100, 2)`,
        [slow, fast]
      );
    } finally {
      await endClient(c);
    }
  });

  afterAll(async () => {
    const c = await connect();
    try {
      await c.query('DELETE FROM ops.fetch_log WHERE kind = $1', [kind]);
      await c.query('DELETE FROM ops.rate_limit_buckets WHERE bucket_key = ANY($1)', [[slow, fast]]);
    } finally {
      await endClient(c);
    }
  });

  it('writes one ops.fetch_log row per attempt and takes a token for each', async () => {
    const runId = crypto.randomUUID();
    const upstream = fixtureServer({ [HOUSE_URL]: (_req, n) => xml(n === 1 ? roll999 : roll010) });
    const c = await connect();
    try {
      const res = await fetchSource(
        testDeps({ fetch: upstream.fetch }),
        c,
        request({ bucket: slow, kind, runId, naturalKey: 'k1' })
      );
      expect(res.status).toBe('ok');
      const { rows } = await c.query(
        `SELECT run_id, natural_key, url, status, bytes::int, length(sha256) AS sha_len, ms >= 0 AS timed
           FROM ops.fetch_log WHERE kind = $1 AND natural_key = 'k1' ORDER BY id`,
        [kind]
      );
      expect(rows).toEqual([
        { run_id: runId, natural_key: 'k1', url: HOUSE_URL, status: 200, bytes: 65, sha_len: 64, timed: true },
        { run_id: runId, natural_key: 'k1', url: HOUSE_URL, status: 200, bytes: ROLL010_BYTES, sha_len: 64, timed: true },
      ]);
      const { rows: [bucket] } = await c.query(
        'SELECT floor(tokens)::int AS tokens FROM ops.rate_limit_buckets WHERE bucket_key = $1',
        [slow]
      );
      expect(bucket).toEqual({ tokens: 8 });
    } finally {
      await endClient(c);
    }
  });

  it('blocks the bucket for every lane on a 503, for the Retry-After', async () => {
    const upstream = fixtureServer({
      [HOUSE_URL]: (_req, n) => (n === 1 ? new Response('', { status: 503, headers: { 'retry-after': '1' } }) : xml(roll010)),
    });
    const c = await connect();
    try {
      const started = Date.now();
      const res = await fetchSource(testDeps({ fetch: upstream.fetch }), c, request({ bucket: fast, kind, naturalKey: 'k2' }));
      expect(res.status).toBe('ok');
      // The retry's token waited out the shared block (the sleep itself is stubbed).
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      const { rows } = await c.query(
        `SELECT status, bytes::int FROM ops.fetch_log WHERE kind = $1 AND natural_key = 'k2' ORDER BY id`,
        [kind]
      );
      expect(rows).toEqual([{ status: 503, bytes: 0 }, { status: 200, bytes: ROLL010_BYTES }]);
      const { rows: [bucket] } = await c.query(
        'SELECT blocked_until IS NOT NULL AS blocked FROM ops.rate_limit_buckets WHERE bucket_key = $1',
        [fast]
      );
      expect(bucket).toEqual({ blocked: true });
    } finally {
      await endClient(c);
    }
  });
});
