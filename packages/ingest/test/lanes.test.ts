import { enqueueMany, succeedMany, type WorkItem } from '@democracy-watch/shared/ledger';
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { inTransaction } from '../src/db';
import { runLaneTick, type KindHandler, type LaneTickOptions } from '../src/lanes';
import { connect, countingClient, DB_TESTS, endClient, itName, sleep, withEnv } from './helpers';
import { env } from 'cloudflare:test';

describe.skipIf(!DB_TESTS)('the lane loop against Postgres', () => {
  const kinds: string[] = [];
  const pools: string[] = [];
  const sources: string[] = [];
  let admin: Client;

  const newKind = (label: string) => {
    const kind = itName(label);
    kinds.push(kind);
    return kind;
  };
  /** A private pool with lanes 1..n. */
  const newPool = async (n: number) => {
    const pool = itName('pool');
    pools.push(pool);
    await admin.query(
      'INSERT INTO ops.drain_lanes (pool, lane) SELECT $1, g FROM generate_series(1, $2::int) g',
      [pool, n]
    );
    return pool;
  };
  /**
   * Items k001…kNNN. enqueueMany gives every row the same NOW(), so their priority, run_after and created_at all tie
   * and the claim order (and so each batch's members) would be up to the plan. Distinct created_at in key order
   * make the claim's ORDER BY decide: batches are k001-k002, k003-k004, …
   */
  const enqueue = async (kind: string, n: number) => {
    await enqueueMany(admin, kind, Array.from({ length: n }, (_, i) => ({ naturalKey: `k${String(i + 1).padStart(3, '0')}` })));
    await admin.query(
      `UPDATE ops.work_items SET created_at = created_at + substring(natural_key FROM 2)::int * INTERVAL '1 millisecond'
        WHERE kind = $1`,
      [kind]
    );
  };
  const statuses = async (kind: string) =>
    (
      await admin.query<{ status: string; n: number }>(
        'SELECT status, count(*)::int AS n FROM ops.work_items WHERE kind = $1 GROUP BY status ORDER BY status',
        [kind]
      )
    ).rows;

  function handler(kind: string, process: KindHandler['process'], overrides: Partial<KindHandler> = {}): KindHandler {
    return { kind, group: 'it', phase: 'it', bucket: null, batch: 2, leaseSeconds: 60, process, ...overrides };
  }
  /** Succeeds the whole batch in one transaction, as every real handler does. */
  const succeedAll: KindHandler['process'] = async (items, c, deps) => {
    await inTransaction(c, async () => {
      expect(await succeedMany(c, items.map((i) => i.id), deps.workerId)).toBe(items.length);
    });
  };
  const tickOptions = (pool: string, handlers: KindHandler[], extra: Partial<LaneTickOptions> = {}): LaneTickOptions => ({
    pool,
    lanes: 4,
    handlersForLane: () => handlers,
    reapKinds: handlers.map((h) => h.kind),
    ...extra,
  });

  beforeAll(async () => {
    admin = await connect();
  });

  beforeEach(() => {
    // The loop and the ledger log every batch and failure; tests that read the logs spy on them again.
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      await admin.query('DELETE FROM ops.work_items WHERE kind = ANY($1)', [kinds]);
      await admin.query('DELETE FROM ops.drain_lanes WHERE pool = ANY($1)', [pools]);
      await admin.query('DELETE FROM ops.source_files WHERE source = ANY($1)', [sources]);
    } finally {
      await endClient(admin);
    }
  });

  it('never runs more than LANES lanes: of 6 concurrent ticks against 4 lanes, 4 drain and 2 exit after one query', async () => {
    // A fifth lane exists in the pool, but LANES is 4: it must never be taken.
    const pool = await newPool(5);
    const kind = newKind('lanes');
    await enqueue(kind, 41); // not a multiple of the batch size
    let running = 0;
    let maxRunning = 0;
    const h = handler(kind, async (items, c, deps) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await sleep(40);
      running--;
      await succeedAll(items, c, deps);
    });

    // Connect all six first, so every tick reaches acquireLane while the winners still hold their lanes.
    const clients = await Promise.all(Array.from({ length: 6 }, () => connect()));
    const counted = clients.map(countingClient);
    try {
      const results = await Promise.all(counted.map(({ client }) => runLaneTick(client, env, tickOptions(pool, [h]))));
      const drained = results.filter((r) => r.lane !== null);
      const exited = counted.filter((_, i) => results[i].lane === null);
      expect(drained.map((r) => r.lane).sort()).toEqual([1, 2, 3, 4]);
      expect(exited).toHaveLength(2);
      for (const { queries } of exited) expect(queries()).toBe(1);
      expect(maxRunning).toBe(4);
      expect(drained.reduce((n, r) => n + r.items, 0)).toBe(41);
    } finally {
      await Promise.all(clients.map(endClient));
    }
    expect(await statuses(kind)).toEqual([{ status: 'succeeded', n: 41 }]);
    // Every lane was given back.
    const { rows } = await admin.query('SELECT count(*)::int AS held FROM ops.drain_lanes WHERE pool = $1 AND holder IS NOT NULL', [pool]);
    expect(rows).toEqual([{ held: 0 }]);
  });

  it('gives handlers only the guarded bucket: deps.env has no RAW', async () => {
    const pool = await newPool(1);
    const kind = newKind('no-raw');
    await enqueue(kind, 1);
    let seen: { envHasRaw: boolean; hasRaw: boolean; vars: string } | undefined;
    const h = handler(kind, async (items, c, deps) => {
      seen = { envHasRaw: 'RAW' in deps.env, hasRaw: typeof deps.raw?.put === 'function', vars: deps.env.LANES };
      // Type level: the unguarded bucket isn't reachable through deps.env.
      // @ts-expect-error RAW is omitted from Deps['env']
      void deps.env.RAW;
      await succeedAll(items, c, deps);
    });
    const c = await connect();
    try {
      await runLaneTick(c, env, tickOptions(pool, [h], { lanes: 1 }));
    } finally {
      await endClient(c);
    }
    expect(seen).toEqual({ envHasRaw: false, hasRaw: true, vars: env.LANES });
  });

  it('claims nothing while paused, without a single query', async () => {
    const pool = await newPool(4);
    const kind = newKind('paused');
    await enqueue(kind, 3);
    const process = vi.fn(succeedAll);
    const c = await connect();
    const { client, queries } = countingClient(c);
    try {
      const result = await runLaneTick(client, withEnv({ INGEST_PAUSE: '1' }), tickOptions(pool, [handler(kind, process)]));
      expect(result).toEqual({ lane: null, batches: 0, items: 0 });
      expect(queries()).toBe(0);
    } finally {
      await endClient(c);
    }
    expect(process).not.toHaveBeenCalled();
    expect(await statuses(kind)).toEqual([{ status: 'pending', n: 3 }]);
  });

  it('fails every claimed item back to pending, with run_after in the future, when a handler throws', async () => {
    const pool = await newPool(4);
    const kind = newKind('throws');
    await enqueue(kind, 3);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = await connect();
    try {
      const result = await runLaneTick(
        c,
        env,
        tickOptions(pool, [
          handler(
            kind,
            async (items, client) => {
              await inTransaction(client, async () => {
                await client.query('SELECT 1');
                throw new Error('parse exploded');
              });
            },
            { batch: 3 }
          ),
        ])
      );
      expect(result).toMatchObject({ batches: 1, items: 3 });
    } finally {
      await endClient(c);
    }
    const { rows } = await admin.query<{ status: string; attempts: number; claimed_by: string | null; later: boolean; last_error: string }>(
      `SELECT status, attempts, claimed_by, run_after > NOW() AS later, last_error FROM ops.work_items WHERE kind = $1`,
      [kind]
    );
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toEqual({ status: 'pending', attempts: 1, claimed_by: null, later: true, last_error: 'Error: parse exploded' });
    }
    const logged = errors.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(logged).toContainEqual(expect.objectContaining({ event: 'ingest_batch_failed', kind, items: 3, errorClass: 'Error' }));
    // The message stays in last_error, never in a log line.
    expect(errors.mock.calls.flat().join('\n')).not.toContain('parse exploded');
  });

  it('fails items a handler returned without resolving, so none stays claimed', async () => {
    const pool = await newPool(4);
    const kind = newKind('unresolved');
    await enqueue(kind, 2);
    const c = await connect();
    try {
      await runLaneTick(c, env, tickOptions(pool, [handler(kind, async () => {})]));
    } finally {
      await endClient(c);
    }
    const { rows } = await admin.query(`SELECT status, last_error FROM ops.work_items WHERE kind = $1`, [kind]);
    expect(rows).toEqual([
      { status: 'pending', last_error: expect.stringContaining('UnresolvedItemError') },
      { status: 'pending', last_error: expect.stringContaining('UnresolvedItemError') },
    ]);
  });

  it('claims one kind at a time, in priority order, so a batch never mixes kinds', async () => {
    const pool = await newPool(4);
    const first = newKind('first');
    const second = newKind('second');
    await enqueue(first, 1); // fewer than the batch: claimKinds over both kinds would top the batch up with `second`
    await enqueue(second, 3);
    const seen: string[][] = [];
    const record = (h: string): KindHandler['process'] => async (items, c, deps) => {
      seen.push([h, ...new Set(items.map((i: WorkItem) => i.kind))]);
      await succeedAll(items, c, deps);
    };
    const c = await connect();
    try {
      await runLaneTick(c, env, tickOptions(pool, [
        handler(first, record('first'), { batch: 2 }),
        handler(second, record('second'), { batch: 2 }),
      ]));
    } finally {
      await endClient(c);
    }
    expect(seen).toEqual([['first', first], ['second', second], ['second', second]]);
  });

  it('ends the invocation after one exclusive item, and starts none late', async () => {
    const pool = await newPool(4);
    const exclusive = newKind('exclusive');
    const light = newKind('light');
    await enqueue(exclusive, 2);
    await enqueue(light, 1);
    const handlers = [
      handler(exclusive, succeedAll, { batch: 1, exclusive: true }),
      handler(light, succeedAll, { batch: 1 }),
    ];
    const c = await connect();
    try {
      expect(await runLaneTick(c, env, tickOptions(pool, handlers))).toMatchObject({ batches: 1, items: 1 });
      expect(await statuses(exclusive)).toEqual([{ status: 'pending', n: 1 }, { status: 'succeeded', n: 1 }]);

      // Past 7 minutes (every reading after the start) the exclusive kind is skipped; the light kind still runs.
      let readings = 0;
      const late = await runLaneTick(c, env, tickOptions(pool, handlers, {
        now: () => new Date(readings++ === 0 ? 0 : 7 * 60_000),
      }));
      expect(late).toMatchObject({ batches: 1, items: 1 });
    } finally {
      await endClient(c);
    }
    expect(await statuses(exclusive)).toEqual([{ status: 'pending', n: 1 }, { status: 'succeeded', n: 1 }]);
    expect(await statuses(light)).toEqual([{ status: 'succeeded', n: 1 }]);
  });

  it('claims one item for an exclusive handler even when its batch is larger', async () => {
    const pool = await newPool(4);
    const exclusive = newKind('exclusive-batch');
    await enqueue(exclusive, 3);
    const sizes: number[] = [];
    const record: KindHandler['process'] = async (items, c, deps) => {
      sizes.push(items.length);
      await succeedAll(items, c, deps);
    };
    const c = await connect();
    try {
      const result = await runLaneTick(c, env, tickOptions(pool, [handler(exclusive, record, { batch: 3, exclusive: true })]));
      expect(result).toMatchObject({ batches: 1, items: 1 });
    } finally {
      await endClient(c);
    }
    expect(sizes).toEqual([1]);
    expect(await statuses(exclusive)).toEqual([{ status: 'pending', n: 2 }, { status: 'succeeded', n: 1 }]);
  });

  it('stops claiming once the wall time is spent', async () => {
    const pool = await newPool(4);
    const kind = newKind('wall');
    await enqueue(kind, 5);
    // Each batch takes 5 minutes of (fake) wall time: one at 0, one at 5, and none at 10, past 9.
    let t = 0;
    const slowBatch: KindHandler['process'] = async (items, c, deps) => {
      await succeedAll(items, c, deps);
      t += 5 * 60_000;
    };
    const c = await connect();
    try {
      const result = await runLaneTick(c, env, tickOptions(pool, [handler(kind, slowBatch, { batch: 1 })], {
        now: () => new Date(t),
      }));
      expect(result).toMatchObject({ batches: 2, items: 2 });
    } finally {
      await endClient(c);
    }
    expect(await statuses(kind)).toEqual([{ status: 'pending', n: 3 }, { status: 'succeeded', n: 2 }]);
  });

  it('INGEST_FAULT_AFTER rolls the faulted batch back completely and logs ingest_fault_injected', async () => {
    const pool = await newPool(4);
    const kind = newKind('fault');
    const parents = itName('parent');
    const children = itName('child');
    sources.push(parents, children);
    await enqueue(kind, 5); // batches of 2: k001-k002, k003-k004 (faulted), k005
    // A batch's shape: parent upserts, the fault point, child writes, succeedMany, all in one transaction.
    const h = handler(kind, async (items, c, deps) => {
      await inTransaction(c, async () => {
        const keys = items.map((i) => i.natural_key);
        await c.query(`INSERT INTO ops.source_files (source, natural_key) SELECT $1, k FROM UNNEST($2::text[]) k`, [parents, keys]);
        deps.faultPoint();
        await c.query(`INSERT INTO ops.source_files (source, natural_key) SELECT $1, k FROM UNNEST($2::text[]) k`, [children, keys]);
        expect(await succeedMany(c, items.map((i) => i.id), deps.workerId)).toBe(items.length);
      });
    });
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = await connect();
    let lane: number | null;
    try {
      ({ lane } = await runLaneTick(c, withEnv({ INGEST_FAULT_AFTER: '2' }), tickOptions(pool, [h])));
    } finally {
      await endClient(c);
    }
    const written = async (source: string) =>
      (await admin.query<{ natural_key: string }>('SELECT natural_key FROM ops.source_files WHERE source = $1 ORDER BY 1', [source]))
        .rows.map((r) => r.natural_key);
    expect(await written(parents)).toEqual(['k001', 'k002', 'k005']);
    expect(await written(children)).toEqual(['k001', 'k002', 'k005']);
    const { rows } = await admin.query(
      'SELECT natural_key, status, attempts, last_error FROM ops.work_items WHERE kind = $1 ORDER BY natural_key',
      [kind]
    );
    expect(rows).toEqual([
      { natural_key: 'k001', status: 'succeeded', attempts: 1, last_error: null },
      { natural_key: 'k002', status: 'succeeded', attempts: 1, last_error: null },
      { natural_key: 'k003', status: 'pending', attempts: 1, last_error: 'Error: INGEST_FAULT_AFTER=2: injected fault' },
      { natural_key: 'k004', status: 'pending', attempts: 1, last_error: 'Error: INGEST_FAULT_AFTER=2: injected fault' },
      { natural_key: 'k005', status: 'succeeded', attempts: 1, last_error: null },
    ]);
    const faults = warns.mock.calls.map(([line]) => JSON.parse(String(line))).filter((l) => l.event === 'ingest_fault_injected');
    expect(faults).toEqual([expect.objectContaining({ lane: lane!, kind, batch: 2 })]);
  });
});
