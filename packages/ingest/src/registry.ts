import { succeedMany, type UpsertWorkItem, type UpsertWorkResult, type WorkItem } from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { assertChunkHandler } from './assert';
import { configuredCongresses } from './calendar';
import { inTransaction } from './db';
import type { Deps, KindHandler } from './lanes';
import { getRun, type Run } from './runs';
import { HOUSE, houseEnqueue, registerHouse } from './sources/house';
import { LEGIS, legisEnqueue, registerLegislators } from './sources/legislators';
import { registerSenate, SENATE, senateEnqueue } from './sources/senate';
import { linkVoteTypes, syncVoteTypes } from './vote-types';

/** The phase every group may end with: its enqueue step arms one assert.chunk item per manifest chunk and check. */
export const ASSERT_PHASE = 'assert';
/** A finished run's phase; never declared by a group. */
export const DONE_PHASE = 'done';

/** What enqueue and step functions get besides the client and the run. */
export interface PhaseContext {
  deps: Deps;
  registry: Registry;
}

/** What an enqueue step gets: the PhaseContext plus upsertWork bound to the run. */
export interface EnqueueContext extends PhaseContext {
  /**
   * The ledger's upsertWork with runId = this run. Use it rather than upsertWork itself: the claimed rows it could
   * not re-arm (skippedClaimed) are logged once per enqueue as `ingest_enqueue_skipped_claimed`.
   */
  upsertWork: (kind: string, items: UpsertWorkItem[], options: { maxAttempts: number }) => Promise<UpsertWorkResult>;
}

export interface PhaseDef {
  name: string;
  /**
   * Arms the phase's items. The planner runs it for a new run's first phase; the finalizer runs it once on each
   * advance, and again if it threw (or the finalizer died) before it was recorded, so it must be idempotent:
   * ctx.upsertWork with keys or versions that include the run. Runs outside any transaction (it may fetch an index);
   * throw RunFailure to fail the run, anything else to retry on the next finalizer tick.
   *
   * A row that is claimed right now is never re-armed, even when its version changed (upsertWork's skippedClaimed).
   * The framework logs `ingest_enqueue_skipped_claimed` (run, group, phase, count, kinds). Such an item finishes on
   * its old version, under whatever run it already belongs to; the new version is picked up by the next planner
   * run, whose upsertWork re-arms it then because the version still differs.
   */
  enqueue?: (c: Client, run: Run, ctx: EnqueueContext) => Promise<void>;
  /**
   * A phase whose work is one set-based statement rather than items: it runs as a single phase.step item keyed
   * `{run_id}/{phase}` (lane 3), inside that item's transaction, so no network I/O here.
   */
  step?: (c: Client, run: Run, ctx: PhaseContext) => Promise<void>;
}

export interface GroupDef {
  /** The source group, e.g. 'congress', 'fec-2026' (ops.ingest_runs.source_group). */
  name: string;
  /** The `group` its kinds declare: 'fec' for both fec-2024 and fec-2026. Default: name. */
  kindGroup?: string;
  /** In order; 'done' follows the last. */
  phases: PhaseDef[];
  /**
   * Runs at the start of every planner run for the group, before its run is started or found running (the congress
   * group upserts the vote-type map here, so a reviewed map change needs no migration window). Outside any
   * transaction. A failure is logged as `ingest_prepare_failed` and reported in the planner's PlannerError; the group
   * is still planned.
   */
  prepare?: (c: Client, ctx: PhaseContext) => Promise<void>;
  /** The config pinned on a new run. Default {}. */
  config?: (now: Date) => Record<string, unknown>;
  /** Sources (ops.source_files.source) whose rebuild index the finalizer writes when a run finishes. */
  sources?: string[];
  /**
   * The group stores no manifests, so its assert phase has nothing to check. Without this, a run that reaches the
   * assert phase with no manifest fails (a forgotten putManifest must never read as a pass). No production group
   * sets it.
   */
  noManifests?: true;
}

