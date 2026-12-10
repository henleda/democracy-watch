-- The vote's description as the source prints it (House: <vote-desc>, e.g. "Providing for consideration of the bill
-- (H.R. 471) ..."). The congress link phase reads it to tell a special rule (an H RES providing for consideration of
-- another measure: procedural) from other resolutions (passage); see packages/ingest/src/vote-type-map.json.
ALTER TABLE voting.roll_calls ADD COLUMN IF NOT EXISTS vote_desc TEXT;
