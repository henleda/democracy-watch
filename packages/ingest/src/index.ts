import { withClient } from './db';
import { runLaneTick, type KindHandler } from './lanes';
import { createLogger } from './log';

export { IngestAdmin } from './admin';

export const CRON = {
  laneTick: '* * * * *',
  finalizer: '*/10 * * * *',
  planner: '15 8 * * *',
} as const;

/** The kind registry arrives in Task 10 (registry.ts); until then no lane has work. */
const handlersForLane = (_lane: number): KindHandler[] => [];

const log = createLogger();

export default {
  async scheduled(controller, env, ctx): Promise<void> {
    // Pause stops every cron before it touches the database. IngestAdmin ops still run.
    if (env.INGEST_PAUSE) {
      log.info('ingest_paused', { cron: controller.cron });
      return;
    }
    switch (controller.cron) {
      case CRON.laneTick:
        await withClient(env, ctx, (c) =>
          runLaneTick(c, env, { pool: 'prod', lanes: Number(env.LANES), handlersForLane }),
        );
        return;
      case CRON.finalizer:
      case CRON.planner:
        // The finalizer and the planner arrive in Task 10.
        log.info('ingest_cron_not_implemented', { cron: controller.cron });
        return;
      default:
        log.error('ingest_unknown_cron', { cron: controller.cron });
    }
  },
} satisfies ExportedHandler<Env>;
