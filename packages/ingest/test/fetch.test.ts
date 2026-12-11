import { HttpError, RateLimitTimeoutError } from '@democracy-watch/shared/ledger';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ATTEMPT_TIMEOUT_MS,
  checks,
  ContentCheckError,
  fetchSource,
  FetchNetworkError,
  JSON_PARSE_MAX_BYTES,
  MAX_BODY_BYTES,
  OfflineError,
  RangeNotHonouredError,
  ResponseTooLargeError,
  USER_AGENT,
  type FetchSourceRequest,
} from '../src/fetch';
// Real captures (2026-12-09). roll999 is what the Clerk answers for a roll that doesn't exist: HTTP 200,
// application/xml, 65 bytes. vote_119_2_09999 is the Senate's 301 body for a vote that doesn't exist; its Location
// was https://www.senate.gov/legislative/roll-call-vote-not-available.htm.
import roll010 from './fixtures/clerk.house.gov/evs/2025/roll010.xml?raw';
import roll999 from './fixtures/clerk.house.gov/evs/2025/roll999.xml?raw';
// Captured 2026-12-11 with `Range: bytes=0-255`: a missing roll numbered 1000 or above is HTTP 404, text/html, the
// whole 91,945-byte page (the Range is ignored).
import roll1023 from './fixtures/clerk.house.gov/evs/2023/roll1023.xml?raw';
import senate00001 from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_00001.xml?raw';
import senate301 from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_09999.xml?raw';
import { connect, DB_TESTS, endClient, fakeDb, fixtureServer, itName, recordingLogger, testDeps, withEnv } from './helpers';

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

  it("fetches with the Senate check with redirect 'manual' by default, so a 301 is missing, never followed", async () => {
    const upstream = fixtureServer({
      [SENATE_URL]: (req) =>
        req.redirect === 'manual'
          ? new Response(senate301, { status: 301, headers: { location: 'https://www.senate.gov/legislative/roll-call-vote-not-available.htm' } })
          : new Response('<!DOCTYPE html><html>Roll call vote not available</html>', { status: 200 }),
    });
    const res = await fetchSource(
      testDeps({ fetch: upstream.fetch }),
      fakeDb(),
      request({ url: SENATE_URL, check: checks.senate }) // no redirect option
    );
    expect(res).toMatchObject({ status: 'missing', httpStatus: 301 });
    expect(upstream.inits[0].redirect).toBe('manual');
    expect(upstream.total()).toBe(1);
  });

  it("refuses redirect: 'follow' with a check that needs 'manual', before any request", async () => {
    const upstream = fixtureServer({ [SENATE_URL]: () => xml(senate00001) });
    const db = fakeDb();
    await expect(
      fetchSource(testDeps({ fetch: upstream.fetch }), db, request({ url: SENATE_URL, check: checks.senate, redirect: 'follow' }))
    ).rejects.toBeInstanceOf(TypeError);
    expect(upstream.total()).toBe(0);
    expect(db.sql).toEqual([]);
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

describe('fetchSource bounds what it buffers', () => {
  /** A body of `chunks` 1 KiB chunks of 'A' (see chunkedBody). */
  const countedBody = (chunks: number) => chunkedBody(new Uint8Array(chunks * 1024).fill(0x41));
  const fetchLogRows = (db: ReturnType<typeof fakeDb>) =>
    db.params.filter((_, i) => db.sql[i].includes('INSERT INTO ops.fetch_log'));

  it('defaults maxBytes to 64 MiB', () => {
    expect(MAX_BODY_BYTES).toBe(64 * 1024 * 1024);
  });

  it('aborts a streamed body once it passes maxBytes, without reading the rest or retrying', async () => {
    const { stream, seen } = countedBody(64);
    const upstream = fixtureServer({ [HOUSE_URL]: () => new Response(stream, { status: 200 }) });
    const db = fakeDb();
    const err = await fetchSource(testDeps({ fetch: upstream.fetch }), db, request({ maxBytes: 4096 })).catch((e) => e);
    expect(err).toBeInstanceOf(ResponseTooLargeError);
    expect(err.message).toContain('4096');
    expect(seen.pulled).toBeLessThanOrEqual(6);
    expect(seen.cancelled).toBe(true);
    expect(upstream.total()).toBe(1);
    expect(fetchLogRows(db).map((p) => [p[4], p[6]])).toEqual([[200, null]]);
  });

  it('rejects a Content-Length above maxBytes before reading the body', async () => {
    const { stream, seen } = countedBody(64);
    const upstream = fixtureServer({
      [HOUSE_URL]: () => new Response(stream, { status: 200, headers: { 'content-length': String(64 * 1024) } }),
    });
    const err = await fetchSource(testDeps({ fetch: upstream.fetch }), fakeDb(), request({ maxBytes: 4096 })).catch((e) => e);
    expect(err).toBeInstanceOf(ResponseTooLargeError);
    expect(seen.pulled).toBeLessThanOrEqual(1); // a stream may pre-pull one chunk; it is never read
    expect(upstream.total()).toBe(1);
  });

  it('applies the 64 MiB default to a Content-Length when the caller sets no maxBytes', async () => {
    const { stream } = countedBody(1);
    const upstream = fixtureServer({
      [HOUSE_URL]: () => new Response(stream, { status: 200, headers: { 'content-length': String(MAX_BODY_BYTES + 1) } }),
    });
    const err = await fetchSource(testDeps({ fetch: upstream.fetch }), fakeDb(), request()).catch((e) => e);
    expect(err).toBeInstanceOf(ResponseTooLargeError);
  });

  it('still accepts a body of exactly maxBytes', async () => {
    const { stream } = countedBody(4);
    const url = 'https://www.fec.gov/files/bulk-downloads/2026/cn26.zip';
    const upstream = fixtureServer({ [url]: () => new Response(stream, { status: 200 }) });
    const zipish: FetchSourceRequest['check'] = () => 'ok';
    const res = await fetchSource(testDeps({ fetch: upstream.fetch }), fakeDb(), request({ url, check: zipish, maxBytes: 4096 }));
    expect(res.bytes?.byteLength).toBe(4096);
  });

  /** `bytes` in 1 KiB chunks, pulled on demand, recording how many were pulled and whether it was cancelled. */
  function chunkedBody(bytes: Uint8Array) {
    const seen = { pulled: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const start = seen.pulled * 1024;
        if (start >= bytes.byteLength) return controller.close();
        seen.pulled++;
        controller.enqueue(bytes.slice(start, start + 1024));
      },
      cancel() {
        seen.cancelled = true;
      },
    });
    return { stream, seen };
  }
  const ROLL1023 = new TextEncoder().encode(roll1023);

  it.each([
    ['with', { 'content-length': String(ROLL1023.byteLength) }],
    ['without', {}],
  ])(
    "truncates a non-2xx body past maxBytes instead of refusing it: the Clerk's 91,945-byte 404 (%s a Content-Length) is a probe miss",
    async (_label, lengthHeader) => {
      expect(ROLL1023.byteLength).toBe(91_945);
      const url = 'https://clerk.house.gov/evs/2023/roll1023.xml';
      const { stream, seen } = chunkedBody(ROLL1023);
      // The Clerk ignores the Range on this 404 and sends the whole page.
      const upstream = fixtureServer({
        [url]: () => new Response(stream, { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', ...lengthHeader } }),
      });
      const db = fakeDb();
      const res = await fetchSource(
        testDeps({ fetch: upstream.fetch }),
        db,
        request({ url, range: { start: 0, end: 255 }, maxBytes: 4096, check: checks.houseProbe })
      );
      expect(res).toMatchObject({ status: 'missing', httpStatus: 404 });
      // Read up to maxBytes (a stream may pre-pull one chunk), then cancelled: the rest is never downloaded.
      expect(seen.pulled).toBeLessThanOrEqual(5);
      expect(seen.cancelled).toBe(true);
      expect(upstream.total()).toBe(1);
      expect(fetchLogRows(db).map((p) => [p[4], p[6]])).toEqual([[404, 4096]]);
    }
  );

  it('a non-2xx past maxBytes that the check does not call missing is still an HttpError quoting its head, never ResponseTooLargeError', async () => {
    const { stream, seen } = chunkedBody(ROLL1023);
    const upstream = fixtureServer({
      [HOUSE_URL]: () => new Response(stream, { status: 403, headers: { 'content-length': String(ROLL1023.byteLength) } }),
    });
    const db = fakeDb();
    const err = await fetchSource(testDeps({ fetch: upstream.fetch }), db, request({ maxBytes: 4096 })).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 403, transient: false, body: roll1023.slice(0, 300) });
    expect(seen.cancelled).toBe(true);
    expect(upstream.total()).toBe(1);
    expect(fetchLogRows(db).map((p) => [p[4], p[6]])).toEqual([[403, 4096]]);
  });

  it('a retryable status past maxBytes is retried like any other, not refused', async () => {
    const upstream = fixtureServer({
      [HOUSE_URL]: (_req, n) => (n === 1 ? new Response(chunkedBody(ROLL1023).stream, { status: 503 }) : xml(roll010.slice(0, 256))),
    });
    const db = fakeDb();
    const res = await fetchSource(testDeps({ fetch: upstream.fetch }), db, request({ maxBytes: 4096 }));
    expect(res.status).toBe('ok');
    expect(upstream.total()).toBe(2);
    expect(fetchLogRows(db).map((p) => [p[4], p[6]])).toEqual([[503, 4096], [200, 256]]);
  });

  it('rejects a 200 to a Range request (the whole file) instead of buffering it, and never retries', async () => {
    const { stream, seen } = countedBody(64);
    const upstream = fixtureServer({ [HOUSE_URL]: () => new Response(stream, { status: 200 }) });
    const db = fakeDb();
    const err = await fetchSource(testDeps({ fetch: upstream.fetch }), db, request({ range: { start: 0, end: 255 } })).catch(
      (e) => e
    );
    expect(err).toBeInstanceOf(RangeNotHonouredError);
    expect(seen.pulled).toBeLessThanOrEqual(1);
    expect(upstream.total()).toBe(1);
    expect(fetchLogRows(db).map((p) => [p[4], p[6]])).toEqual([[200, null]]);
  });
});

