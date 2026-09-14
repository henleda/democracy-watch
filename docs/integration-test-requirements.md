# Integration tests the unit suite cannot replace

The queue and rate limiter are covered by 78 unit tests, but a large share of those assert **SQL
strings** — `expect(sql).toMatch(/FOR UPDATE SKIP LOCKED/)`. That proves the statement says what we
intended. It proves nothing about what Postgres *does*.

This distinction is not academic here. The defining failure of this codebase was a vote-ingestion
bug that survived seven months because its test used a 3-item page against a 250 limit, so the
broken branch never executed. A test whose fixture avoids the boundary the code gets wrong is worse
than no test, because it reports safety.

An adversarial review of the queue on 2026-09-14 found a **critical** defect that every one of those
string-match tests passed straight through: `claim()` never checked `attempts < max_attempts`, and
`reapExpiredLeases()` resurrected rows unconditionally, so a work item whose worker died would be
re-claimed forever while `getQueueStats()` reported it as healthy pending work. The test asserting
`/attempts = attempts \+ 1/` proved the increment and nothing about enforcement.

These properties require a real database. Phase 1 stands up GitHub Actions with a
`pgvector/pgvector:pg17` service container running all migrations; these are its first suite.

## ops.work_items

| # | Property | Why a unit test cannot cover it |
|---|----------|--------------------------------|
| 1 | **Two concurrent workers never claim the same row.** Run N workers against M items; assert every item is claimed exactly once. | `FOR UPDATE SKIP LOCKED` is a server behaviour. A mock cannot exhibit row locking. |
| 2 | **A poison item reaches `dead` at `max_attempts`.** Drive claim → never call fail → expire lease → reap, in a loop. Assert the row is `dead` and not `pending`. | This is the exact critical defect found in review. Only a real loop over real state catches a regression. |
| 3 | **The reaper does not resurrect an exhausted row**, and a reaped row's `run_after` moves forward. | Interaction between two statements and the clock. |
| 4 | **A reaped-and-reclaimed item rejects the original worker's `succeed()`/`fail()`.** Assert the fencing guard returns false/`'lost'` and the row keeps the new owner's state. | Requires two real claims against one row. |
| 5 | **`enqueueMany` with a duplicate `natural_key` inside one batch.** Assert no error and exactly one row. | `ON CONFLICT DO NOTHING` against a row inserted earlier in the *same* statement is server semantics. Worth pinning explicitly. |
| 6 | **`enqueueMany` with an empty array**, if the short-circuit is ever removed — assert `UNNEST` of empty arrays does not error. |
| 7 | **The claim query actually uses `idx_work_items_claimable`.** `EXPLAIN` it with ~50k rows and assert an index scan, not a seq scan. | Planner behaviour. A backfill that degrades to a seq scan per claim is a silent performance cliff. |
| 8 | **Backoff arithmetic produces the intended delay.** Insert with known `attempts`, call `fail()`, assert `run_after - NOW()` lands in the expected band. | Dimensional correctness of `... * RANDOM() / 1000.0 * INTERVAL '1 second'` is exactly the kind of thing that is off by 1000× and still parses. |
| 9 | **`ORDER BY priority DESC, run_after, created_at` yields the intended order** with a mixed-priority, mixed-`run_after` set. |

## ops.rate_limit_buckets

| # | Property | Why a unit test cannot cover it |
|---|----------|--------------------------------|
| 10 | **N concurrent `tryConsume` calls against a bucket of capacity C grant exactly C.** The core claim of the whole design. | The atomicity of the conditional UPDATE is the entire mechanism. A mock returns whatever it is told. |
| 11 | **`tokens` never goes negative** and never trips `CHECK (tokens >= 0)` under contention. | A constraint violation here aborts the statement and surfaces as a spurious rate-limit denial. |
| 12 | **Lazy refill actually refills.** Set `updated_at` backwards, assert the granted balance matches `elapsed × refill_per_sec`, clamped at capacity. |
| 13 | **`blocked_until` blocks every worker**, and `penalizeBucket` never shortens a longer existing block. |
| 14 | **A bucket idle for an hour grants at most `capacity`, not an hour's worth.** The clamp is the whole reason capacity is a small burst. |
| 15 | **`NOW()` is transaction timestamp.** If any caller ever wraps these in an explicit transaction, refill freezes for its duration. Assert the single-statement path behaves, and document that callers must not wrap. *(A reviewer raised this as a defect; it was refuted for the current autocommit call pattern — but it becomes real the moment someone adds a transaction, so pin it.)* |

## Notes

- Tests 1, 2 and 10 are the three that matter most. If only three are ever written, write those.
- Test 2 encodes the critical review finding; treat it as a regression test, not a nicety.
- Drive concurrency with real parallel connections (`Promise.all` over separate clients), not a
  single client issuing sequential statements — one client cannot contend with itself.