/** A key-set assertion over one manifest source (Architecture › Runs). */
export interface AssertCheck {
  /** ops.count_assertions.check_name. */
  name: string;
  /** The manifests (ops.source_manifests.source) it checks. */
  source: string;
  /**
   * The EXISTS body for one expected key `k`, e.g. for House rolls
   * `SELECT 1 FROM voting.roll_calls r WHERE r.chamber='house' AND 'house/'||r.congress||'/'||r.session||'/'||r.roll_call_number = k`.
   */
  keyQuery: string;
  /** May an empty manifest of this scope pass? Judged at the manifest's created_at. Default: never. */
  emptyIsOk?: (scope: string, observedAt: Date) => boolean;
  /**
   * Why a run of the check's group may record no manifest of its source at all. Without it (the default), such a run
   * fails at its assert phase naming the check: a forgotten enqueue (or putManifest) must never read as a pass.
   */
  optional?: string;
}

/** A check as registered: with the kind group (a GroupDef's kindGroup, or its name) whose runs it judges. */
export interface RegisteredCheck extends AssertCheck {
  group: string;
}

export class UnknownGroupError extends Error {
  constructor(group: string, known: string[]) {
    super(`unknown group ${JSON.stringify(group)}; known groups: ${known.join(', ')}`);
    this.name = 'UnknownGroupError';
  }
}

const LIGHT_KINDS = ['legis.file', 'vote.house', 'vote.senate', 'bill.status', 'geo.zcta', 'fec.file', 'fec.lpac.page'];
const LANE_3_KINDS = ['phase.step', 'fec.part.load', 'fec.member.sweep', 'assert.chunk', ...LIGHT_KINDS];
const LANE_4_KINDS = ['fec.member.fetch', 'fec.member.filter', ...LANE_3_KINDS];

/**
 * The kinds a lane serves, in priority order (Architecture › Lanes). The sets nest (lane n + 1 serves every kind of
 * lane n), so the lane an idle tick takes, the highest, serves them all; registry.test.ts holds that invariant.
 * Lanes above 4 would serve the light kinds, but env.LANES is at most 4 (MAX_LANES).
 */
export function laneKinds(lane: number): string[] {
  if (lane === 3) return LANE_3_KINDS;
  if (lane === 4) return LANE_4_KINDS;
  return LIGHT_KINDS;
}

export interface RegistryOptions {
  /** The phase-step kind. Default 'phase.step'; tests use their own `it.<uuid>` kind. */
  stepKind?: string;
  /** The assertion-chunk kind. Default 'assert.chunk'. */
  assertKind?: string;
}

/**
 * Groups with their phases, kinds with their {group, phase}, and assertion checks. The lane loop, the planner and
 * the finalizer take a registry as a parameter, so tests build their own with `it.<uuid>` kinds and groups.
 */
export class Registry {
  readonly stepKind: string;
  readonly assertKind: string;
  private readonly groups = new Map<string, GroupDef>();
  private readonly handlers = new Map<string, KindHandler>();
  private readonly checks = new Map<string, RegisteredCheck>();

  constructor(options: RegistryOptions = {}) {
    this.stepKind = options.stepKind ?? 'phase.step';
    this.assertKind = options.assertKind ?? 'assert.chunk';
    this.registerKind(phaseStepHandler(this));
    this.registerKind(assertChunkHandler(this));
  }

  defineGroup(group: GroupDef): void {
    if (this.groups.has(group.name)) throw new Error(`group ${group.name} is already defined`);
    if (group.phases.length === 0) throw new Error(`group ${group.name} needs at least one phase`);
    const seen = new Set<string>();
    for (const { name } of group.phases) {
      if (name === DONE_PHASE) throw new Error(`group ${group.name}: phase name '${DONE_PHASE}' is reserved`);
      if (seen.has(name)) throw new Error(`group ${group.name} declares phase ${name} twice`);
      seen.add(name);
    }
    this.groups.set(group.name, group);
  }

