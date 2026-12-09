import { redactUrl, type Queryable } from '@democracy-watch/shared/ledger';
import { sha256Hex } from './fetch';
import type { Deps } from './lanes';

/** Where the rebuild drill (Task 25) may write while INGEST_OFFLINE is set. */
export const OFFLINE_WRITE_PREFIX = 'rebuild-drill/';

export function rawKey(sha256: string): string {
  return `raw/sha256/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`;
}

/** INGEST_OFFLINE is set and the write (or delete) isn't under rebuild-drill/. */
export class OfflineWriteError extends Error {
  constructor(key: string) {
    super(`INGEST_OFFLINE is set: refusing an R2 write to ${key} (only ${OFFLINE_WRITE_PREFIX} is writable)`);
    this.name = 'OfflineWriteError';
  }
}

/**
 * The RAW bucket as handlers see it (`deps.raw`). With INGEST_OFFLINE set, a write (put, multipart upload or
 * delete) outside rebuild-drill/ throws, so the drill can't touch raw/, index/ or manifest/; reads are unaffected.
 */
export function guardRaw(env: Env): R2Bucket {
  if (!env.INGEST_OFFLINE) return env.RAW;
  const bucket = env.RAW;
  const guard = (key: string) => {
    if (!key.startsWith(OFFLINE_WRITE_PREFIX)) throw new OfflineWriteError(key);
  };
  return new Proxy(bucket, {
    get(target, prop) {
      if (prop === 'put') {
        return (key: string, ...rest: unknown[]) => {
          guard(key);
          return (target.put as (...a: unknown[]) => unknown)(key, ...rest);
        };
      }
      if (prop === 'delete') {
        return (keys: string | string[]) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) guard(key);
          return target.delete(keys);
        };
      }
      if (prop === 'createMultipartUpload') {
        return (key: string, ...rest: unknown[]) => {
          guard(key);
          return (target.createMultipartUpload as (...a: unknown[]) => unknown)(key, ...rest);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export interface ArchiveRequest {
  bytes: Uint8Array;
  url: string;
  contentType: string | null;
  etag: string | null;
  lastModified: string | null;
  /** ops.source_files key: source and natural key. */
  source: string;
  naturalKey: string;
  /** The handler's PARSER_VERSION. */
  parserVersion: number;
}

export interface ArchiveResult {
  sha256: string;
  /** sha256 and parser_version both equal ops.source_files: skip rule 2 (no parse, no write) unless forced. */
  unchanged: boolean;
}

/**
 * Keep a fetched body: put it at raw/sha256/{aa}/{bb}/{sha} unless R2 already has it, and register it in
 * ops.raw_objects. Doesn't touch ops.source_files: the caller updates it with updateSourceFile INSIDE its data
 * transaction, so a rolled-back batch is re-applied next time. Run it outside any transaction (R2 is network I/O).
 */
export async function archiveBytes(deps: Deps, c: Queryable, req: ArchiveRequest): Promise<ArchiveResult> {
  const sha256 = await sha256Hex(req.bytes);
  const key = rawKey(sha256);
  const fetchedAt = deps.now().toISOString();
  // The raw object and its row outlive any key rotation: an api_key in the query string is never stored.
  const url = redactUrl(req.url);
  if (!(await deps.raw.head(key))) {
    await deps.raw.put(key, req.bytes, {
      httpMetadata: req.contentType ? { contentType: req.contentType } : undefined,
      customMetadata: {
        url,
        fetched_at: fetchedAt,
        ...(req.etag ? { etag: req.etag } : {}),
        ...(req.lastModified ? { last_modified: req.lastModified } : {}),
      },
    });
  }
  await upsertRawObject(c, {
    sha256, bytes: req.bytes.byteLength, contentType: req.contentType, url,
    etag: req.etag, lastModified: req.lastModified, fetchedAt,
  });
  const { rows } = await c.query<{ current_sha256: string | null; parser_version: number }>(
    'SELECT current_sha256, parser_version FROM ops.source_files WHERE source = $1 AND natural_key = $2',
    [req.source, req.naturalKey]
  );
  const row = rows[0];
  return { sha256, unchanged: !!row && row.current_sha256 === sha256 && row.parser_version === req.parserVersion };
}

/**
 * A forced item's bytes (`payload.sha256`), read back from R2 with no upstream request. Registers the object in
 * ops.raw_objects from its size and custom metadata first: in a fresh database (the rebuild) the row is missing,
 * and ops.source_files' foreign key would fail without it.
 */
export async function readArchived(deps: Deps, c: Queryable, sha256: string): Promise<Uint8Array> {
  const object = await deps.raw.get(rawKey(sha256));
  if (!object) throw new Error(`raw object ${sha256} is not in R2`);
  const bytes = new Uint8Array(await object.arrayBuffer());
  const meta = object.customMetadata ?? {};
  await upsertRawObject(c, {
    sha256, bytes: object.size, contentType: object.httpMetadata?.contentType ?? null,
    url: meta.url ?? 'unknown', etag: meta.etag ?? null, lastModified: meta.last_modified ?? null,
    fetchedAt: meta.fetched_at ?? null,
  });
  return bytes;
}

async function upsertRawObject(
  c: Queryable,
  o: {
    sha256: string; bytes: number; contentType: string | null; url: string;
    etag: string | null; lastModified: string | null; fetchedAt: string | null;
  }
): Promise<void> {
  await c.query(
    `INSERT INTO ops.raw_objects (sha256, r2_key, bytes, content_type, url, etag, last_modified, fetched_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8::timestamptz, NOW()))
     ON CONFLICT (sha256) DO NOTHING`,
    [o.sha256, rawKey(o.sha256), o.bytes, o.contentType, o.url, o.etag, o.lastModified, o.fetchedAt]
  );
}

export interface SourceFileUpdate {
  source: string;
  naturalKey: string;
  sha256: string;
  /** The planner's version token (size:lastmod, ETag, …). */
  upstreamVersion: string | null;
  parserVersion: number;
}

/**
 * Record what a batch applied, INSIDE its data transaction. `changed_at` moves only when the bytes did; every call
 * moves `checked_at`.
 */
export async function updateSourceFile(c: Queryable, u: SourceFileUpdate): Promise<void> {
  await c.query(
    `INSERT INTO ops.source_files (source, natural_key, current_sha256, upstream_version, parser_version, checked_at, changed_at)
     VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
     ON CONFLICT (source, natural_key) DO UPDATE
       SET current_sha256 = EXCLUDED.current_sha256,
           upstream_version = EXCLUDED.upstream_version,
           parser_version = EXCLUDED.parser_version,
           checked_at = NOW(),
           changed_at = CASE WHEN ops.source_files.current_sha256 IS DISTINCT FROM EXCLUDED.current_sha256
                             THEN NOW() ELSE ops.source_files.changed_at END`,
    [u.source, u.naturalKey, u.sha256, u.upstreamVersion, u.parserVersion]
  );
}