describe('fetchSource keeps token waits inside its retry budget', () => {
  /** A bucket that is blocked for `blockedMs` on the first token request and granted on the second. */
  const blockedOnce = (blockedMs: number) => {
    let asks = 0;
    return fakeDb((text) => {
      if (/RETURNING tokens/.test(text)) return ++asks === 1 ? [] : [{ tokens: '1' }];
      if (/AS deficit/.test(text)) return [{ deficit: '0', refill_per_sec: '1', capacity: '10', blocked_ms: String(blockedMs) }];
      return [];
    });
  };

  it('gives up on a token wait longer than the remaining budget, without sleeping or fetching', async () => {
    const upstream = fixtureServer({ [HOUSE_URL]: () => xml(roll010) });
    const sleeps: number[] = [];
    const sleep = async (ms: number) => void sleeps.push(ms);
    const err = await fetchSource(
      testDeps({ fetch: upstream.fetch }),
      blockedOnce(5_000),
      request({ bucket: 'clerk.house.gov', retry: { sleep, maxTotalMs: 1_000 } })
    ).catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitTimeoutError);
    expect(sleeps).toEqual([]);
    expect(upstream.total()).toBe(0);
  });

  it('waits for a token through the injected sleep', async () => {
    const upstream = fixtureServer({ [HOUSE_URL]: () => xml(roll010) });
    const sleeps: number[] = [];
    const sleep = async (ms: number) => void sleeps.push(ms);
    const res = await fetchSource(
      testDeps({ fetch: upstream.fetch }),
      blockedOnce(200),
      request({ bucket: 'clerk.house.gov', retry: { sleep } })
    );
    expect(res.status).toBe('ok');
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(200);
    expect(sleeps[0]).toBeLessThan(250);
  });
});