  registerKind(handler: KindHandler): void {
    if (this.handlers.has(handler.kind)) throw new Error(`kind ${handler.kind} is already registered`);
    this.handlers.set(handler.kind, handler);
  }

  /**
   * A check for the runs of `group` (the kind group: what the group's kinds declare, 'fec' for fec-2024 and fec-2026).
   * Every run of the group must record a manifest of the check's source unless the check is `optional`
   * (enqueueAssertChunks).
   */
  registerCheck(group: string, check: AssertCheck): void {
    if (this.checks.has(check.name)) throw new Error(`check ${check.name} is already registered`);
    this.checks.set(check.name, { ...check, group });
  }

  /**
   * Throws for a group whose last phase isn't 'assert' (every run ends by checking its manifests; a noManifests
   * group still ends there, with nothing to check), and for a kind whose {group, phase} doesn't resolve: no defined
   * group runs kinds of its group (its name, or the kindGroup of fec-YYYY), or one of those groups has no such
   * phase. Such a kind would never be counted in a phase, so the finalizer would advance past its pending items.
   * The built-in '*' kinds are exempt. Likewise a check whose group no defined group runs (it would never be
   * required). A test calls it on the production registry, so every task's registrations are checked in CI. (Test
   * registries that aren't validated may define groups without an assert phase.)
   */
  validate(): void {
    const groups = [...this.groups.values()];
    for (const g of groups) {
      if (g.phases.at(-1)!.name !== ASSERT_PHASE) {
        throw new Error(`group ${g.name} must end with the '${ASSERT_PHASE}' phase (phases: ${g.phases.map((p) => p.name).join(', ')})`);
      }
    }
    for (const h of this.handlers.values()) {
      if (h.group === '*') continue;
      const running = groups.filter((g) => (g.kindGroup ?? g.name) === h.group);
      if (running.length === 0) throw new Error(`kind ${h.kind}: no group runs kinds of group ${h.group}`);
      for (const g of running) {
        if (!g.phases.some((p) => p.name === h.phase)) {
          throw new Error(`kind ${h.kind}: group ${g.name} has no phase ${h.phase} (phases: ${g.phases.map((p) => p.name).join(', ')})`);
        }
      }
    }
    for (const c of this.checks.values()) {
      if (!groups.some((g) => (g.kindGroup ?? g.name) === c.group)) throw new Error(`check ${c.name}: no group runs kinds of group ${c.group}`);
    }
  }

  /** The registered item kinds of a group (by its kindGroup), the built-in '*' kinds excluded. */
  groupKinds(group: string): string[] {
    const kindGroup = this.group(group).kindGroup ?? group;
    return [...this.handlers.values()].filter((h) => h.group === kindGroup).map((h) => h.kind);
  }

  groupNames(): string[] {
    return [...this.groups.keys()].sort();
  }

  /** Throws UnknownGroupError (naming the known groups) for a group that isn't defined. */
  group(name: string): GroupDef {
    const group = this.groups.get(name);
    if (!group) throw new UnknownGroupError(name, this.groupNames());
    return group;
  }

  phase(group: string, phase: string): PhaseDef {
    const def = this.group(group).phases.find((p) => p.name === phase);
    if (!def) throw new Error(`group ${group} has no phase ${phase}`);
    return def;
  }

  /** The phase after `phase`, or 'done' after the last. */
  nextPhase(group: string, phase: string): string {
    const phases = this.group(group).phases;
    const i = phases.findIndex((p) => p.name === phase);
    if (i < 0) throw new Error(`group ${group} has no phase ${phase}`);
    return phases[i + 1]?.name ?? DONE_PHASE;
  }

  /** The item kinds of a group's phase (the assert phase's are its chunks); the phase.step item is matched apart. */
  kindsOf(group: string, phase: string): string[] {
    const kindGroup = this.group(group).kindGroup ?? group;
    const kinds = [...this.handlers.values()].filter((h) => h.group === kindGroup && h.phase === phase).map((h) => h.kind);
    if (phase === ASSERT_PHASE) kinds.push(this.assertKind);
    return kinds;
  }

