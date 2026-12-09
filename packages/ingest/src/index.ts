import { errorClass } from '@democracy-watch/shared/ledger';
import { withClient } from './db';
import { runLaneTick, type KindHandler } from './lanes';
import { createLogger, describeError } from './log';

export { IngestAdmin } from './admin';

export const CRON = {
  laneTick: '* * * * *',
  finalizer: '*/10 * * * *',
  planner: '15 8 * * *',
} as const;

/** The most lanes env.LANES may ask for. */
export const MAX_LANES = 16;

/** env.LANES as a lane count: a plain integer 1..MAX_LANES, otherwise null (the lane tick refuses to run). */
export function parseLanes(value: string | undefined): number | null {
  if (value === undefined || !/^[0-9]+$/.test(value)) return null;
  const lanes = Number(value);
  return lanes >= 1 && lanes <= MAX_LANES ? lanes : null;
}

/** The kind registry arrives in Task 10 (registry.ts); until then no lane has work. */
const handlersForLane = (_lane: number): KindHandler[] => [];

const log = createLogger();

/**
 * Thrown in place of an infrastructure error (connect failure, reap or claim timeout, a failed fail()): the cron's
 * outcome still shows the failure, but Workers Logs gets only the cron and the error's class, never its message
 * (which can carry connection details).
 */
export class IngestCronError extends Error {
  constructor(cron: string, cls: string) {
    super(`ingest cron ${cron} failed (${cls})`);
    this.name = 'IngestCronError';
  }
}

export default {
  async scheduled(controller, env, ctx): Promise<void> {
    // Pause stops every cron before it touches the database. IngestAdmin ops still run.
    if (env.INGEST_PAUSE) {
      log.info('ingest_paused', { cron: controller.cron });
      return;
    }
    try {
      switch (controller.cron) {
        case CRON.laneTick: {
          const lanes = parseLanes(env.LANES);
          if (lanes === null) {
            log.error('ingest_bad_lanes', { cron: controller.cron, lanes: String(env.LANES).slice(0, 32) });
            return;
          }
          await withClient(env, ctx, (c) => runLaneTick(c, env, { pool: 'prod', lanes, handlersForLane }));
          return;
        }
        case CRON.finalizer:
        case CRON.planner:
          // The finalizer and the planner arrive in Task 10.
          log.info('ingest_cron_not_implemented', { cron: controller.cron });
          return;
        default:
          log.error('ingest_unknown_cron', { cron: controller.cron });
      }
    } catch (error) {
      log.error('ingest_cron_failed', { cron: controller.cron, ...describeError(error) });
      throw new IngestCronError(controller.cron, errorClass(error));
    }
  },
} satisfies ExportedHandler<Env>;
