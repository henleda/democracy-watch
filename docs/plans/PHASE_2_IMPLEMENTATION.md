# Phase 2 Implementation Plan: Finance → Platforms → Senate Disclosures

## Context

Phase 1 is complete: Aurora PostgreSQL with pgvector, Congress.gov data ingestion (members, bills, votes), API Gateway + Lambda, Next.js frontend — all deployed. Phase 2 adds three data dimensions. Reordered from the original plan to prioritize **campaign finance first** (highest user-visible impact, schema already exists).

---

## 2A. Campaign Finance (Workstream 1)

### What already exists:
- **Migration 005**: `finance.*` schema (9 tables) — deployed but empty
- **Industry taxonomy seed**: 17 sectors, 52 industries — ready to INSERT
- **FEC API key secret**: Already in SecretsStack (`fecApiKeySecret`)
- **AI classification prompt**: Fully documented at `docs/INDUSTRY_CLASSIFICATION_PROMPT.md`
- **Pipeline spec**: 532-line doc at `docs/FINANCE_PIPELINE.md`
- **Congress ingestion pattern**: `packages/ingestion/src/congress/client.ts` to follow

### Step 2A.1: FEC API Client

**Create:**
- `packages/ingestion/src/fec/client.ts` — FecApiClient class
- `packages/ingestion/src/fec/types.ts` — FEC response types

**Key implementation:**
- Rate limit: 1000/hr (~3.6s between requests)
- Pagination: `last_index` cursor (not offset-based)
- Primary endpoint: Schedule A (individual contributions)
- Follow `CongressApiClient` pattern: constructor, rate limiter, retry logic

### Step 2A.2: FEC Ingestion Lambda

**Create:**
- `packages/ingestion/src/ingest-fec.ts` — Lambda handler
- `packages/ingestion/src/fec/contributions.ts` — Contribution ingestion logic
- `packages/ingestion/src/fec/id-crosswalk.ts` — FEC candidate_id → bioguide_id resolution

**Event shape:**
```typescript
{ mode: 'full' | 'incremental', cycle?: number, candidateIds?: string[] }
```

**Flow:** Fetch FEC contributions → UPSERT into `finance.raw_contributions` → resolve bioguide_id via crosswalk

**ID Crosswalk Strategy:**
- First, check `finance.id_crosswalk` for existing mapping
- If not found, query `members.members` by fec_id field
- Store mapping with confidence level ('exact', 'fuzzy', 'unknown')
- Log unmapped candidate_ids for manual resolution

### Step 2A.3: AI Classification Lambda

**New package setup for `packages/ai/`** (currently empty stub):
- `packages/ai/package.json` — deps: `@aws-sdk/client-bedrock-runtime`, `@democracy-watch/shared`
- `packages/ai/tsconfig.json`
- `packages/ai/src/classify-donors.ts` — Lambda handler
- `packages/ai/src/bedrock/client.ts` — Bedrock Runtime wrapper
- `packages/ai/src/classification/pre-rules.ts` — RETIRED, HOMEMAKER, etc. (~15% of donors)
- `packages/ai/src/classification/cache.ts` — Classification cache read/write (target: 70% hit rate)
- `packages/ai/src/classification/prompt.ts` — Prompt builder from documented template

**Flow:**
1. Fetch unclassified contributions (batch of 500)
2. Normalize employer+occupation → cache key
3. Check `finance.classification_cache` (~70% hit)
4. Uncached: batch 50 at a time → Claude Haiku via Bedrock
5. Parse response, validate industry codes against `finance.ref_industries`
6. Insert into `finance.classified_contributions` + update cache
7. Confidence thresholds: ≥0.85 accept, 0.60-0.84 flag, <0.60 manual review

### Step 2A.4: Aggregation Functions

**Create:**
- `packages/database/src/migrations/011_finance_aggregation_functions.sql` — SQL stored procedures
- `packages/ingestion/src/fec/aggregate.ts` — Lambda to trigger aggregation

**SQL functions:**
- `finance.refresh_member_industry_totals(cycle)` — SUM contributions by member x industry
- `finance.refresh_member_funding_summary(cycle)` — Total raised, small/large donor %, HHI
- `finance.calculate_chamber_percentiles(cycle)` — Rank members within chamber

### Step 2A.5: Funding API Endpoints

**Create:**
- `packages/api/src/services/finance-service.ts` — Finance service
- `packages/api/src/finance.ts` — Lambda handler (or add routes to existing members handler)
- `packages/shared/src/types/finance.ts` — TypeScript interfaces

**Endpoints:**
```
GET /members/{memberId}/funding?cycle=2024             → MemberFundingSummary
GET /members/{memberId}/funding/industries?cycle=2024  → MemberIndustryTotal[]
GET /members/{memberId}/funding/donors?cycle=2024      → TopDonor[]
```

### Step 2A.6: Frontend Funding Display

