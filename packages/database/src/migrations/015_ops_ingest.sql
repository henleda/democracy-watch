-- Ingestion bookkeeping for M2 (docs/plans/2026-12-09-m2-ingestion.md).
CREATE TABLE ops.raw_objects (
    sha256        CHAR(64) PRIMARY KEY,
    r2_key        TEXT NOT NULL,
    bytes         BIGINT NOT NULL,
    content_type  TEXT,
    url           TEXT NOT NULL,
    etag          TEXT,
    last_modified TEXT,
    fetched_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One row per source file or page we track: its current content and the parser that last applied it.
CREATE TABLE ops.source_files (
    source           TEXT NOT NULL,            -- e.g. 'billstatus', 'house.clerk', 'fec.cn'
    natural_key      TEXT NOT NULL,            -- e.g. '119/hr/1234', 'house/2026/341'
    current_sha256   CHAR(64) REFERENCES ops.raw_objects(sha256) ON DELETE RESTRICT,
    upstream_version TEXT,                     -- size:lastmod, ETag, Last-Modified ...
    parser_version   INT NOT NULL DEFAULT 0,
    checked_at       TIMESTAMPTZ,
    changed_at       TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (source, natural_key)
);

CREATE TABLE ops.ingest_runs (
    run_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_group TEXT NOT NULL,                -- 'congress' | 'fec-2024' | 'fec-2026' | 'geo'
    phase        TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'running'
                 CHECK (status IN ('running', 'succeeded', 'failed', 'abandoned')),
    config       JSONB NOT NULL DEFAULT '{}',  -- pinned versions, scope_sha, congresses
    error        TEXT,
    started_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at  TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- The run mutex: at most one running run per source group.
CREATE UNIQUE INDEX idx_ingest_runs_one_running ON ops.ingest_runs (source_group) WHERE status = 'running';

CREATE TABLE ops.source_manifests (
    run_id         UUID NOT NULL REFERENCES ops.ingest_runs(run_id) ON DELETE CASCADE,
    source         TEXT NOT NULL,
    scope          TEXT NOT NULL,              -- e.g. '119/hr', 'senate/119/2', 'fec-2026/cn'
    expected_count BIGINT NOT NULL,
    keys_r2_key    TEXT,                       -- sorted expected keys, one per line, in R2
    raw_sha256     CHAR(64) REFERENCES ops.raw_objects(sha256) ON DELETE RESTRICT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (run_id, source, scope)
);

CREATE TABLE ops.count_assertions (
    run_id     UUID NOT NULL REFERENCES ops.ingest_runs(run_id) ON DELETE CASCADE,
    check_name TEXT NOT NULL,
    scope      TEXT NOT NULL,
    expected   BIGINT,
    actual     BIGINT,
    passed     BOOLEAN NOT NULL,
    detail     JSONB,                          -- e.g. up to 50 missing keys
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (run_id, check_name, scope)
);

-- Every upstream request, for the resume drill's "fetched exactly once" proof. Pruned after 30 days.
CREATE TABLE ops.fetch_log (
    id          BIGSERIAL PRIMARY KEY,
    run_id      UUID,
    kind        TEXT NOT NULL,
    natural_key TEXT NOT NULL,
    url         TEXT NOT NULL,
    status      INT,
    sha256      CHAR(64),
    bytes       BIGINT,
    ms          INT,
    fetched_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_fetch_log_key ON ops.fetch_log (natural_key, fetched_at);
CREATE INDEX idx_fetch_log_time ON ops.fetch_log (fetched_at);

-- Lanes are grouped in pools so tests can lease private lanes ('it.<uuid>') without touching production's.
CREATE TABLE ops.drain_lanes (
    pool             TEXT NOT NULL DEFAULT 'prod',
    lane             INT NOT NULL,
    holder           TEXT,
    lease_expires_at TIMESTAMPTZ,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (pool, lane)
);
INSERT INTO ops.drain_lanes (pool, lane) VALUES ('prod', 1), ('prod', 2), ('prod', 3), ('prod', 4)
ON CONFLICT DO NOTHING;

ALTER TABLE ops.work_items ADD COLUMN IF NOT EXISTS version TEXT;
ALTER TABLE ops.work_items ADD COLUMN IF NOT EXISTS run_id UUID;
CREATE INDEX IF NOT EXISTS idx_work_items_run ON ops.work_items (run_id, status);

-- Hosts M2 fetches from. Existing rows: congress.gov, clerk.house.gov unchanged; senate.gov and fec.gov retuned.
INSERT INTO ops.rate_limit_buckets (bucket_key, capacity, refill_per_sec, tokens) VALUES
    ('www.govinfo.gov', 8, 4.0, 8),
    ('unitedstates.github.io', 4, 2.0, 4),
    ('fec-bulk', 2, 0.5, 2),
    ('census.gov', 2, 1.0, 2),
    ('voteview.com', 2, 0.5, 2)
ON CONFLICT (bucket_key) DO NOTHING;
UPDATE ops.rate_limit_buckets SET capacity = 2, refill_per_sec = 1.0, tokens = LEAST(tokens, 2)
 WHERE bucket_key = 'senate.gov';
-- OpenFEC: 1,000/hour per key, and the 7,200/hour tier was not granted (docs/phase-0-correspondence.md).
UPDATE ops.rate_limit_buckets SET capacity = 5, refill_per_sec = 0.25, tokens = LEAST(tokens, 5)
 WHERE bucket_key = 'fec.gov';
