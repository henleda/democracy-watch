-- FEC committee ID cache (maps candidate IDs to principal committees)
-- Used by FEC contribution ingestion to avoid repeated API calls

CREATE TABLE IF NOT EXISTS finance.fec_committee_cache (
    candidate_id TEXT PRIMARY KEY,
    committee_id TEXT NOT NULL,
    committee_name TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);
