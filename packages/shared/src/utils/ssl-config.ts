/**
 * TLS settings for `pg` derived from a DATABASE_URL's libpq-style `sslmode` / `sslrootcert` params.
 *
 * - no sslmode, or `disable`  → no TLS (local and CI Postgres)
 * - `require`                 → TLS, certificate not verified
 * - `verify-ca`/`verify-full` → TLS verified against the CA bundle at `sslrootcert` (RDS: the global bundle)
 *
 * Anything else throws rather than guessing, and verification never silently downgrades.
 */
export type SslConfig = false | { rejectUnauthorized: boolean; ca?: string };

export function sslConfigFromUrl(databaseUrl: string, readCa: (path: string) => string): SslConfig {
  const params = new URL(databaseUrl).searchParams;
  const mode = params.get('sslmode');

  if (!mode || mode === 'disable') return false;
  if (mode === 'require') return { rejectUnauthorized: false };
  if (mode === 'verify-full' || mode === 'verify-ca') {
    const caPath = params.get('sslrootcert');
    if (!caPath) throw new Error(`sslmode=${mode} needs sslrootcert=<path to CA bundle>`);
    return { rejectUnauthorized: true, ca: readCa(caPath) };
  }
  throw new Error(`Unsupported sslmode: ${mode}`);
}

export interface PgConnectionConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: SslConfig;
}

/**
 * pg connection fields from a DATABASE_URL.
 *
 * Deliberately returns discrete fields rather than `connectionString`: pg re-parses a connection string and lets
 * the URL's own `sslmode` override an explicit `ssl` option, which would bypass `sslConfigFromUrl`. Components
 * are percent-decoded because generated passwords (RDS, Secrets Manager) contain reserved URL characters.
 */
export function pgConfigFromUrl(databaseUrl: string, readCa: (path: string) => string): PgConnectionConfig {
  const url = new URL(databaseUrl);
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 5432,
    database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    ssl: sslConfigFromUrl(databaseUrl, readCa),
  };
}
