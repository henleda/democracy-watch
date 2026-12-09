import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// HYPERDRIVE_INGEST reaches a real local Postgres as dw_app, the role production's Hyperdrive dw-ingest uses (CI
// exports the variable below). There is deliberately no fallback to DATABASE_URL: that is the superuser, and these
// tests must run with dw_app's privileges.
// Offline with the variable unset, the database tests skip so `pnpm test` still runs on a laptop. In CI that would
// report checks that never ran, so it fails instead (turbo's strict env mode strips any variable that turbo.json's
// test task doesn't list).
const VAR = 'CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_INGEST';
const hasDatabase = Boolean(process.env[VAR]);
if (!hasDatabase) {
  if (process.env.CI) {
    throw new Error(
      `ingest: ${VAR} is not set in CI, so the real-Postgres tests would silently skip. ` +
        'Set it in the workflow and list it under the test task\'s "env" in turbo.json.',
    );
  }
  console.warn(`[integration] ${VAR} is not set: skipping the real-Postgres tests for ingest`);
}

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      // Tests run inside workerd and cannot read this process's env, so the gate travels as a binding.
      miniflare: { bindings: { DB_TESTS: hasDatabase ? '1' : '' } },
    }),
  ],
  test: {
    // The database-backed files share one database (CI's single service container): run them one at a time.
    fileParallelism: false,
  },
});
