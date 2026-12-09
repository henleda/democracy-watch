/**
 * Gate for the real-Postgres suites (a copy of packages/shared's, for the dw_app connection).
 *
 * Offline, no URL means skip, so the unit suite still runs on a laptop. In CI it means the wiring is broken
 * (turbo strips any env var not listed in turbo.json's `env`), and a skip there would report safety the tests never
 * checked, so it fails instead.
 */
export const APP_URL_VAR = 'CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_INGEST';
/** The dw_app connection, the role the ingest Worker uses through Hyperdrive. */
export const APP_DATABASE_URL = process.env[APP_URL_VAR];

export function requireDatabaseInCi(suite: string): void {
  if (APP_DATABASE_URL) return;
  if (process.env.CI) {
    throw new Error(
      `${suite}: ${APP_URL_VAR} is not set in CI, so the real-Postgres tests would silently skip. ` +
        `Set it in the workflow and list it under the test task's "env" in turbo.json.`
    );
  }
  console.warn(`[integration] ${APP_URL_VAR} is not set: skipping the real-Postgres tests for ${suite}`);
}
