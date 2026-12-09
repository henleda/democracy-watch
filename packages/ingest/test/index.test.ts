import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { CRON, IngestAdmin } from '../src/index';
import wranglerConfig from '../wrangler.jsonc?raw';
import { withEnv } from './helpers';

/** A Hyperdrive binding that fails the test if anything reads its connection string. */
const untouchable = {
  get connectionString(): string {
    throw new Error('the database was reached');
  },
} as unknown as Hyperdrive;

async function runCron(cron: string, overrides: Partial<Env>): Promise<void> {
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController({ cron, scheduledTime: Date.now() }), withEnv(overrides), ctx);
  await waitOnExecutionContext(ctx);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('scheduled()', () => {
  it('returns at once while INGEST_PAUSE is set, for every cron, without touching the database', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const cron of Object.values(CRON)) {
      await runCron(cron, { INGEST_PAUSE: '1', HYPERDRIVE_INGEST: untouchable });
    }
    const events = info.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(events.map((e) => [e.event, e.cron])).toEqual(Object.values(CRON).map((cron) => ['ingest_paused', cron]));
  });

  it('logs an unknown cron as an error', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runCron('0 0 * * *', { HYPERDRIVE_INGEST: untouchable });
    expect(JSON.parse(String(errors.mock.calls[0][0]))).toMatchObject({ event: 'ingest_unknown_cron', cron: '0 0 * * *' });
  });

  it('handles exactly the crons wrangler.jsonc schedules', () => {
    // wrangler.jsonc is the deployed truth: a cron changed there but not here would only ever log an error.
    const block = /"crons":\s*\[([\s\S]*?)\]/.exec(wranglerConfig)![1];
    const scheduled = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(scheduled).toEqual(['* * * * *', '*/10 * * * *', '15 8 * * *']);
    expect(Object.values(CRON)).toEqual(scheduled);
  });

  it('exports the admin Workflow class', () => {
    expect(typeof IngestAdmin).toBe('function');
    expect(env.ADMIN_WF).toBeDefined();
  });
});
