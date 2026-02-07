# Reliable Bill Ingestion Design

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Replace chunk-based bill enrichment with per-bill processing that never times out and can be scheduled reliably.

**Architecture:** Step Functions Distributed Map processes one bill per Lambda invocation with automatic retries, rate limiting, and failure collection.

**Tech Stack:** AWS Step Functions (Distributed Map), Lambda, EventBridge, Aurora PostgreSQL

---

## Problem Statement

The current bill ingestion process fails due to Lambda timeouts:

- Lambda timeout: 15 minutes (900 seconds)
- Chunk size: 200 bills
- Each bill requires up to 3 API calls (detail + summaries + subjects)
- Some bills have large responses causing variable processing time
- When a chunk fails at bill #199, all progress is lost
- Manual intervention required to resume from failure point

**Evidence:** Congress 118 enrichment failed twice with `Sandbox.Timedout` after processing ~19,000 bills, requiring manual restart each time.

---

## Solution: Per-Bill Processing with Distributed Map

### Architecture Overview

```
┌─────────────────────────────────────────────────────────┐
│  Step Function: Bill Enrichment                         │
│                                                         │
│  ┌──────────────┐    ┌────────────────────────────────┐│
│  │ Discovery    │───▶│ Distributed Map                ││
│  │ Lambda       │    │ (MaxConcurrency: 2)            ││
│  │              │    │                                ││
│  │ Returns:     │    │  ┌─────┐ ┌─────┐ ┌─────┐      ││
│  │ [{bill},...] │    │  │Bill1│ │Bill2│ │Bill3│ ...  ││
│  └──────────────┘    │  └──────┘ └─────┘ └─────┘      ││
│                      │     │        │        │        ││
│                      │     ▼        ▼        ▼        ││
│                      │  ┌─────────────────────────────┐│
│                      │  │ Enrich Lambda (per bill)    ││
│                      │  │ - Fetch detail              ││
│                      │  │ - Fetch summaries           ││
│                      │  │ - Fetch subjects            ││
│                      │  │ - Upsert to DB              ││
│                      │  └─────────────────────────────┘│
│                      └────────────────────────────────┘│
└─────────────────────────────────────────────────────────┘
```

**Two phases:**

1. **Discovery** - Query database for bills needing enrichment
2. **Distributed Map** - Process each bill individually with retries

---

## Component Details

### Discovery Lambda

Determines which bills need processing. Supports two modes:

**Mode A: Backfill (one-time)**
```sql
SELECT congress, bill_type, bill_number
FROM voting.bills
WHERE enriched_at IS NULL
  AND enrichment_status = 'pending'
ORDER BY congress DESC, bill_number
```

**Mode B: Incremental (scheduled)**
```sql
SELECT congress, bill_type, bill_number
FROM voting.bills
WHERE updated_at > (NOW() - INTERVAL '24 hours')
  AND (enriched_at IS NULL OR updated_at > enriched_at)
ORDER BY updated_at DESC
```

**Output format:**
```json
{
  "bills": [
    {"congress": 119, "type": "hr", "number": 1},
    {"congress": 119, "type": "hr", "number": 2}
  ],
  "totalCount": 1523
}
```

**Benefits:**
- Queries our database, not Congress.gov (fast)
- Precise control over what needs processing
- Supports resumption (only unenriched bills selected)

---

### Per-Bill Enrichment Lambda

A focused Lambda that processes exactly one bill.

**Input:**
```json
{"congress": 119, "type": "hr", "number": 1}
```

**Processing steps:**
1. Fetch bill detail from Congress.gov (`/bill/{congress}/{type}/{number}`)
2. Fetch summaries if available (`/bill/{congress}/{type}/{number}/summaries`)
3. Fetch subjects if available (`/bill/{congress}/{type}/{number}/subjects`)
4. Upsert to database with all enriched fields
5. Update `enriched_at` timestamp and `enrichment_status`

**Output:**
```json
{
  "success": true,
  "bill": "hr-119-1",
  "enriched": {
    "summary": true,
    "sponsor": true,
    "policyArea": true,
    "subjects": 12
  }
}
```

**Error handling:**
| Error | Action |
|-------|--------|
| Congress.gov 404 | Mark `enrichment_status = 'not_found'`, return success |
| Congress.gov 429 (rate limit) | Throw error, Step Functions retries |
| DB error | Throw error, Step Functions retries |
| Timeout | Step Functions automatic retry |

**Lambda configuration:**
- Memory: 256MB
- Timeout: 60 seconds
- No batch processing, no loops, no chunking

---

### Step Functions Configuration

**Distributed Map settings:**
```typescript
{
  MaxConcurrency: 2,              // ~2.8 req/sec, under 5,000/hr limit
  ToleratedFailurePercentage: 10, // Allow up to 10% failures
  ItemBatchSize: 1,               // One bill per invocation
}
```

**Retry configuration (per item):**
```typescript
{
  ErrorEquals: [
    "Lambda.ServiceException",
    "Lambda.TooManyRequestsException",
    "States.TaskFailed"
  ],
  IntervalSeconds: 5,
  MaxAttempts: 3,
  BackoffRate: 2.0,  // 5s → 10s → 20s
}
```

**Catch configuration:**
```typescript
{
  ErrorEquals: ["States.ALL"],
  ResultPath: "$.error",
  Next: "RecordFailure"  // Log failed bill for manual review
}
```

**Result handling:**
- Successful items → Counted in final summary
- Failed items → Collected in `failedItems` array

**Timing estimates:**
| Congress | Bills | Concurrency | Time per bill | Total time |
|----------|-------|-------------|---------------|------------|
| 119 | ~13,000 | 2 | ~3s | ~5.4 hours |
| 118 | ~15,000 | 2 | ~3s | ~6.25 hours |

