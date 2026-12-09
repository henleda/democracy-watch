-- congress-legislators becomes the member source and the ID crosswalk. Historical members need terms.
ALTER TABLE members.members DROP COLUMN IF EXISTS lis_id;      -- duplicated lis_member_id (007)
ALTER TABLE members.members DROP COLUMN IF EXISTS fec_id;      -- one member has several FEC candidate ids
ALTER TABLE members.members
    ADD COLUMN IF NOT EXISTS fec_ids        TEXT[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS icpsr_id       INTEGER,
    ADD COLUMN IF NOT EXISTS wikidata_id    TEXT,
    ADD COLUMN IF NOT EXISTS ballotpedia_id TEXT,
    ADD COLUMN IF NOT EXISTS src_sha256     CHAR(64);
CREATE INDEX IF NOT EXISTS idx_members_fec_ids ON members.members USING GIN (fec_ids);
-- party/state_code/chamber/district stay NOT NULL: they are copied from the member's latest term,
-- which congress-legislators always fills for anyone serving since 2023.

CREATE TABLE members.member_terms (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    member_id          UUID NOT NULL REFERENCES members.members(id) ON DELETE CASCADE,
    chamber            TEXT NOT NULL CHECK (chamber IN ('house', 'senate')),
    state_code         CHAR(2) NOT NULL REFERENCES public.states(code),
    district           SMALLINT CHECK (district >= 0),       -- House only; 0 = at-large or delegate
    senate_class       SMALLINT CHECK (senate_class IN (1, 2, 3)),
    party              TEXT NOT NULL,
    start_date         DATE NOT NULL,
    end_date           DATE NOT NULL,
    how                TEXT,                                 -- e.g. 'appointment', 'special-election'
    party_affiliations JSONB,                                -- mid-term switches, as the source gives them
    src_sha256         CHAR(64),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (member_id, chamber, start_date)
);
CREATE INDEX idx_member_terms_dates ON members.member_terms (start_date, end_date);

ALTER TABLE members.committees ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE members.committee_memberships
    ADD COLUMN IF NOT EXISTS title      TEXT,
    ADD COLUMN IF NOT EXISTS rank       SMALLINT,
    ADD COLUMN IF NOT EXISTS side       TEXT CHECK (side IN ('majority', 'minority')),
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