**Create:**
- `packages/web/src/components/funding/FundingSummaryCard.tsx`
- `packages/web/src/components/funding/IndustryBreakdownChart.tsx`
- `packages/web/src/components/funding/TopDonorsTable.tsx`
- Add funding tab/section to member detail page

### Step 2A.7: CDK Updates

**Modify:**
- `packages/infrastructure/src/stacks/ingestion-stack.ts` — Add FEC ingestion Lambda + daily EventBridge schedule

**Create:**
- `packages/infrastructure/src/stacks/ai-stack.ts` — AI Lambda + Bedrock permissions + classification EventBridge schedule

**Modify:**
- `packages/infrastructure/src/app.ts` — Wire AiStack into deployment

### Dependency chain:
```
2A.1 FEC Client → 2A.2 FEC Ingestion → 2A.3 AI Classification → 2A.4 Aggregation → 2A.5 API → 2A.6 Frontend
                                                                                           ↑
2A.7 CDK (can be built alongside, deployed at end) ────────────────────────────────────────┘
```

### Success criteria:
- FEC contributions ingested for 2024 cycle for all current members
- Classification cache hit rate >60% within 48 hours
- Member detail pages show top funding industries and donors
- Aggregation runs complete in <5 minutes

---

## 2B. Party Platforms (Workstream 2)

### Step 2B.1: Platforms Schema Migration

**Create:** `packages/database/src/migrations/012_platforms_schema.sql`

**Tables:**
- `platforms.platforms` — Party platform documents (party, year, full_text)
- `platforms.planks` — Individual policy positions with `embedding vector(1024)`
- `platforms.member_platform_alignment` — Alignment scores per member per platform

### Step 2B.2: Platform Ingestion

**Create:**
- `packages/ingestion/src/platforms/ingest-platform.ts` — Lambda handler
- `packages/ingestion/src/platforms/parser.ts` — Parse platform docs into planks

**Data:** Load 2024 GOP and DNC platform documents, parse into ~40-60 planks each.

### Step 2B.3: Embedding Generation

**Create:** `packages/ai/src/generate-embeddings.ts` — Bedrock Titan Embeddings v2 (1024-dim)

Generate embeddings for all planks. Store in `platforms.planks.embedding`.

### Step 2B.4: Alignment Score Calculation

**Create:**
- `packages/ai/src/calculate-alignment.ts`
- `packages/database/src/migrations/013_alignment_functions.sql`

**Algorithm:** For each member: find votes on bills semantically similar to platform planks → compare vote position to platform stance → aggregate into alignment_score (0-100).

### Step 2B.5: Platform API + Frontend

**Create:**
- `packages/api/src/services/platform-service.ts`
- `packages/web/src/components/alignment/PlatformAlignmentCard.tsx`

**Endpoints:**
```
GET /platforms?year=2024
GET /members/{memberId}/platform-alignment?year=2024
```

### Success criteria:
- 80-120 planks across both 2024 platforms
- All current members have alignment scores
- Same-party members average >70% alignment

---

## 2C. Senate Financial Disclosures (Workstream 3)

### Step 2C.1: Personal Finance Schema

**Create:** `packages/database/src/migrations/014_personal_finance_schema.sql`

**Tables:**
- `personal_finance.disclosure_reports` — Filing metadata
- `personal_finance.holdings` — Assets with value ranges
- `personal_finance.transactions` — Individual trades
- `personal_finance.liabilities` — Debts
- `personal_finance.net_worth_estimates` — Calculated midpoints

### Step 2C.2: Senate eFD Scraper

**Create:**
- `packages/ingestion/src/senate-disclosure/scrape.ts` — Playwright headless browser
- Target: `efdsearch.senate.gov`
- Download HTML reports to S3

### Step 2C.3: HTML Parser

**Create:**
- `packages/ingestion/src/senate-disclosure/parse-html.ts` — Cheerio/JSDOM parser
- Extract Part 3 (Assets), Part 7 (Liabilities)
- Parse value ranges ("$50,001 - $100,000" → low/high)
- Calculate net worth: SUM(asset midpoints) - SUM(liability midpoints)

### Step 2C.4: Net Worth API + Frontend

**Create:**
- `packages/api/src/services/disclosure-service.ts`
- `packages/web/src/components/disclosure/NetWorthCard.tsx`

**Endpoints:**
```
GET /members/{memberId}/net-worth?year=2023
GET /rankings/net-worth?year=2023
```

### Success criteria:
- 90+ of 100 senators have net worth estimates
- Senator profiles show estimated net worth range
- Year-over-year change where 2022+2023 data exists

---

## Verification (Full Phase 2)

1. **Finance:** Pick 5 well-known members → verify funding totals approximate publicly available data
2. **Platforms:** Spot-check 10 alignment scores — same-party members should score higher
3. **Disclosures:** Compare 5 senator net worth estimates against published reports
4. **API:** All new endpoints return <500ms p95 latency
5. **Frontend:** All new components render without errors, responsive on mobile
6. **Tests:** All new code has unit tests, `pnpm test` passes across all packages