---

### Database Schema Changes

**Migration:**
```sql
-- Add tracking columns
ALTER TABLE voting.bills
ADD COLUMN IF NOT EXISTS enriched_at TIMESTAMPTZ,
ADD COLUMN IF NOT EXISTS enrichment_status TEXT DEFAULT 'pending';

-- Index for backfill discovery (fast lookup of unenriched bills)
CREATE INDEX IF NOT EXISTS idx_bills_enrichment_pending
ON voting.bills (congress, bill_type, bill_number)
WHERE enriched_at IS NULL;

-- Index for incremental discovery
CREATE INDEX IF NOT EXISTS idx_bills_needs_enrichment
ON voting.bills (updated_at)
WHERE enriched_at IS NULL OR enriched_at < updated_at;
```

**Enrichment status values:**
| Status | Meaning |
|--------|---------|
| `pending` | Not yet enriched |
| `complete` | Successfully enriched |
| `not_found` | Bill doesn't exist in Congress.gov (404) |
| `partial` | Enriched but missing some data |

---

### Scheduling & Operations

**EventBridge Schedule:**
```
Daily at 2:00 AM UTC:
  → Start Bill Enrichment Step Function
  → Input: {"mode": "incremental", "congress": 119}
```

**Manual triggers:**
```bash
# Backfill all unenriched bills for Congress 118
aws stepfunctions start-execution \
  --state-machine-arn arn:aws:states:us-east-1:...:bill-enrichment-prod \
  --input '{"mode": "backfill", "congress": 118}'

# Backfill for Congress 119
aws stepfunctions start-execution \
  --state-machine-arn arn:aws:states:us-east-1:...:bill-enrichment-prod \
  --input '{"mode": "backfill", "congress": 119}'
```

**Monitoring:**
- CloudWatch Dashboard: Success rate, duration, failed bills count
- Alarm: If >10% failures, alert via SNS
- Query for stuck bills after run completes

**Operational queries:**
```sql
-- Check unenriched bills by congress
SELECT congress, enrichment_status, COUNT(*)
FROM voting.bills
GROUP BY congress, enrichment_status
ORDER BY congress DESC;

-- Find bills stuck in pending (failed multiple times)
SELECT congress, bill_type, bill_number, updated_at
FROM voting.bills
WHERE enrichment_status = 'pending'
  AND updated_at < NOW() - INTERVAL '2 days'
ORDER BY updated_at;

-- Reset failed bills for retry
UPDATE voting.bills
SET enrichment_status = 'pending'
WHERE enrichment_status = 'pending'
  AND updated_at < NOW() - INTERVAL '2 days';
```

---

## Cost Analysis

**Step Functions (Standard Workflows):**
- $0.025 per 1,000 state transitions
- 15,000 bills × 4 transitions = 60,000 transitions
- **$1.50 per Congress**

**Lambda:**
- 15,000 invocations (under 1M free tier)
- 15,000 × 3s × 0.25GB = 11,250 GB-seconds (under 400K free tier)
- **$0 (free tier)**

**Total per backfill run:** ~$3.00 for both congresses

**Daily incremental:** <$0.01/day (10-50 bills)

---

## Files to Create/Modify

| File | Action | Purpose |
|------|--------|---------|
| `packages/database/migrations/XXX_add_bill_enrichment_tracking.sql` | CREATE | Add enriched_at, enrichment_status columns |
| `packages/ingestion/src/congress/bill-discovery.ts` | CREATE | Discovery Lambda handler |
| `packages/ingestion/src/congress/bill-enrich.ts` | CREATE | Per-bill enrichment Lambda |
| `packages/infrastructure/src/stacks/orchestration-stack.ts` | MODIFY | Add new Step Function with Distributed Map |
| `packages/infrastructure/src/stacks/ingestion-stack.ts` | MODIFY | Add new Lambda handlers |

---

## Implementation Order

1. **Database migration** - Add tracking columns and indexes
2. **Discovery Lambda** - Query for bills needing enrichment
3. **Enrich Lambda** - Process single bill with Congress.gov API
4. **Step Functions** - Wire up Distributed Map with retries
5. **Deploy & test on dev** - Run backfill for small subset
6. **Deploy to prod** - Run full backfill for Congress 118 + 119
7. **Add EventBridge schedule** - Daily incremental runs

---

## Verification

### After deployment:
```bash
# Start backfill for Congress 119
aws stepfunctions start-execution \
  --state-machine-arn arn:aws:states:us-east-1:...:bill-enrichment-prod \
  --input '{"mode": "backfill", "congress": 119}'
```

### Monitor progress:
```bash
# Check execution status
aws stepfunctions describe-execution \
  --execution-arn arn:aws:states:us-east-1:...:execution:...
```

### Verify enrichment:
```sql
-- Should show decreasing 'pending' count over time
SELECT enrichment_status, COUNT(*)
FROM voting.bills
WHERE congress = 119
GROUP BY enrichment_status;

-- Spot check enriched bill
SELECT title, summary, sponsor_id, enriched_at
FROM voting.bills
WHERE congress = 119 AND bill_type = 'hr' AND bill_number = 1;
```

### Verify on website:
- Navigate to a bill detail page
- Confirm summary, sponsor, and policy area are displayed
- Confirm "View Full Text" link works

---

## Rollback Plan

If issues arise:
1. Stop the Step Function execution
2. The old chunk-based ingestion still exists and can be used
3. No data loss - enriched bills remain enriched
4. Reset stuck bills: `UPDATE voting.bills SET enrichment_status = 'pending' WHERE ...`
