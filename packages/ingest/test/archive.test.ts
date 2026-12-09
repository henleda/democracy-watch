import { env } from 'cloudflare:test';
import { afterAll, describe, expect, it } from 'vitest';
import {
  archiveBytes,
  guardRaw,
  OfflineWriteError,
  rawKey,
  readArchived,
  updateSourceFile,
  type ArchiveRequest,
} from '../src/archive';
import { sha256Hex } from '../src/fetch';
import roll010 from './fixtures/clerk.house.gov/evs/2025/roll010.xml?raw';
import { connect, DB_TESTS, endClient, fakeDb, itName, testDeps, withEnv } from './helpers';

/** The real roll with a unique trailing comment (a mechanical change), so its sha256 belongs to this run alone. */
function uniqueRoll(): Uint8Array {
  return new TextEncoder().encode(`${roll010}\n<!-- ${crypto.randomUUID()} -->\n`);
}

function archiveRequest(bytes: Uint8Array, overrides: Partial<ArchiveRequest> = {}): ArchiveRequest {
  return {
    bytes,
    url: 'https://clerk.house.gov/evs/2025/roll010.xml',
    contentType: 'application/xml; charset=UTF-8',
    etag: null,
    lastModified: null,
    source: 'it.source',
    naturalKey: 'house/119/1/10',
    parserVersion: 1,
    ...overrides,
  };
}

/** The RAW bucket with its head and put calls counted. */
function countingRaw() {
  const calls = { head: 0, put: 0 };
  const raw = {
    head: (key: string) => (calls.head++, env.RAW.head(key)),
    put: ((key: string, value: Uint8Array, options?: R2PutOptions) => (calls.put++, env.RAW.put(key, value, options))) as R2Bucket['put'],
    get: (key: string) => env.RAW.get(key),
  } as unknown as R2Bucket;
  return { raw, calls };
}

