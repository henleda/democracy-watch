-- Vote-question categories. GA §8: an unmapped raw value fails the run (assertion), never silently passes.
CREATE TABLE voting.vote_types (
    code        TEXT PRIMARY KEY,
    category    TEXT NOT NULL,
    description TEXT NOT NULL
);
-- The planner re-upserts these from vote-types.ts on every run, so adding a code needs no migration window.
INSERT INTO voting.vote_types (code, category, description) VALUES
    ('passage', 'legislation', 'Passage of a bill or resolution'),
    ('amendment', 'legislation', 'Amendment'),
    ('veto_override', 'legislation', 'Veto override'),
    ('cloture', 'procedural', 'Cloture'),
    ('motion', 'procedural', 'Motion'),
    ('procedural', 'procedural', 'Other procedural question'),
    ('quorum', 'procedural', 'Quorum call'),
    ('nomination', 'nomination', 'Nomination'),
    ('conviction', 'impeachment', 'Impeachment conviction'),
    ('treaty', 'treaty', 'Treaty ratification'),
    ('election', 'election', 'Election, e.g. of the Speaker'),
    ('other', 'other', 'Other')
ON CONFLICT (code) DO NOTHING;
CREATE TABLE voting.vote_type_map (
    chamber   TEXT NOT NULL CHECK (chamber IN ('house', 'senate')),
    raw_value TEXT NOT NULL,           -- the vote question, whitespace-collapsed
    code      TEXT NOT NULL REFERENCES voting.vote_types(code),
    PRIMARY KEY (chamber, raw_value)
);

ALTER TABLE voting.roll_calls
    DROP COLUMN IF EXISTS republican_yea, DROP COLUMN IF EXISTS republican_nay,
    DROP COLUMN IF EXISTS democrat_yea,  DROP COLUMN IF EXISTS democrat_nay,
    ADD COLUMN IF NOT EXISTS vote_type_code       TEXT REFERENCES voting.vote_types(code),
    ADD COLUMN IF NOT EXISTS majority_requirement TEXT,
    ADD COLUMN IF NOT EXISTS amendment_ref        TEXT,
    ADD COLUMN IF NOT EXISTS document_ref         TEXT,   -- '{congress}/{type}/{number}' from the vote XML, e.g. '119/hr/1'
    ADD COLUMN IF NOT EXISTS src_sha256           CHAR(64),
    ADD COLUMN IF NOT EXISTS updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW();
-- vote_type keeps the raw House vote-type (YEA-AND-NAY, RECORDED VOTE, ...). Party totals move to their own table.

DROP TABLE voting.votes;           -- empty on RDS; replaced with a narrower table keyed by roll call
CREATE TABLE voting.votes (
    roll_call_id  UUID NOT NULL REFERENCES voting.roll_calls(id) ON DELETE CASCADE,
    member_id     UUID NOT NULL REFERENCES members.members(id) ON DELETE RESTRICT,
    position      TEXT NOT NULL
                  CHECK (position IN ('Yea', 'Nay', 'Present', 'Not Voting', 'Guilty', 'Not Guilty', 'Other')),
    position_raw  TEXT NOT NULL,       -- e.g. a candidate's name in a Speaker election (House 2025 roll 2)
    party_at_vote TEXT NOT NULL,       -- as printed in the vote XML: R, D, I ...
    vote_date     DATE NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (roll_call_id, member_id)
);
CREATE INDEX idx_votes_member_date ON voting.votes (member_id, vote_date DESC);

CREATE TABLE voting.roll_call_party_totals (
    roll_call_id UUID NOT NULL REFERENCES voting.roll_calls(id) ON DELETE CASCADE,
    party        TEXT NOT NULL,
    yea          INT NOT NULL,
    nay          INT NOT NULL,
    present      INT NOT NULL,
    not_voting   INT NOT NULL,
    other        INT NOT NULL,
    PRIMARY KEY (roll_call_id, party)
);

ALTER TABLE voting.bills
    ADD COLUMN IF NOT EXISTS origin_chamber     TEXT,
    ADD COLUMN IF NOT EXISTS source_update_date TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS src_sha256         CHAR(64);

CREATE TABLE voting.bill_actions (
    bill_id       UUID NOT NULL REFERENCES voting.bills(id) ON DELETE CASCADE,
    seq           INT NOT NULL,        -- position in the source file
    action_date   DATE NOT NULL,
    action_code   TEXT,
    action_type   TEXT,
    source_system TEXT,
    text          TEXT NOT NULL,
    PRIMARY KEY (bill_id, seq)
);
CREATE TABLE voting.bill_cosponsors (
    bill_id          UUID NOT NULL REFERENCES voting.bills(id) ON DELETE CASCADE,
    member_id        UUID NOT NULL REFERENCES members.members(id) ON DELETE RESTRICT,
    sponsorship_date DATE,
    withdrawn_date   DATE,
    is_original      BOOLEAN NOT NULL,
    PRIMARY KEY (bill_id, member_id)
);
CREATE INDEX idx_bill_cosponsors_member ON voting.bill_cosponsors (member_id);
CREATE TABLE voting.bill_summaries (
    bill_id      UUID NOT NULL REFERENCES voting.bills(id) ON DELETE CASCADE,
    seq          INT NOT NULL,
    version_code TEXT,
    action_date  DATE,
    action_desc  TEXT,
    update_date  TIMESTAMPTZ,
    text         TEXT NOT NULL,
    PRIMARY KEY (bill_id, seq)
);
-- The bill <-> roll call link, straight from BILLSTATUS actions/recordedVotes. Load order doesn't matter.
CREATE TABLE voting.bill_recorded_votes (
    bill_id     UUID NOT NULL REFERENCES voting.bills(id) ON DELETE CASCADE,
    chamber     TEXT NOT NULL CHECK (chamber IN ('house', 'senate')),
    congress    INT NOT NULL,
    session     INT NOT NULL,
    roll_number INT NOT NULL,
    PRIMARY KEY (bill_id, chamber, congress, session, roll_number)
);
CREATE INDEX idx_bill_recorded_votes_roll ON voting.bill_recorded_votes (chamber, congress, session, roll_number);
