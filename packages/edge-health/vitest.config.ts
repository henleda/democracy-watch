import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// The HYPERDRIVE binding reaches a real local Postgres. CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE wins,
// then DATABASE_URL (the repo's convention for the other real-Postgres suites).
// The same gate as packages/shared's integration-db.ts applies: offline with neither set, the database tests skip so
// `pnpm test` still runs on a laptop. In CI that would report checks that never ran, so it fails instead.
const VAR = 'CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE';
if (!process.env[VAR] && process.env.DATABASE_URL) process.env[VAR] = process.env.DATABASE_URL;
const hasDatabase = Boolean(process.env[VAR]);
if (!hasDatabase) {
  if (process.env.CI) {
    throw new Error(
      `edge-health: neither ${VAR} nor DATABASE_URL is set in CI, so the /health/db tests would silently skip. ` +
        'Set it in the workflow and list it under the test task\'s "env" in turbo.json.',
    );
  }
  console.warn(`[integration] neither ${VAR} nor DATABASE_URL is set: skipping the real-Postgres tests for edge-health`);
}

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      // Tests run inside workerd and cannot read this process's env, so the gate travels as a binding.
      miniflare: { bindings: { DB_TESTS: hasDatabase ? '1' : '' } },
    }),
  ],
});
