-- Durable work queue and distributed rate limiting.
--
-- This replaces two things that failed in the previous architecture:
--
--   1. Step Functions as the checkpoint. Standard workflows cap execution
--      history at 25,000 events (~5,000 task items); 32,000 bills as an inline
--      Map is ~160,000 events, so a backfill failed mid-run after hours of work
--      with no resumable state. Here the TABLE is the checkpoint: a restart
--      resumes from `WHERE status = 'pending'` and nothing is lost.
--
--   2. In-process rate limiting. Both API clients spaced requests with a
--      per-instance `setTimeout`, which coordinates nothing across concurrent
--      workers -- two Lambdas each politely waiting 720ms still issued 10,000
--      req/hr against a 5,000/hr budget. The token bucket below is shared
--      state, so N workers share one budget.
--
-- Idempotency is the UNIQUE(kind, natural_key) constraint, not application
-- logic: enqueueing the same unit of work twice is a no-op by construction.

CREATE SCHEMA IF NOT EXISTS ops;

-- ---------------------------------------------------------------------------
-- Work items
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ops.work_items (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    -- What kind of job this is, e.g. 'congress.bill.fetch', 'fec.contributions'.
    -- One healthchecks.io check per kind, so keep these stable and meaningful.
    kind            TEXT NOT NULL,

    -- Stable identity of the unit of work within its kind, e.g. '118/hr/1234'.
    -- This is the idempotency key. See the UNIQUE constraint below.
    natural_key     TEXT NOT NULL,

    status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'claimed', 'succeeded', 'dead')),

    payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
    result          JSONB,

    -- Higher runs first. Lets a targeted re-run jump ahead of a backfill.
    priority        INT NOT NULL DEFAULT 0,

    attempts        INT NOT NULL DEFAULT 0,
    max_attempts    INT NOT NULL DEFAULT 5,

    -- Not eligible to be claimed before this. Retry backoff sets it forward.
    run_after       TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Lease. A worker holds a claim only until lease_expires_at; the reaper
    -- returns anything past that to 'pending'. This is what makes a killed
    -- container (`fly deploy` mid-tick, OOM, spot reclaim) self-healing
    -- instead of stranding rows in 'claimed' forever.
    claimed_at      TIMESTAMPTZ,
    lease_expires_at TIMESTAMPTZ,
    claimed_by      TEXT,

    last_error      TEXT,

    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Enqueue the same work twice and the second is a no-op.
    UNIQUE (kind, natural_key)
);

-- The claim query's index: pending rows of one kind, in run order.
-- Partial, because claimed/succeeded/dead rows are never claim candidates and
-- succeeded rows will vastly outnumber pending ones after a backfill.
CREATE INDEX IF NOT EXISTS idx_work_items_claimable
    ON ops.work_items (kind, priority DESC, run_after, created_at)
    WHERE status = 'pending';

-- The reaper's index: expired leases only.
CREATE INDEX IF NOT EXISTS idx_work_items_expired_leases
    ON ops.work_items (lease_expires_at)
    WHERE status = 'claimed';

-- Operational queries: "how is kind X doing", staleness alarms.
CREATE INDEX IF NOT EXISTS idx_work_items_kind_status
    ON ops.work_items (kind, status);

COMMENT ON TABLE ops.work_items IS
    'Durable work queue. The table is the checkpoint: restart resumes from status=pending.';
COMMENT ON COLUMN ops.work_items.natural_key IS
    'Idempotency key within kind. UNIQUE(kind, natural_key) makes re-enqueue a no-op.';
COMMENT ON COLUMN ops.work_items.lease_expires_at IS
    'Claim expiry. reapExpiredLeases() returns rows past this to pending, or
     dead-letters them if attempts are exhausted.';
COMMENT ON COLUMN ops.work_items.attempts IS
    'Incremented at CLAIM time so a worker that dies without reporting still
     burns an attempt. Enforced in three places -- claim() will not hand out a
     row at max_attempts, reapExpiredLeases() dead-letters one, and fail()
     dead-letters one. Enforcing it only in fail() is useless precisely for the
     dying-worker case the lease exists to handle.';

-- ---------------------------------------------------------------------------
-- Token buckets (distributed rate limiting)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ops.rate_limit_buckets (
    bucket_key      TEXT PRIMARY KEY,

    -- Burst size. Tokens never accumulate beyond this.
    capacity        NUMERIC NOT NULL CHECK (capacity > 0),

    -- Sustained rate. Congress.gov at 5,000/hr => 1.3889.
    -- FEC at 1,000/hr => 0.2778, or 2.0 once the 7,200/hr tier is granted.
    refill_per_sec  NUMERIC NOT NULL CHECK (refill_per_sec > 0),

    -- Current balance. Refill is computed lazily from updated_at on each
    -- consume, so no background process is needed to top this up.
    tokens          NUMERIC NOT NULL,

    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Set when an upstream returns 429. Until this passes, NO worker may take a
    -- token. Without it, only the worker that saw the 429 backs off while every
    -- other worker keeps issuing at full rate -- i.e. the distributed limiter is
    -- bypassed at exactly the moment it is needed.
    blocked_until   TIMESTAMPTZ,

    CHECK (tokens >= 0)
);

COMMENT ON TABLE ops.rate_limit_buckets IS
    'Shared token buckets. Lazily refilled on consume; no background topping-up.';
COMMENT ON COLUMN ops.rate_limit_buckets.blocked_until IS
    'Set on a 429. Blocks ALL workers, not just the one that saw the throttle.';

-- Seed the three external APIs. Capacity is deliberately a small burst rather
-- than a full hour's budget: a cold bucket that has been idle for an hour
-- should not permit 5,000 immediate requests.
INSERT INTO ops.rate_limit_buckets (bucket_key, capacity, refill_per_sec, tokens)
VALUES
    -- Congress.gov: 5,000/hr = 1.3889/s
    ('congress.gov', 20, 1.3889, 20),
    -- FEC: 1,000/hr = 0.2778/s. Raise to 2.0 when api.data.gov grants the
    -- 7,200/hr tier -- see docs/phase-0-correspondence.md item 1.
    ('fec.gov', 10, 0.2778, 10),
    -- House/Senate Clerk XML: no published limit; ~2/s is courteous.
    ('clerk.house.gov', 5, 2.0, 5),
    ('senate.gov', 5, 2.0, 5)
ON CONFLICT (bucket_key) DO NOTHING;