  kinds(): string[] {
    return [...this.handlers.keys()];
  }

  handler(kind: string): KindHandler {
    const handler = this.handlers.get(kind);
    if (!handler) throw new Error(`kind ${kind} is not registered`);
    return handler;
  }

  check(name: string): RegisteredCheck | undefined {
    return this.checks.get(name);
  }

  checksFor(source: string): RegisteredCheck[] {
    return [...this.checks.values()].filter((c) => c.source === source);
  }

  /** The checks registered for a kind group (the runs of every group whose kindGroup, or name, it is). */
  checksForGroup(kindGroup: string): RegisteredCheck[] {
    return [...this.checks.values()].filter((c) => c.group === kindGroup);
  }

  /** The lane's registered handlers in the lane's priority order. */
  handlersForLane(lane: number): KindHandler[] {
    const byName = (kind: string) =>
      kind === 'phase.step' ? this.stepKind : kind === 'assert.chunk' ? this.assertKind : kind;
    return laneKinds(lane)
      .map(byName)
      .filter((kind) => this.handlers.has(kind))
      .map((kind) => this.handlers.get(kind)!);
  }
}

/** Payload of a phase.step item. */
interface StepPayload {
  group: string;
  phase: string;
}

/**
 * Runs a single-statement phase: the phase's `step` and succeedMany in one transaction. A step whose run is no
 * longer running in that phase (failed or abandoned meanwhile) succeeds without running.
 */
function phaseStepHandler(registry: Registry): KindHandler {
  return {
    kind: registry.stepKind,
    group: '*',
    phase: '*',
    bucket: null,
    batch: 1,
    leaseSeconds: 840,
    async process(items: WorkItem[], c: Client, deps: Deps): Promise<void> {
      for (const item of items) {
        const { group, phase } = item.payload as unknown as StepPayload;
        const run = item.run_id ? await getRun(c, item.run_id) : null;
        const live = run !== null && run.status === 'running' && run.phase === phase && run.source_group === group;
        await inTransaction(c, async () => {
          if (live) await registry.phase(group, phase).step?.(c, run, { deps, registry });
          if ((await succeedMany(c, [item.id], deps.workerId, live ? {} : { skipped: 'run not running in this phase' })) !== 1) {
            throw new Error(`lost the lease on ${item.kind} ${item.natural_key}`);
          }
        });
      }
    },
  };
}

/**
 * The production registry. Task 11 adds the members phase (legis.file), Task 12 the House (vote.house, the vote-type
 * map and the link step), Task 13 the Senate (vote.senate); Tasks 20–22 define the fec-2024 and fec-2026 groups, Task 24 geo.
 * registry.test.ts runs validate() on it.
 */
export const registry = new Registry();

registry.defineGroup({
  name: 'congress',
  // The vote-type map is upserted at the start of every planner run, so a reviewed addition needs no migration.
  prepare: async (c) => void (await syncVoteTypes(c)),
  // The votes phase holds vote.house and vote.senate (Task 16 adds bill.status); until Task 16, link only resolves
  // vote types. Phase names never change, so runs in flight survive a deploy.
  phases: [
    { name: 'members', enqueue: legisEnqueue(LEGIS) },
    {
      name: 'votes',
      // Both chambers' enqueues; a retry (the finalizer's, after a throw) runs both again, and each is idempotent.
      enqueue: async (c, run, ctx) => {
        await houseEnqueue(HOUSE)(c, run, ctx);
        await senateEnqueue(SENATE)(c, run, ctx);
      },
    },
    { name: 'link', step: async (c) => void (await linkVoteTypes(c)) },
    { name: ASSERT_PHASE },
  ],
  config: (now) => ({ congresses: configuredCongresses(now) }),
  sources: [LEGIS.source, HOUSE.source, SENATE.source],
});
registerLegislators(registry, LEGIS);
registerHouse(registry, HOUSE);
registerSenate(registry, SENATE);