describe('archiveBytes', () => {
  it('puts identical bytes once: the second call finds them with head and skips the put', async () => {
    const bytes = uniqueRoll();
    const { raw, calls } = countingRaw();
    const deps = testDeps({ raw });
    const first = await archiveBytes(deps, fakeDb(), archiveRequest(bytes));
    const second = await archiveBytes(deps, fakeDb(), archiveRequest(bytes));
    expect(calls).toEqual({ head: 2, put: 1 });
    expect(second.sha256).toBe(first.sha256);

    const sha = await sha256Hex(bytes);
    expect(first.sha256).toBe(sha);
    const object = await env.RAW.get(`raw/sha256/${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`);
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(bytes);
    expect(object!.customMetadata).toMatchObject({ url: 'https://clerk.house.gov/evs/2025/roll010.xml' });
    expect(object!.customMetadata?.fetched_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });
});

describe('archiveBytes keeps API keys out of R2 metadata and ops.raw_objects', () => {
  it('stores the redacted URL in both', async () => {
    const bytes = uniqueRoll();
    const db = fakeDb();
    const url = 'https://api.open.fec.gov/v1/committees/?designation=D&cycle=2026&api_key=SUPERSECRETVALUE';
    const { sha256 } = await archiveBytes(testDeps(), db, archiveRequest(bytes, { url }));
    const object = await env.RAW.head(rawKey(sha256));
    expect(object!.customMetadata?.url).toBe('https://api.open.fec.gov/v1/committees/?designation=D&cycle=2026&api_key=REDACTED');
    expect(JSON.stringify(db.params)).not.toContain('SUPERSECRETVALUE');
    expect(JSON.stringify(db.params)).toContain('api_key=REDACTED');
  });
});

describe('INGEST_OFFLINE', () => {
  it('refuses an R2 put or delete outside rebuild-drill/ and allows both inside it', async () => {
    const raw = guardRaw(withEnv({ INGEST_OFFLINE: '1' }));
    const key = `raw/sha256/00/00/${crypto.randomUUID()}`;
    expect(() => raw.put(key, 'x')).toThrow(OfflineWriteError);
    expect(() => raw.put(`index/congress/${crypto.randomUUID()}.jsonl`, 'x')).toThrow(OfflineWriteError);
    expect(() => raw.createMultipartUpload(`stage/${crypto.randomUUID()}`)).toThrow(OfflineWriteError);
    // Task 25: delete is guarded too, for one key or a list with any key outside rebuild-drill/.
    expect(() => raw.delete(key)).toThrow(OfflineWriteError);
    expect(() => raw.delete([`rebuild-drill/${crypto.randomUUID()}`, key])).toThrow(OfflineWriteError);
    expect(await env.RAW.head(key)).toBeNull();

    const allowed = `rebuild-drill/${crypto.randomUUID()}`;
    await raw.put(allowed, 'ok');
    expect(await (await raw.get(allowed))!.text()).toBe('ok');
    await raw.delete([allowed]);
    expect(await env.RAW.head(allowed)).toBeNull();
  });

  it('makes archiveBytes throw for new bytes', async () => {
    const deps = testDeps({ raw: guardRaw(withEnv({ INGEST_OFFLINE: '1' })) });
    await expect(archiveBytes(deps, fakeDb(), archiveRequest(uniqueRoll()))).rejects.toBeInstanceOf(OfflineWriteError);
  });

  it('leaves the bucket alone when unset', () => {
    expect(guardRaw(env)).toBe(env.RAW);
  });
});

describe.skipIf(!DB_TESTS)('archiveBytes against Postgres', () => {
  const source = itName('source');
  const shas: string[] = [];

  afterAll(async () => {
    const c = await connect();
    try {
      await c.query('DELETE FROM ops.source_files WHERE source = $1', [source]);
      await c.query('DELETE FROM ops.raw_objects WHERE sha256 = ANY($1)', [shas]);
    } finally {
      await endClient(c);
    }
  });

  it('registers ops.raw_objects and reports unchanged only when sha256 and parser_version both match', async () => {
    const bytes = uniqueRoll();
    const c = await connect();
    try {
      const deps = testDeps();
      const req = archiveRequest(bytes, { source, etag: 'W/"e1"', lastModified: 'Tue, 08 Dec 2026 10:00:00 GMT' });
      const first = await archiveBytes(deps, c, req);
      shas.push(first.sha256);
      expect(first.unchanged).toBe(false); // no ops.source_files row yet
      const { rows } = await c.query(
        'SELECT r2_key, bytes::int, content_type, url, etag, last_modified FROM ops.raw_objects WHERE sha256 = $1',
        [first.sha256]
      );
      expect(rows).toEqual([{
        r2_key: rawKey(first.sha256), bytes: bytes.byteLength, content_type: 'application/xml; charset=UTF-8',
        url: req.url, etag: 'W/"e1"', last_modified: 'Tue, 08 Dec 2026 10:00:00 GMT',
      }]);

      await updateSourceFile(c, { source, naturalKey: req.naturalKey, sha256: first.sha256, upstreamVersion: 'v1', parserVersion: 1 });
      expect((await archiveBytes(deps, c, req)).unchanged).toBe(true);
      expect((await archiveBytes(deps, c, { ...req, parserVersion: 2 })).unchanged).toBe(false);
      const other = uniqueRoll();
      const changed = await archiveBytes(deps, c, { ...req, bytes: other });
      shas.push(changed.sha256);
      expect(changed.unchanged).toBe(false);
    } finally {
      await endClient(c);
    }
  });

  it('readArchived reads a forced item from R2 and registers it in a fresh database first', async () => {
    // The rebuild's case: the object is in R2 but ops.raw_objects has no row for it.
    const bytes = uniqueRoll();
    const sha = await sha256Hex(bytes);
    shas.push(sha);
    await env.RAW.put(rawKey(sha), bytes, {
      httpMetadata: { contentType: 'application/xml' },
      customMetadata: { url: 'https://clerk.house.gov/evs/2025/roll010.xml', fetched_at: '2026-12-01T00:00:00.000Z', etag: 'W/"x"' },
    });
    const c = await connect();
    try {
      expect(await readArchived(testDeps(), c, sha)).toEqual(bytes);
      const { rows } = await c.query(
        'SELECT bytes::int, content_type, url, etag, last_modified, fetched_at FROM ops.raw_objects WHERE sha256 = $1',
        [sha]
      );
      expect(rows).toEqual([{
        bytes: bytes.byteLength, content_type: 'application/xml', url: 'https://clerk.house.gov/evs/2025/roll010.xml',
        etag: 'W/"x"', last_modified: null, fetched_at: new Date('2026-12-01T00:00:00.000Z'),
      }]);
      // So the source file's foreign key holds.
      await updateSourceFile(c, { source, naturalKey: 'forced', sha256: sha, upstreamVersion: null, parserVersion: 1 });
    } finally {
      await endClient(c);
    }
  });
});
