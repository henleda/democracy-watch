import { errorClass } from '@democracy-watch/shared/ledger';
import { withClient } from './db';
import { runFinalizer } from './finalizer';
import { cronDeps, runLaneTick } from './lanes';
import { createLogger, describeError } from './log';
import { runPlanner } from './planner';
import { registry } from './registry';

export { IngestAdmin } from './admin';

export const CRON = {
  laneTick: '* * * * *',
  finalizer: '*/10 * * * *',
  planner: '15 8 * * *',
} as const;

/**
 * The most lanes env.LANES may ask for. An idle tick takes the highest lane, LANES (acquireLane), and only lane 4
 * serves every kind: lanes above 4 would serve only the light kinds, so phase.step and assert.chunk would starve.
 * (Below 4, lane 4's FEC member kinds, and below 3 phase.step and assert.chunk, are never served at all.)
 */
export const MAX_LANES = 4;

/** env.LANES as a lane count: a plain integer 1..MAX_LANES, otherwise null (the lane tick refuses to run). */
export function parseLanes(value: string | undefined): number | null {
  if (value === undefined || !/^[0-9]+$/.test(value)) return null;
  const lanes = Number(value);
  return lanes >= 1 && lanes <= MAX_LANES ? lanes : null;
}

const handlersForLane = (lane: number) => registry.handlersForLane(lane);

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
        case CRON.finalizer: {
          const deps = cronDeps(env, createLogger({ cron: 'finalizer' }), `finalizer-${crypto.randomUUID()}`);
          const result = await withClient(env, ctx, (c) => runFinalizer(c, deps, registry));
          log.info('ingest_finalizer_done', {
            abandoned: result.abandoned.length, runs: result.runs.length, pruned: result.pruned,
          });
          return;
        }
        case CRON.planner: {
          const deps = cronDeps(env, createLogger({ cron: 'planner' }), `planner-${crypto.randomUUID()}`);
          const results = await withClient(env, ctx, (c) => runPlanner(c, deps, registry));
          log.info('ingest_planner_done', { started: results.filter((r) => r.created).length, groups: results.length });
          return;
        }
        default:
          log.error('ingest_unknown_cron', { cron: controller.cron });
      }
    } catch (error) {
      log.error('ingest_cron_failed', { cron: controller.cron, ...describeError(error) });
      throw new IngestCronError(controller.cron, errorClass(error));
    }
  },
} satisfies ExportedHandler<Env>;
