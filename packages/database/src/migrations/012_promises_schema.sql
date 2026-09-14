-- Promises schema for tracking campaign promises
CREATE SCHEMA IF NOT EXISTS promises;

CREATE TABLE IF NOT EXISTS promises.promises (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    member_id UUID NOT NULL REFERENCES members.members(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    source_url TEXT,
    source_type TEXT, -- 'speech', 'interview', 'campaign_site', 'debate', 'social_media'
    source_date DATE,
    policy_area TEXT,
    embedding VECTOR(1024), -- Titan Embeddings v2
    status TEXT DEFAULT 'active', -- 'active', 'fulfilled', 'broken', 'pending'
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_promises_member ON promises.promises(member_id);
CREATE INDEX idx_promises_status ON promises.promises(status);
CREATE INDEX idx_promises_embedding ON promises.promises USING hnsw (embedding vector_cosine_ops);

-- Promise sources (where a promise was found)
CREATE TABLE IF NOT EXISTS promises.promise_sources (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    promise_id UUID NOT NULL REFERENCES promises.promises(id) ON DELETE CASCADE,
    url TEXT,
    title TEXT,
    source_type TEXT NOT NULL,
    source_date DATE,
    excerpt TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_promise_sources_promise ON promises.promise_sources(promise_id);

-- Promise-vote alignments (calculated by AI)
CREATE TABLE IF NOT EXISTS promises.promise_vote_alignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    promise_id UUID NOT NULL REFERENCES promises.promises(id) ON DELETE CASCADE,
    bill_id UUID REFERENCES voting.bills(id) ON DELETE SET NULL,
    roll_call_id UUID REFERENCES voting.roll_calls(id) ON DELETE SET NULL,
    alignment_score NUMERIC(3,2) NOT NULL, -- -1 (contradicts) to 1 (aligns)
    explanation TEXT,
    confidence NUMERIC(3,2) DEFAULT 0.5,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(promise_id, roll_call_id)
);

CREATE INDEX idx_promise_vote_alignments_promise ON promises.promise_vote_alignments(promise_id);
CREATE INDEX idx_promise_vote_alignments_bill ON promises.promise_vote_alignments(bill_id);
