import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  fetchWithRetry,
  fetchJson,
  retryAfterMs,
  backoffMs,
  HttpError,
} from '../fetch-with-retry';

// The limiter is injected (the Worker passes one backed by its per-invocation client), never imported.
const mockConsumeToken = vi.fn();
const mockPenalizeBucket = vi.fn();
const limiter = {
  take: (key: string) => mockConsumeToken(key),
  penalize: (key: string, ms: number) => mockPenalizeBucket(key, ms),
};

/** Minimal Response stand-in; only the bits the client touches. */
function res(
  status: number,
  body = '',
  headers: Record<string, string> = {}
): Response {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => lower[k.toLowerCase()] ?? null },
    text: async () => body,
    json: async () => JSON.parse(body || '{}'),
  } as unknown as Response;
}

const noSleep = async () => {};

describe('fetchWithRetry', () => {
  beforeEach(() => {
    mockConsumeToken.mockReset().mockResolvedValue(undefined);
    mockPenalizeBucket.mockReset().mockResolvedValue(undefined);
  });

  it('bounds every attempt with an AbortSignal (there were zero timeouts before)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(res(200, '{}'));

    await fetchWithRetry('https://api.example.gov/x', { fetchImpl, sleep: noSleep });

    const init = fetchImpl.mock.calls[0][1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('retries a 503 and returns the eventual success', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(503, 'upstream down'))
      .mockResolvedValueOnce(res(200, '{"ok":true}'));

    const out = await fetchWithRetry('https://api.example.gov/x', {
      fetchImpl,
      sleep: noSleep,
    });

    expect(out.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does NOT retry a 404 — retrying wastes the rate-limit budget', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(res(404, 'no such bill'));

    await expect(
      fetchWithRetry('https://api.example.gov/x', { fetchImpl, sleep: noSleep })
    ).rejects.toBeInstanceOf(HttpError);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('honours Retry-After on a 429 instead of its own backoff', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(429, 'slow down', { 'Retry-After': '7' }))
      .mockResolvedValueOnce(res(200, '{}'));
    const sleep = vi.fn().mockResolvedValue(undefined);

    await fetchWithRetry('https://api.example.gov/x', { fetchImpl, sleep });

    expect(sleep).toHaveBeenCalledWith(7000);
  });

  it('consumes a rate-limit token on every attempt, retries included', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(500, 'boom'))
      .mockResolvedValueOnce(res(500, 'boom'))
      .mockResolvedValueOnce(res(200, '{}'));

    await fetchWithRetry('https://api.example.gov/x', {
      fetchImpl,
      sleep: noSleep,
      bucketKey: 'congress.gov',
      limiter,
    });

    // A retry storm that bypasses the budget turns one 429 into a ban.
    expect(mockConsumeToken).toHaveBeenCalledTimes(3);
    expect(mockConsumeToken).toHaveBeenCalledWith('congress.gov');
  });

  it('retries network errors and timeouts', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))
      .mockResolvedValueOnce(res(200, '{}'));

    const out = await fetchWithRetry('https://api.example.gov/x', {
      fetchImpl,
      sleep: noSleep,
    });

    expect(out.status).toBe(200);
  });

  it('gives up after maxAttempts and reports the count', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(res(503, 'still down'));

    const err = await fetchWithRetry('https://api.example.gov/x', {
      fetchImpl,
      sleep: noSleep,
      maxAttempts: 3,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).attempts).toBe(3);
    expect((err as HttpError).transient).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('never leaks an api_key into the error message', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(res(403, 'forbidden'));

    const err = await fetchWithRetry(
      'https://api.congress.gov/v3/bill?api_key=SUPERSECRETVALUE&format=json',
      { fetchImpl, sleep: noSleep }
    ).catch((e) => e);

    expect(err.message).not.toContain('SUPERSECRETVALUE');
    expect(err.message).toContain('REDACTED');
  });

  it('keeps no key in the HttpError url field either, so logging the error object leaks nothing', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(res(403, 'forbidden'));

    const err = await fetchWithRetry(
      'https://api.congress.gov/v3/bill?API_KEY=SECRET1&format=json&ApiKey=SECRET2&Key=SECRET3',
      { fetchImpl, sleep: noSleep }
    ).catch((e) => e);

    expect(err).toBeInstanceOf(HttpError);
    expect(err.url).not.toMatch(/SECRET/);
    expect(err.url).toBe(
      'https://api.congress.gov/v3/bill?API_KEY=REDACTED&format=json&ApiKey=REDACTED&Key=REDACTED'
    );
    expect(JSON.stringify(err)).not.toMatch(/SECRET/);
    expect(err.message).not.toMatch(/SECRET/);
    // The request itself still went out with the real key.
    expect(fetchImpl.mock.calls[0][0]).toContain('API_KEY=SECRET1');
  });

  it('redacts a key whatever its case in every log event', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(503, 'down'))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(res(200, '{}'));

    await fetchWithRetry('https://api.open.fec.gov/v1/x?Api_Key=SECRETVALUE&page=2', {
      fetchImpl,
      sleep: noSleep,
      log,
    });

    const logged = JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls]);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(logged).not.toContain('SECRETVALUE');
    expect(logged).toContain('Api_Key=REDACTED&page=2');
  });

  it('redacts an HttpError built directly, and a URL it cannot parse', () => {
    expect(new HttpError(500, 'https://x.gov/a?apikey=S1&apikey=S2&q=1', '', 1).url).toBe(
      'https://x.gov/a?apikey=REDACTED&apikey=REDACTED&q=1'
    );
    const unparsable = new HttpError(500, '/relative/path?KEY=S3&q=1', '', 1);
    expect(unparsable.url).toBe('/relative/path?KEY=REDACTED&q=1');
    expect(unparsable.message).not.toContain('S3');
  });

  it('exports redactUrl from the ledger barrel, for callers that store a URL', async () => {
    const { redactUrl } = await import('../index');
    expect(redactUrl('https://api.open.fec.gov/v1/committees/?api_key=S4&cycle=2026')).toBe(
      'https://api.open.fec.gov/v1/committees/?api_key=REDACTED&cycle=2026'
    );
  });

  it('leaves a URL without a key alone', () => {
    const url = 'https://clerk.house.gov/evs/2025/roll001.xml?a=b%20c&monkey=1';
    expect(new HttpError(404, url, '', 1).url).toBe(url);
  });

  it('penalises the SHARED bucket on a 429, not just its own sleep', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(429, 'slow down', { 'Retry-After': '5' }))
      .mockResolvedValueOnce(res(200, '{}'));

    await fetchWithRetry('https://api.example.gov/x', {
      fetchImpl,
      sleep: noSleep,
      bucketKey: 'congress.gov',
      limiter,
    });

    // Without this, every OTHER worker keeps issuing at full rate through the
    // exact window the upstream asked us to stop.
    expect(mockPenalizeBucket).toHaveBeenCalledWith('congress.gov', 5000);
  });

  it('does not penalise the bucket on a plain 503', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(res(503, 'down'))
      .mockResolvedValueOnce(res(200, '{}'));

    await fetchWithRetry('https://api.example.gov/x', {
      fetchImpl,
      sleep: noSleep,
      bucketKey: 'congress.gov',
      limiter,
    });

    expect(mockPenalizeBucket).not.toHaveBeenCalled();
  });

  it('composes a caller-supplied AbortSignal instead of discarding it', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn().mockResolvedValue(res(200, '{}'));

    await fetchWithRetry('https://api.example.gov/x', {
      fetchImpl,
      sleep: noSleep,
      init: { signal: controller.signal },
    });

    const passed = fetchImpl.mock.calls[0][1].signal as AbortSignal;
    expect(passed).toBeInstanceOf(AbortSignal);
    expect(passed.aborted).toBe(false);
    // Aborting the caller's controller must abort the composed signal.
    controller.abort();
    expect(passed.aborted).toBe(true);
  });

  it('stops retrying rather than exceeding the total budget and outliving its lease', async () => {
    // Three honoured 120s Retry-Afters would run 6 minutes against a 300s
    // lease, so the reaper would hand the item to another worker mid-flight.
    const fetchImpl = vi.fn().mockResolvedValue(res(429, 'slow', { 'Retry-After': '120' }));

    const err = await fetchWithRetry('https://api.example.gov/x', {
      fetchImpl,
      sleep: noSleep,
      maxAttempts: 5,
      maxTotalMs: 100_000, // shorter than one honoured Retry-After
    }).catch((e) => e);

    expect(err).toBeInstanceOf(HttpError);
    expect(fetchImpl).toHaveBeenCalledTimes(1); // never started an unfinishable wait
  });

  it('takes no token when no bucket is named', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(res(200, '{}'));
    await fetchWithRetry('https://api.example.gov/x', { fetchImpl, sleep: noSleep, limiter });
    expect(mockConsumeToken).not.toHaveBeenCalled();
  });

  it('refuses a bucketKey without a limiter rather than silently not rate limiting', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(res(200, '{}'));
    await expect(
      fetchWithRetry('https://api.example.gov/x', { fetchImpl, sleep: noSleep, bucketKey: 'congress.gov' })
    ).rejects.toThrow(/limiter/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fetchJson parses the body', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(res(200, '{"bills":[1,2]}'));
    await expect(
      fetchJson<{ bills: number[] }>('https://api.example.gov/x', { fetchImpl, sleep: noSleep })
    ).resolves.toEqual({ bills: [1, 2] });
  });
});

