# Phase 1 Cleanup Plan

## Context

Phase 1 (Foundation) is ~90% complete. Three items remain before moving to Phase 2: merging the Google Civic API branch, verifying EventBridge scheduling, and adding targeted test coverage to the API and ingestion packages.

---

## 1A. Merge `prod/multi-district-zip` → `main`

Main has zero commits since the branch point — this is a clean fast-forward merge.

**Steps:**
1. `git checkout main`
2. `git merge --ff-only prod/multi-district-zip`
3. `pnpm install && pnpm build`
4. `pnpm --filter web test` (verify 2 test files pass)
5. `git push origin main`
6. Delete branch: `git branch -d prod/multi-district-zip`

**Files merged (16 files, +1722/-222 lines):**
- New: `packages/api/src/clients/google-civic-client.ts`
- New: `packages/web/src/components/AddressConfirmForm.tsx`
- New: `packages/web/vitest.config.mts`, `vitest.setup.ts`
- New: 2 test files (`MemberCard.test.tsx`, `AddressConfirmForm.test.tsx`)
- Modified: `member-service.ts`, `members.ts` handler, `api-stack.ts`, `secrets-stack.ts`, `api.ts`, zip page

---

## 1B. EventBridge Verification

An EventBridge schedule **already exists** in `ingestion-stack.ts:92-105`:
- Rule: `democracy-watch-congress-sync-{envName}`
- Schedule: `rate(4 hours)`, prod-only
- Target: `ingestCongressHandler` Lambda with `{ mode: "incremental", source: "scheduled" }`

Step Functions (full ingestion, house/senate votes, bill details) are manual-trigger only — this is **by design** since they're for one-off operations and backfills, not recurring sync.

**Verification steps:**
1. `aws events describe-rule --name democracy-watch-congress-sync-prod` — confirm State is ENABLED
2. `aws events list-targets-by-rule --rule democracy-watch-congress-sync-prod` — confirm target Lambda and payload
3. Check recent CloudWatch logs for scheduled invocations: `aws logs tail /aws/lambda/democracy-watch-ingest-congress-prod --since 1d --filter-pattern "scheduled"`
4. Check DLQ is empty: `aws sqs get-queue-attributes` on the ingestion DLQ

**If issues found:** Redeploy `IngestionStack` via `cdk deploy`.

---

## 1C. Targeted Testing (API + Ingestion packages)

Add vitest to `api` and `ingestion` packages. Test service/business logic, mock DB and external APIs.

### API Package (~9 test files)

**Setup files to create:**
- `packages/api/vitest.config.mts` (follow web package pattern)
- `packages/api/vitest.setup.ts` (mock env vars)
- Add `vitest` to `devDependencies`, add `test`/`test:watch` scripts

**Test files to create in `packages/api/src/services/__tests__/`:**

| File | Tests | Mocks |
|------|-------|-------|
| `member-service.list.test.ts` | `listMembers()` — pagination, state/party/chamber filters | `query()` |
| `member-service.get-by-id.test.ts` | `getMemberById()` — found, not found, DB error | `query()` |
| `member-service.zip.test.ts` | `getMembersByZip()` — single district, multi-district, not found | `query()` |
| `member-service.confirm.test.ts` | `confirmDistrict()` — Google Civic success, fallback | `GoogleCivicClient`, `query()` |
| `member-service.votes.test.ts` | `getMemberVotes()` — pagination, filtering | `query()` |
| `bill-service.list.test.ts` | `listBills()` — pagination, filters, search | `query()` |
| `bill-service.get-by-id.test.ts` | `getBillById()` — found with details, not found | `query()` |
| `stats-service.test.ts` | `getStats()` — aggregation queries | `query()` |

**Test file in `packages/api/src/clients/__tests__/`:**

| File | Tests | Mocks |
|------|-------|-------|
| `google-civic-client.test.ts` | District lookup, at-large parsing, API errors | `fetch()`, `getApiKey()` |

### Ingestion Package (~9 test files)

**Setup files to create:**
- `packages/ingestion/vitest.config.mts`
- `packages/ingestion/vitest.setup.ts`
- Add `vitest` to `devDependencies`, add `test`/`test:watch` scripts

**Test files to create in `packages/ingestion/src/congress/__tests__/`:**

| File | Tests | Mocks |
|------|-------|-------|
| `client.rate-limit.test.ts` | Minimum request interval enforcement | `fetch()`, `Date.now()` |
| `client.pagination.test.ts` | Pagination handling, error responses | `fetch()` |
| `client.endpoints.test.ts` | URL construction, query params for all endpoint methods | `fetch()` |
| `members.test.ts` | Full ingestion flow, data transformation, upsert counting | `CongressApiClient`, `query()` |
| `bills.test.ts` | Full/incremental modes, chunked processing, detail fetching | `CongressApiClient`, `query()` |
| `bills.sync-time.test.ts` | Last sync time read/write via sync_metadata table | `query()` |
| `votes.test.ts` | Chamber processing, chunking, roll call ingestion | `fetchHouseRollCall`, `query()` |
| `house-clerk.test.ts` | XML parsing, vote position extraction | `fetch()` (sample XML) |
| `senate-clerk.test.ts` | XML parsing, vote position extraction | `fetch()` (sample XML) |

### Verification
- `pnpm --filter @democracy-watch/api test` — 9 test files pass
- `pnpm --filter @democracy-watch/ingestion test` — 9 test files pass
- `pnpm test` — all 20 test files pass across web, api, ingestion
