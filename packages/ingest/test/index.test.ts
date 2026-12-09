import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { CRON, IngestAdmin, parseLanes } from '../src/index';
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
  try {
    await worker.scheduled(createScheduledController({ cron, scheduledTime: Date.now() }), withEnv(overrides), ctx);
  } finally {
    await waitOnExecutionContext(ctx);
  }
}

/** A Hyperdrive binding whose connection fails with `error` (as pg's connect would). */
const failing = (error: Error) =>
  ({
    get connectionString(): string {
      throw error;
    },
  }) as unknown as Hyperdrive;

/** Every line written to console.log/warn/error, as one string. */
function consoleLines() {
  const spies = [
    vi.spyOn(console, 'log').mockImplementation(() => {}),
    vi.spyOn(console, 'warn').mockImplementation(() => {}),
    vi.spyOn(console, 'error').mockImplementation(() => {}),
  ];
  return {
    all: () => spies.flatMap((s) => s.mock.calls.map(([line]) => String(line))),
    errors: () => spies[2].mock.calls.map(([line]) => JSON.parse(String(line))),
  };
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

  it('logs an infrastructure failure with its class and SQLSTATE only, and rethrows nothing of its message', async () => {
    const out = consoleLines();
    const secret = Object.assign(new Error('password authentication failed: postgres://dw_app:SUPERSECRET@db.internal'), {
      code: '28P01',
    });
    const err = await runCron(CRON.laneTick, { HYPERDRIVE_INGEST: failing(secret) }).catch((e) => e);
    expect(out.errors()).toEqual([{ level: 'error', event: 'ingest_cron_failed', cron: CRON.laneTick, errorClass: 'Error:28P01' }]);
    // The invocation still fails (so the cron's outcome shows it), but with a fixed message.
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('ingest cron * * * * * failed (Error:28P01)');
    expect(String(err.stack ?? '')).not.toContain('SUPERSECRET');
    expect(out.all().join('\n')).not.toContain('SUPERSECRET');
    expect(out.all().join('\n')).not.toContain('db.internal');
  });

  it('labels a code-less failure (a connect timeout) without its message', async () => {
    const out = consoleLines();
    await runCron(CRON.laneTick, { HYPERDRIVE_INGEST: failing(new Error('timeout expired')) }).catch(() => {});
    expect(out.errors()).toEqual([
      { level: 'error', event: 'ingest_cron_failed', cron: CRON.laneTick, errorClass: 'Error', errorKind: 'connect_timeout' },
    ]);
  });

  it.each(['0', '17', '4.5', 'four', '', ' 4', '-1', '1e1'])(
    'refuses to run the lane tick with LANES=%j, logging it, without touching the database',
    async (lanes) => {
      const out = consoleLines();
      await runCron(CRON.laneTick, { LANES: lanes, HYPERDRIVE_INGEST: untouchable });
      expect(out.errors()).toEqual([{ level: 'error', event: 'ingest_bad_lanes', cron: CRON.laneTick, lanes }]);
    }
  );

  it.each(['1', '4', '16'])('accepts LANES=%s', (lanes) => {
    expect(parseLanes(lanes)).toBe(Number(lanes));
  });
});