describe('fetchWithRetry without fetchImpl', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('calls globalThis.fetch as it is at call time', async () => {
    // A Worker installs nothing at module load; a test runtime may swap the global after import.
    const globalFetch = vi.fn().mockResolvedValue(res(200, '{}'));
    vi.stubGlobal('fetch', globalFetch);

    const out = await fetchWithRetry('https://api.example.gov/x', { sleep: noSleep });

    expect(out.status).toBe(200);
    expect(globalFetch).toHaveBeenCalledTimes(1);
    expect(globalFetch.mock.calls[0][0]).toBe('https://api.example.gov/x');
  });
});

describe('retryAfterMs', () => {
  it('parses delta-seconds', () => {
    expect(retryAfterMs(res(429, '', { 'Retry-After': '30' }))).toBe(30_000);
  });

  it('parses the HTTP-date form', () => {
    const future = new Date(Date.now() + 20_000).toUTCString();
    const ms = retryAfterMs(res(429, '', { 'Retry-After': future }));
    expect(ms).toBeGreaterThan(15_000);
    expect(ms).toBeLessThanOrEqual(21_000);
  });

  it('caps at 120s — deliberately under the 300s default work-item lease', () => {
    // A longer honoured wait would outlive the lease, letting the reaper hand
    // the item to another worker while this one is still waiting.
    expect(retryAfterMs(res(429, '', { 'Retry-After': '86400' }))).toBe(120_000);
  });

  it('returns null when absent or unparseable', () => {
    expect(retryAfterMs(res(429))).toBeNull();
    expect(retryAfterMs(res(429, '', { 'Retry-After': 'soon-ish' }))).toBeNull();
  });

  it('never returns negative for a past date', () => {
    const past = new Date(Date.now() - 60_000).toUTCString();
    expect(retryAfterMs(res(429, '', { 'Retry-After': past }))).toBe(0);
  });
});

describe('backoffMs', () => {
  it('grows exponentially and stays within the ceiling', () => {
    for (let attempt = 1; attempt <= 8; attempt++) {
      for (let i = 0; i < 50; i++) {
        const ms = backoffMs(attempt, 500, 60_000);
        expect(ms).toBeGreaterThanOrEqual(0);
        expect(ms).toBeLessThanOrEqual(Math.min(60_000, 500 * 2 ** (attempt - 1)));
      }
    }
  });

  it('uses full jitter — many simultaneous failures must not retry in lockstep', () => {
    const samples = new Set(Array.from({ length: 200 }, () => backoffMs(6, 500, 60_000)));
    expect(samples.size).toBeGreaterThan(50);
  });
});
