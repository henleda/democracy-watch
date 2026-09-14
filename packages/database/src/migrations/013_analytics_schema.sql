-- Analytics schema for rankings and deviation scores
CREATE SCHEMA IF NOT EXISTS analytics;

CREATE TABLE IF NOT EXISTS analytics.member_rankings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    member_id UUID NOT NULL REFERENCES members.members(id) ON DELETE CASCADE,
    category TEXT NOT NULL, -- 'party_alignment', 'attendance', 'deviation', 'funding_influence'
    score NUMERIC(6,2) NOT NULL,
    rank INTEGER NOT NULL,
    total_in_ranking INTEGER,
    congress INTEGER NOT NULL,
    chamber TEXT,
    calculated_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(member_id, category, congress)
);

CREATE INDEX idx_member_rankings_category ON analytics.member_rankings(category, rank);
CREATE INDEX idx_member_rankings_member ON analytics.member_rankings(member_id);
