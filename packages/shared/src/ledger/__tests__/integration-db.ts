/**
 * Shared gate for the real-Postgres suites.
 *
 * Offline, no DATABASE_URL means skip, so the unit suite still runs on a laptop. In CI it means the wiring is broken
 * (turbo strips any env var not listed in turbo.json's `env`), and a skip there would report safety the tests never
 * checked, so it fails instead.
 */
export const DATABASE_URL = process.env.DATABASE_URL;

export function requireDatabaseInCi(suite: string): void {
  if (DATABASE_URL) return;
  if (process.env.CI) {
    throw new Error(
      `${suite}: DATABASE_URL is not set in CI, so the real-Postgres tests would silently skip. ` +
        `Set it in the workflow and list it under the test task's "env" in turbo.json.`
    );
  }
  console.warn(`[integration] DATABASE_URL is not set: skipping the real-Postgres tests for ${suite}`);
}
