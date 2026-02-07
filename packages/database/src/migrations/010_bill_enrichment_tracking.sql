-- Migration: Add enrichment tracking columns to voting.bills
-- These columns support idempotent bill enrichment and failure tracking

-- Add tracking columns
ALTER TABLE voting.bills
ADD COLUMN IF NOT EXISTS enriched_at TIMESTAMPTZ,
ADD COLUMN IF NOT EXISTS enrichment_status TEXT DEFAULT 'pending';

-- Add check constraint for valid status values (idempotent)
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_enrichment_status'
        AND conrelid = 'voting.bills'::regclass
    ) THEN
        ALTER TABLE voting.bills
        ADD CONSTRAINT chk_enrichment_status
        CHECK (enrichment_status IN ('pending', 'complete', 'not_found', 'partial'));
    END IF;
END $$;

-- Index for backfill discovery (fast lookup of unenriched bills)
CREATE INDEX IF NOT EXISTS idx_bills_enrichment_pending
ON voting.bills (congress, bill_type, bill_number)
WHERE enriched_at IS NULL;

-- Index for incremental discovery
CREATE INDEX IF NOT EXISTS idx_bills_needs_enrichment
ON voting.bills (updated_at)
WHERE enriched_at IS NULL OR enriched_at < updated_at;