describe('fetchSource keeps API keys out of the database and errors', () => {
  // OpenFEC (Task 20) and the Congress.gov cross-check (Task 12) take api_key in the query string.
  const KEYED = 'https://api.open.fec.gov/v1/committees/?designation=D&cycle=2026&api_key=SUPERSECRETVALUE';
  const REDACTED = 'https://api.open.fec.gov/v1/committees/?designation=D&cycle=2026&api_key=REDACTED';
  const fetchLogRows = (db: ReturnType<typeof fakeDb>) =>
    db.params.filter((_, i) => db.sql[i].includes('INSERT INTO ops.fetch_log'));

  it('sends the key upstream but writes the redacted URL to ops.fetch_log', async () => {
    const upstream = fixtureServer({ [KEYED]: () => new Response('{"results":[]}', { status: 200 }) });
    const db = fakeDb();
    const res = await fetchSource(testDeps({ fetch: upstream.fetch }), db, request({ url: KEYED, check: checks.json }));
    expect(res.status).toBe('ok');
    expect(upstream.counts.get(KEYED)).toBe(1);
    expect(fetchLogRows(db).map((p) => p[3])).toEqual([REDACTED]);
    expect(JSON.stringify(db.params)).not.toContain('SUPERSECRETVALUE');
  });

  it('never puts the key in a ContentCheckError, its log lines or fetch_log', async () => {
    const upstream = fixtureServer({ [KEYED]: () => new Response('<html>challenge</html>', { status: 200 }) });
    const db = fakeDb();
    const log = recordingLogger();
    const err = await fetchSource(testDeps({ fetch: upstream.fetch, log }), db, request({ url: KEYED, check: checks.json })).catch((e) => e);
    expect(err).toBeInstanceOf(ContentCheckError);
    expect(err.url).toBe(REDACTED);
    expect(err.message).toContain(REDACTED);
    expect(err.message).not.toContain('SUPERSECRETVALUE');
    expect(fetchLogRows(db)).toHaveLength(4);
    expect(JSON.stringify(db.params)).not.toContain('SUPERSECRETVALUE');
    expect(JSON.stringify(log.lines)).not.toContain('SUPERSECRETVALUE');
  });

  it('wraps an exhausted network failure in an error carrying only its class and the redacted URL', async () => {
    let n = 0;
    const down = (async () => {
      n++;
      throw new TypeError(`connect failed for ${KEYED} via 10.0.0.7`);
    }) as typeof fetch;
    const log = recordingLogger();
    const err = await fetchSource(testDeps({ fetch: down, log }), fakeDb(), request({ url: KEYED, check: checks.json })).catch((e) => e);
    expect(n).toBe(4);
    expect(err).toBeInstanceOf(FetchNetworkError);
    expect(err.message).toContain(REDACTED);
    expect(err.message).toContain('TypeError');
    expect(err.message).not.toContain('SUPERSECRETVALUE');
    expect(err.message).not.toContain('10.0.0.7');
    expect(err).toMatchObject({ attempts: 4, errorClass: 'TypeError' });
    expect(JSON.stringify(log.lines)).not.toContain('SUPERSECRETVALUE');
  });

  it('never puts the key in an OfflineError', async () => {
    const deps = testDeps({ env: withEnv({ INGEST_OFFLINE: '1' }) });
    const err = await fetchSource(deps, fakeDb(), request({ url: KEYED, check: checks.json })).catch((e) => e);
    expect(err).toBeInstanceOf(OfflineError);
    expect(err.message).toContain(REDACTED);
    expect(err.message).not.toContain('SUPERSECRETVALUE');
  });

  it("sends a caller's headers (OpenFEC's X-Api-Key), without letting them replace the User-Agent", async () => {
    const url = 'https://api.open.fec.gov/v1/committees/?designation=D&cycle=2026';
    const upstream = fixtureServer({ [url]: () => new Response('{"results":[]}', { status: 200 }) });
    const db = fakeDb();
    await fetchSource(
      testDeps({ fetch: upstream.fetch }),
      db,
      request({ url, check: checks.json, headers: { 'X-Api-Key': 'SUPERSECRETVALUE', 'User-Agent': 'someone-else' } })
    );
    const sent = new Headers(upstream.inits[0].headers);
    expect(sent.get('x-api-key')).toBe('SUPERSECRETVALUE');
    expect(sent.get('user-agent')).toBe(USER_AGENT);
    expect(JSON.stringify(db.params)).not.toContain('SUPERSECRETVALUE');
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

  it('houseProbe: a roll (or its first 256 bytes) exists; the 65-byte body and a 404 are missing; HTML is retried', () => {
    expect(checks.houseProbe(res(roll010.slice(0, 256), 206))).toBe('ok');
    expect(checks.houseProbe(res(roll999, 206))).toBe('missing');
    // Rolls numbered 1000 and above: the Clerk's 404 HTML page, whole or as fetchSource truncates it.
    expect(checks.houseProbe(res(roll1023, 404))).toBe('missing');
    expect(checks.houseProbe(res(bytes(roll1023).subarray(0, 4096), 404))).toBe('missing');
    expect(checks.houseProbe(res('<html><body>maintenance</body></html>', 206))).toBe('retry');
    expect(checks.houseProbe(res('', 206))).toBe('retry');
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

  it('a leading UTF-8 BOM does not hide the XML declaration', () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    const body = new Uint8Array([...bom, ...bytes(roll010)]);
    expect(checks.house(res(body))).toBe('ok');
    expect(checks.senate(res(new Uint8Array([...bom, ...bytes(senate00001)])))).toBe('ok');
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

  it('stores the redacted URL in ops.fetch_log, never an api_key', async () => {
    const keyed = 'https://api.open.fec.gov/v1/committees/?designation=D&cycle=2026&api_key=SUPERSECRETVALUE';
    const upstream = fixtureServer({ [keyed]: () => new Response('{"results":[]}', { status: 200 }) });
    const c = await connect();
    try {
      await fetchSource(testDeps({ fetch: upstream.fetch }), c, request({ url: keyed, check: checks.json, kind, naturalKey: 'k3' }));
      const { rows } = await c.query(`SELECT url FROM ops.fetch_log WHERE kind = $1 AND natural_key = 'k3'`, [kind]);
      expect(rows).toEqual([{ url: 'https://api.open.fec.gov/v1/committees/?designation=D&cycle=2026&api_key=REDACTED' }]);
    } finally {
      await endClient(c);
    }
  });

  it('blocks the bucket for every lane on a 503, for the Retry-After', async () => {
    const upstream = fixtureServer({
      [HOUSE_URL]: (_req, n) => (n === 1 ? new Response('', { status: 503, headers: { 'retry-after': '1' } }) : xml(roll010)),
    });
    // The first sleep is the Retry-After backoff, stubbed; later ones are the token wait, slept for real.
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
      if (sleeps.length > 1) await new Promise((r) => setTimeout(r, ms));
    };
    const c = await connect();
    try {
      const started = Date.now();
      const res = await fetchSource(
        testDeps({ fetch: upstream.fetch }),
        c,
        request({ bucket: fast, kind, naturalKey: 'k2', retry: { sleep } })
      );
      expect(res.status).toBe('ok');
      // The retry's token waited out the shared block.
      expect(sleeps[0]).toBe(1_000);
      expect(sleeps.length).toBeGreaterThanOrEqual(2);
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
