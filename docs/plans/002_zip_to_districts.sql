-- Migration: Add zip_to_districts table for multi-district zip code support
-- Run after: Initial schema creation
-- Purpose: Maps zip codes to potentially multiple congressional districts

BEGIN;

-- Create the zip-to-districts mapping table
CREATE TABLE IF NOT EXISTS members.zip_to_districts (
  id SERIAL PRIMARY KEY,
  
  -- Geographic identifiers
  zip_code VARCHAR(5) NOT NULL,
  state_code VARCHAR(2) NOT NULL,
  district_number INTEGER NOT NULL,
  district_id VARCHAR(10) NOT NULL,  -- Format: "TX-21", "CA-32", etc.
  
  -- For at-large districts (AK, WY, VT, etc.)
  is_at_large BOOLEAN DEFAULT FALSE,
  
  -- Metadata
  source VARCHAR(50) DEFAULT 'census_zcta',
  census_year INTEGER DEFAULT 2020,
  effective_date DATE NOT NULL DEFAULT '2023-01-03',  -- 118th Congress start
  
  -- Audit
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  
  -- Constraints
  CONSTRAINT unique_zip_district UNIQUE (zip_code, district_id),
  CONSTRAINT valid_zip_format CHECK (zip_code ~ '^\d{5}$'),
  CONSTRAINT valid_state_code CHECK (state_code ~ '^[A-Z]{2}$')
);

-- Performance indexes
CREATE INDEX idx_zip_to_districts_zip 
  ON members.zip_to_districts(zip_code);

CREATE INDEX idx_zip_to_districts_state 
  ON members.zip_to_districts(state_code);

CREATE INDEX idx_zip_to_districts_district 
  ON members.zip_to_districts(district_id);

-- Composite index for common query pattern
CREATE INDEX idx_zip_to_districts_zip_state 
  ON members.zip_to_districts(zip_code, state_code);

-- Add comment for documentation
COMMENT ON TABLE members.zip_to_districts IS 
  'Maps ZIP codes to congressional districts. A single ZIP code may span multiple districts.';

COMMENT ON COLUMN members.zip_to_districts.district_id IS 
  'Format: STATE-DISTRICT (e.g., TX-21). For at-large: STATE-AL (e.g., AK-AL)';

-- Function to get districts for a zip code
CREATE OR REPLACE FUNCTION members.get_districts_for_zip(p_zip_code VARCHAR(5))
RETURNS TABLE (
  district_id VARCHAR(10),
  state_code VARCHAR(2),
  district_number INTEGER,
  is_at_large BOOLEAN
) AS $$
BEGIN
  RETURN QUERY
  SELECT 
    z.district_id,
    z.state_code,
    z.district_number,
    z.is_at_large
  FROM members.zip_to_districts z
  WHERE z.zip_code = p_zip_code
  ORDER BY z.district_number;
END;
$$ LANGUAGE plpgsql STABLE;

-- Function to get all representatives for a zip code
CREATE OR REPLACE FUNCTION members.get_representatives_for_zip(p_zip_code VARCHAR(5))
RETURNS TABLE (
  member_id UUID,
  bioguide_id VARCHAR(20),
  first_name VARCHAR(100),
  last_name VARCHAR(100),
  party VARCHAR(50),
  chamber VARCHAR(20),
  state VARCHAR(2),
  district_id VARCHAR(10),
  district_number INTEGER,
  photo_url TEXT,
  is_multi_district_zip BOOLEAN
) AS $$
DECLARE
  district_count INTEGER;
BEGIN
  -- Count how many districts this zip spans
  SELECT COUNT(DISTINCT z.district_id) INTO district_count
  FROM members.zip_to_districts z
  WHERE z.zip_code = p_zip_code;
  
  RETURN QUERY
  SELECT 
    m.id as member_id,
    m.bioguide_id,
    m.first_name,
    m.last_name,
    m.party,
    m.chamber,
    m.state,
    z.district_id,
    z.district_number,
    m.photo_url,
    (district_count > 1) as is_multi_district_zip
  FROM members.zip_to_districts z
  JOIN members.members m ON (
    m.state = z.state_code 
    AND (
      -- Senators match by state only
      (m.chamber = 'senate')
      OR 
      -- House members match by district
      (m.chamber = 'house' AND m.district = z.district_number)
      OR
      -- At-large districts
      (m.chamber = 'house' AND z.is_at_large AND m.district IS NULL)
    )
  )
  WHERE z.zip_code = p_zip_code
    AND m.end_date IS NULL  -- Current term only
  ORDER BY 
    m.chamber DESC,  -- Senators first
    m.last_name;
END;
$$ LANGUAGE plpgsql STABLE;

-- Insert sample data for testing (Dan's example)
INSERT INTO members.zip_to_districts (zip_code, state_code, district_number, district_id, effective_date)
VALUES 
  ('78209', 'TX', 21, 'TX-21', '2023-01-03'),
  ('78209', 'TX', 35, 'TX-35', '2023-01-03')
ON CONFLICT (zip_code, district_id) DO NOTHING;

-- Trigger to update updated_at timestamp
CREATE OR REPLACE FUNCTION members.update_zip_districts_timestamp()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trigger_zip_districts_updated
  BEFORE UPDATE ON members.zip_to_districts
  FOR EACH ROW
  EXECUTE FUNCTION members.update_zip_districts_timestamp();

COMMIT;
