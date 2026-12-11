# M2: Ingestion on Workers Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Load the full public record that M4 needs into RDS from a Cloudflare Worker, and keep it fresh nightly:
members, bills, House and Senate roll calls, and FEC campaign finance. Every row must be traceable to an archived
raw file and every load proven complete by row-count assertions.

**Architecture:** One background Worker, `democracy-watch-ingest`, with no public route. It drains the existing
Postgres work queue (`ops.work_items`, migration 014) in four cron-driven "lanes". It rate-limits every upstream
host with the existing Postgres token buckets, archives every raw file to R2 before parsing, and writes with
set-based `UNNEST` upserts through a new **uncached** Hyperdrive config. FEC itemized receipts stream from the
bulk zip's `by_date` members, are filtered to the committees in scope, and are reconciled per member. There are
no Cloudflare Queues, no Durable Objects and no Container on the default path.

**Tech stack:** Wrangler 4, `@cloudflare/vitest-plugin` (workerd tests), TypeScript, `pg` ≥ 8.23.1 through
Hyperdrive, R2, Cron Triggers, one small Workflow for admin commands, `fast-xml-parser` 5, RDS PostgreSQL 17,
GitHub Actions with the `pgvector/pgvector:pg17` service container.

**Source documents:** the research behind this plan, gathered 2026-12-09, is summarized in **Ground truth** below.
Read the M0/M1 plan (`docs/plans/2026-11-04-cloudflare-aws-m0-m1.md`) first: its Results log describes the
infrastructure this plan builds on, and `packages/edge-health` is the template for a Worker on Hyperdrive.

---

## Decided 2026-12-09 (Daniel)

1. **Upgrade to Workers Paid ($5/month).** The account is on Workers Free today (its only subscription is a Pro
   zone plan). Free allows 10 ms CPU per invocation, 50 subrequests and 100k Hyperdrive queries a day, so no bulk
   load can run on it. Task 2.
2. **The Postgres work queue, not Cloudflare Queues + Durable Objects.** This departs from the gap analysis §10
   wording. `ops.work_items` is already tested on real Postgres (properties #1, #2, #10) and is the ledger,
   the dead-letter store and the resume point in one place. Two queue systems would mean two retry policies
   that drift apart. Cost: about 70 ms of Hyperdrive round trip per claim or token, and ingestion stops while
   RDS is down (nothing could be written then anyway).
3. **FEC itemized receipts stay in M2.** M2 is done when funding data is loaded too.
4. **Backups: the R2 archive plus a rebuild drill now; nightly `pg_dump` → R2 moves to M4.** This changes the
   M0/M1 plan's "nightly `pg_dump` → R2 in M2" line. In M2 every row can be rebuilt from raw files archived on
   Cloudflare, a different provider from the database. RDS keeps its 7-day point-in-time recovery. Nothing in
   the database is user- or editor-generated yet. M4 picks the `pg_dump` runner (a Container if its egress
   IP falls inside the 15 Cloudflare CIDRs the RDS security group admits, else an in-VPC Fargate task).

**Defaults, adopted unless Daniel objects:**

- **Congresses:** the 118th and 119th, and the 120th joins automatically on 2027-01-03. Going back further is a
  configuration change later (BILLSTATUS goes back to the 108th).
- **Members:** everyone with a term ending after 2023-01-03, the start of the earliest configured congress
  (everyone who served in the 118th or later; Daniel, 2026-12-09), from `congress-legislators` (current +
  historical), plus an explicit exception list (`ALSO_KEEP`), today only M001200 (A. Donald McEachin: re-elected
  Nov 2022, died 2022-11-28, listed by the Clerk on 2023 roll 1 as Not Voting; Task 15 fix 2). It is also the ID crosswalk (bioguide, LIS, FEC, ICPSR). Members-elect of the 120th appear when
  that dataset commits them; a vote that references someone not yet loaded dead-letters at once (never dropped, never
  partly written) and is re-armed by the re-check once they are (Architecture › Outcomes per item).
- **FEC:** cycles 2024 and 2026. Files `cn`, `cm`, `ccl`, `weball`, `webl`, `webk`, `pas2`, the independent
  expenditures CSV, and itemized individual receipts (`indiv`) filtered to **scope S5**: principal and
  authorized committees of every House and Senate candidate, plus members' leadership PACs. About 22M rows,
  7.5–8 GB budgeted on the 20 GB volume (Q8, below).
- **ZIP → district:** the Census ZCTA-to-119th-district relationship file, loaded into one table.
- **Out of M2:** lobbying (LDA), Congress.gov same-day deltas (BILLSTATUS runs about 2 days behind; fine for
  M2), bill text, embeddings, LLM industry classification (needs Q4), metrics (M4), `oth` and `oppexp`.

**New cloud resources (approved with the plan, created in Task 5):** Hyperdrive config `dw-ingest` (caching
disabled, origin limit 10, role `dw_app`; free) and R2 bucket `dw-raw` (about $0–0.50/month). A separate
`dw_ingest` role is deferred to M4, when the site's role should shrink to read-mostly.

---

## Ground truth (verified 2026-12-09)

### Q8 is settled

Counted with DuckDB over `indiv26.zip` (2,700,620,991 B, Last-Modified 2026-12-06; 39,446,135 rows) and
`indiv24.zip` (58,210,157 rows). Method and scripts: kept outside the repo; the numbers are what matter.

| Set | Committees in set (with rows) | 2026 rows (to Q3) | Postgres size, measured (13 columns, 2 indexes) |
|---|---|---|---|
| S1: principal committees of current members | 550 (550) | 6,475,880 | 1.30 GB |
| S3: + authorized + members' leadership PACs | 1,057 (996) | 6,831,897 | 1.38 GB |
| **S5: + every House/Senate candidate's P+A committees** | 6,863 (3,392) | **9,788,644** | **1.98 GB** |

- 2024's S4-equivalent is 9,567,578 rows. Final 2026 S5 is projected at about 12.5M once the post-election
  reports land (the 2026 file currently stops at Q3).
- Measured at about 201 B per row for 13 columns and 2 indexes. The production table (Task 18) has 23 columns and
  3 indexes: expect about 260 B per row fresh and budget 330–360 B, so **about 7.5–8 GB for 22M rows**, plus
  transient bloat after a weekly rewrite. It fits the 20 GB volume; alarm on `FreeStorageSpace` < 6 GB.
- **Earmarked gifts through ActBlue and WinRed appear under the candidate committee's own `CMTE_ID`** (type 15E,
  `OTHER_ID` = the conduit). Filtering on `CMTE_ID` in scope and never loading the conduits' own committee IDs
  (ActBlue `C00401224`, WinRed `C00694323`) avoids double counting.
- `MEMO_CD = 'X'` rows (241k in the whole file, mostly redesignation pairs) are stored but excluded from sums.
- `SUB_ID` is unique within a file version. Superseded originals are already removed from the bulk file.
- The leadership-PAC sponsor link needs the OpenFEC API: bulk `cm` has a `CAND_ID` on only 37 of 949 leadership
  PACs. OpenFEC gives a sponsor for 899.

### Sources

| Source | Index (what exists) | Payload | Gotchas |
|---|---|---|---|
| congress-legislators | 4 JSON files at `https://unitedstates.github.io/congress-legislators/` | same | Historical file is 13.5 MB; `icpsr` missing for 220 current members; one senator has no `fec` id |
| govinfo BILLSTATUS | `https://www.govinfo.gov/bulkdata/json/BILLSTATUS/{c}/{type}` (per-file `name`, `size`, `formattedLastModifiedTime`) | `https://www.govinfo.gov/bulkdata/BILLSTATUS/{c}/{type}/BILLSTATUS-{c}{type}{n}.xml` | 20,371 files for the 119th, 19,315 for the 118th; ~930 change a week; `If-Modified-Since` works; one file can be 2.6 MB |
| House Clerk | **none** (`index.asp` and the directory are 404). Probe roll numbers; cross-check Congress.gov `/house-vote/{c}/{s}` counts | `https://clerk.house.gov/evs/{year}/roll{NNN}.xml` | **A missing roll is HTTP 200 with a 65-byte body** `<xml>Error sanitizing file …</xml>`; HEAD is 405; Range GET works; no validators |
| Senate LIS | `https://www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_{c}_{s}.xml` | `…/roll_call_votes/vote{c}{s}/vote_{c}_{s}_{NNNNN}.xml` | **A missing vote is a 301 to an HTML page**; Akamai Bot Manager in front; a vote can have 99 members |
| FEC bulk | `https://www.fec.gov/files/bulk-downloads/{yyyy}/{file}` (302 → gov-cloud S3; Range and If-Match work **only sent directly to the S3 Location**, Task 6) | same | `indiv` zips hold `itcont.txt` **and** a `by_date/` copy of the same rows (use only `by_date/` members, by byte range); `itcont.txt` is zip64; summary-file header CSVs don't exist |
| OpenFEC | `https://api.open.fec.gov/v1/committees/?designation=D&cycle=Y` | same | 1,000 requests/hour per key |
| Census | ZCTA5 ↔ CD119 relationship file (exact URL verified in Task 24) | same | — |

Current counts, for sanity only (assertions always compare to the source captured in the same run):
119th members 556 (539 current + 17 departed), House rolls 362 (2025) + 341 (2026), Senate votes 659 + 298,
`cn26` 8,989, `cm26` 21,170, `ccl26` 8,462, `pas226` 255,985.

### Platform limits that shape the design (Workers Paid)

- CPU: 5 min per cron invocation (intervals under 1 h) with `limits.cpu_ms = 300000`; wall time 15 min.
- **6 simultaneous open connections per invocation** (a pg Client and each in-flight `fetch` count).
- Subrequests: 10,000 per invocation by default.
- **Memory: 128 MB per isolate** (Free and Paid). Never hold a whole large file as parsed rows.
- Hyperdrive: unlimited queries on Paid; **transaction-mode pooling** (no session state, no session advisory
  locks, `SET` only inside a transaction); 60 s maximum query; caching on by default (`dw-postgres` has it on).
- R2 `put` needs a known length (`FixedLengthStream` or a buffer). Single PUT up to ~5 GiB.
- RDS: db.t4g.micro (1 GB RAM, T4g Unlimited), `max_connections` 79; `dw_app` statement timeout 30 s,
  idle-in-transaction 60 s, no DDL, no TRUNCATE.

### What the old code teaches

- **Silent data loss happened three times in vote ingestion** (two fixed in `a105c08`; a third, the partial last
  page, is still in `packages/ingestion/src/congress/votes.ts:222-233`). Every cursor must advance by items
  consumed, every natural key must include session, and every fixture must cross the page or batch boundary.
- The House "missing roll" body and the Senate redirect were both parsed as data or as "end of session".
- The Congress.gov member endpoint has no FEC ids, so the old FEC pipeline would have loaded nothing.
- `packages/ai` and `packages/api` use a finance schema that migration 005 never defines. They stay broken in
  M2 and are rewritten in M4 against the new tables.
- The legacy `packages/ingestion` is a Lambda-shaped reference. Its XML parsers and field mappings are worth
  porting; its orchestration, clients and per-row writes are not. It is deleted in Task 26.

---

## Architecture

### Components

| Piece | Binding / config | Why |
|---|---|---|
| Worker `democracy-watch-ingest` (`packages/ingest`) | no routes, `workers_dev: false`, `preview_urls: false`, `nodejs_compat`, `limits.cpu_ms: 300000` | The only deployable. No public URL (Railhead's workers.dev subdomain must never be public) |
| Cron `* * * * *` | `scheduled()` | **Lane tick.** Takes a free lane lease or exits after one query; drains for up to 9 min |
| Cron `*/10 * * * *` | `scheduled()` | **Finalizer.** Reaps expired leases, advances run phases, enqueues assertion chunks, closes runs, prunes logs |
| Cron `15 8 * * *` | `scheduled()` | **Planner.** Reads every source index and enqueues changed work. 08:15 UTC is after FEC's ~06:40 daily refresh |
| Workflow `IngestAdmin` | `ADMIN_WF` | The admin CLI channel (`wrangler workflows trigger`): `stats`, `dead`, `redrive`, `replan`, `reparse`, `fec-reload`. No admin HTTP route |
| Hyperdrive **`dw-ingest`** | `HYPERDRIVE_INGEST`, caching disabled, origin limit 10, role `dw_app` | Claims, existence checks and assertions must never be stale. Connections: `dw-postgres` 20 + `dw-ingest` 10 + admin ≈ 33 of 79 |
| R2 **`dw-raw`** | `RAW`; lifecycle deletes `stage/` after 30 days | Raw archive, manifests, FEC staged parts |
| Secrets | `CONGRESS_API_KEY` (House count cross-check only), `FEC_API_KEY` (OpenFEC) | Daniel enters them with `wrangler secret put`; never echoed |
| Vars | `LANES` (4), `INGEST_PAUSE`, `INGEST_FAULT_AFTER` and `INGEST_OFFLINE` (drills only) | Pause and fault injection without database access |
| Shared code | `@democracy-watch/shared/ledger`: work queue, token buckets, `fetchWithRetry`, with an injected `Queryable` and logger and no Node imports | The tested SQL, runnable in workerd |

**Lanes.** Each lane is a row in `ops.drain_lanes` with a lease. A minute-cron invocation claims the
highest-numbered free lane at or under `LANES` (`ORDER BY lane DESC FOR UPDATE SKIP LOCKED`). The lanes' kind sets
nest (4 ⊇ 3 ⊇ 1–2, table below), so an idle tick gets lane 4, which serves every kind, and under load lanes fill
4 → 3 → 2 → 1; lowest-first, every quiet-queue tick took lane 1 and a `phase.step` was never claimed (Task 15 fix 3).
`LANES` is at most 4: a higher lane would serve only the light kinds. The invocation then loops: reap expired
item leases, claim a batch of items for that lane's kinds, process, commit, repeat. It stops claiming at 9 minutes of wall time and releases its lane. The lane lease is
14 minutes (under the 15-minute wall limit), and no `exclusive` or `fec.part.load` item starts after 7 minutes,
so a lease never expires under running work. So concurrency is exactly `LANES`, and an idle system costs one
query a minute. Lanes belong to a pool (`prod`); tests use private pools.

| Lane | Kinds, in priority order |
|---|---|
| 1, 2 | light HTTP kinds: `legis.file`, `vote.house`, `vote.senate`, `bill.status`, `geo.zcta`, `fec.file`, `fec.lpac.page` |
| 3 | `phase.step`, `fec.part.load`, `fec.member.sweep`, `assert.chunk`, then lane 1's kinds |
| 4 | `fec.member.fetch`, `fec.member.filter` (one per invocation, then exit), then lane 3's kinds |

At most two FEC loads run at once on the t4g.micro. **Per invocation:** one pg Client, at most two concurrent
fetches, one R2 operation: four of the six allowed connections.

### Every item follows the same path

```
claim (lane, kinds, batch) ─► take tokens for the host ─► fetch (conditional GET where the host supports it)
  ─► content check ─► archive bytes to R2 by sha256 ─► skip if sha256 and parser_version are unchanged
  ─► parse (outside any transaction) ─► BEGIN; set-based upserts; succeedMany (fenced) ; COMMIT
```

- **Data and ledger commit together.** `succeedMany` runs inside the data transaction and is fenced on
  `claimed_by`. If it updates fewer rows than were claimed, the lease was lost: ROLLBACK.
- **No network I/O inside a transaction** (idle-in-transaction is 60 s).
- **Outcomes per item:** `succeed`; `fail` (transient: retried with jittered backoff); `failPermanent` (dead
  now: a parse error, a URL/content mismatch); `defer` (a dependency isn't loaded yet, such as the committee
  membership file waiting for the other legislators files: `run_after` + the delay, counts an attempt).
- **An unknown bioguide on a vote is not deferred.** The members phase of the same run has already loaded everyone
  the source lists, so the roll dead-letters at once, naming the bioguides (and recording its vote date in the
  item's `result`), and the run fails in the `votes` phase. Recovery is the re-check (Task 12): the nightly one
  re-arms dead rolls whose stored vote date is within 14 days, and the Sunday whole-session one re-arms every roll
  of the current session, dead ones included, so the roll is written once the member is loaded. A dead roll
  outside the current session and older than 14 days needs `IngestAdmin redrive vote.house`.

### Rate limits (one bucket per host, in `ops.rate_limit_buckets`)

| Bucket | Refill / capacity | Notes |
|---|---|---|
| `www.govinfo.gov` | 4/s / 8 | 39.7k bills ≈ 2.8 h |
| `clerk.house.gov` | 2/s / 5 | existing row |
| `senate.gov` | 1/s / 2 | Akamai caution (existing row, lowered) |
| `unitedstates.github.io` | 2/s / 4 | |
| `congress.gov` | 1.3889/s / 20 | existing row; House count cross-check only |
| `fec.gov` (OpenFEC) | 0.25/s / 5 | 900/hour, headroom under the 1,000/hour key |
| `fec-bulk` (www.fec.gov + its S3) | 0.5/s / 2 | |
| `census.gov` | 1/s / 2 | |
| `voteview.com` | 0.5/s / 2 | optional Task 27 |

A caller never asks for more tokens than the bucket's capacity. A 429 or 503 calls `penalizeBucket` (blocks
every lane, capped at 300 s) and honours `Retry-After`.

### R2 layout and provenance

- `raw/sha256/{aa}/{bb}/{sha256}`: every buffered body exactly as received. Custom metadata: url, fetched_at,
  etag, last_modified. Registered in `ops.raw_objects`.
- `raw/fec/{cycle}/indiv/{member}/{crc32}-{csize}.deflate`: FEC `by_date` members as raw deflate bytes (streamed,
  never buffered, so keyed by CRC32 and size). Re-inflatable.
- `manifest/{source}/{scope}/{run_id}.json`: index snapshots (govinfo listings, vote menus, probe results).
- `manifest/fec/{cycle}/scope/{scope_sha}.txt`: every pinned FEC scope list (no expiry; the rebuild filters with it).
- `index/{source}/…`: the rebuild index (see Runs, below).
- `stage/fec/{cycle}/{run_id}/{member}/…`: derived parts and `ids.bin`; deleted after 30 days. **Never** whole
  zips. Nothing an assertion or a later run needs lives here: per-member committee totals go to the database
  (`finance.fec_indiv_member_cmte_totals`).
- **Provenance:** members, terms, bills, roll calls and the small FEC tables carry `src_sha256`; child rows
  inherit through their parent; itemized FEC rows carry `src_member_id` → `finance.fec_indiv_members` (zip URL,
  Last-Modified, member name, CRC32).

### Skip rules

1. **Before fetching:** the planner re-arms an item only when its version token changed (govinfo `size:lastmod`,
   FEC S3 Last-Modified/ETag, FEC member `crc32:csize:scope_sha`). A conditional GET answering 304 is a success,
   except when the planner re-armed the item because a listing changed: then the stored object's byte length must equal the listing's `size`, or the 304 is a transient
   failure (the listing can run ahead of the file).
2. **After fetching:** sha256 equal to `ops.source_files.current_sha256` **and** `parser_version` unchanged
   means no parse and no write. The Clerk has no validators, so it always reaches this tier.
3. **Forced reparse.** Bumping a parser's `PARSER_VERSION` constant, `IngestAdmin reparse {kind}` and `rebuild`
   all re-arm items with payload `{force: true, sha256}`. A forced item reads those bytes from R2, makes **no
   upstream request**, and bypasses rule 2. This is also the rebuild-from-archive mechanism.

`upsertWork` re-arms rows that are `succeeded`, `pending` or **`dead`** when the version differs, and never
touches `claimed` rows. A poison item stays dead until upstream changes or someone redrives it.

### Runs, phases and assertions

- `ops.ingest_runs` holds one running run per source group (`congress`, `fec-2024`, `fec-2026`, `geo`), enforced
  by a partial unique index. Phases:
  - congress: `members → votes → link → assert → done`. The `votes` phase holds `vote.house` and `vote.senate`,
    and Task 16 adds `bill.status` to it (the phase name never changes, so runs in flight survive the deploy).
    Until Task 16, `link` only resolves vote types;
  - FEC: `small → scope → members → loads → sweep → assert → done`;
  - geo: `files → assert → done`.
- **Every kind declares `{group, phase}`** in the kind registry (Task 10). The planner enqueues only the items of
  a run's first phase; each time the finalizer advances a run, it runs the new phase's enqueue step once. So vote
  items never race the member files they depend on. A phase whose work is one set-based statement rather than
  items (congress `link`; FEC `scope`; FEC `members`, which reads the zip directory and enqueues member items;
  the `sweep` enqueue) runs as a single `phase.step` item keyed `{run_id}/{phase}` (lane 3). The finalizer
  advances a run when every item of its current phase has succeeded and none is dead.
- **Cross-group gate:** an FEC run's `scope` phase never starts before the congress group's `members` phase has
  succeeded at least once (the scope joins `members.members.fec_ids`).
- **The planner stores the expected key set from the source's own index for every run**
  (`ops.source_manifests`). Assertion items compare by key set (anti-join, listing up to 50 missing keys) and by
  count, in chunks so each statement stays under 5 s. Results go to `ops.count_assertions`. Any failure fails
  the run; nothing is silently "mostly done".
- **A 304, or an index item that wasn't re-armed, still yields a manifest:** the planner rebuilds the key set from
  the stored body (`ops.source_files.current_sha256` → `raw/sha256/…`). A manifest with `expected_count = 0`
  fails its assertion unless `emptyIsOk(congress, session, date)`.
- Rows that a source adds after the run's manifest belong to the next run.
- **Rebuild index:** when a run finishes, the finalizer writes `index/{source}/{run_id}.jsonl` and then
  `index/{source}/latest` pointing at it. The file is the source's **full current key set** (from
  `ops.source_files`, or `finance.fec_indiv_members` for FEC members), not just the keys this run touched: one
  line per natural key, `{natural_key, sha256 | raw_r2_key, parser_version}`, plus for FEC members `scope_sha`,
  `crc32`, `csize`, `usize`, `zip_url` and `zip_last_modified`. With these and the raw objects, R2 alone can rebuild the database even
  if `ops.*` is lost with it. Nothing writes `index/` or `manifest/` while `INGEST_OFFLINE` is set.

### The 119th → 120th rollover (2027-01-03)

- Configured congresses = every congress from the 118th through the current one on the run date (the boundary
  is January 3), so the 120th stays planned after the 121st begins. Only sessions whose year has started are
  planned (`sessionsToPlan`).
- A 404 on `BILLSTATUS/120`, a 301 on `vote_menu_120_1`, or no House rolls in 2027 means **"zero so far" until
  2027-02-15**, and an error after that. Each session gets the same grace: an empty 120/2 is fine until
  2028-02-15.
- House keys come **from the XML** (`congress`, `session`, `rollcall-num`); the URL year is computed only to
  build URLs: `year = 2·congress + 1787 + (session − 1)`.
- FEC cycles stay [2024, 2026]; the 2026 year-end report (due 2027-01-31) arrives as an ordinary weekly version.

---

## Ground rules for every task

- **TDD.** Each test is seen to fail against the defect it guards before the fix makes it pass (the house
  rule since M1). Fixtures **cross the boundary under test**: a page or batch that isn't a multiple of the batch
  size, a split line across a chunk, a missing roll in the middle of a range.
- **Real fixtures.** Capture real source files into `packages/ingest/test/fixtures/` (HR 1 at 2 MB is fine).
  Name each after its source URL path. Never hand-write XML that the real source wouldn't produce; a test may
  mechanically rewrite ids or numbers in a real file (e.g. congress 119 → 901) if the test says so.
- **Test isolation in the shared CI database:** synthetic congress numbers 900+, cycles 2900+; kinds, bucket keys,
  lane pools and source-group names `it.<uuid>…` (the lane loop takes its pool, kind list and group names as
  parameters); members with synthetic bioguides `Z9…` (fixtures' ids rewritten to match in the test); cleanup in
  `afterAll`. DB-backed test files run serially (`fileParallelism: false` in the ingest vitest config). Ingest
  and migration tests run as `dw_app` (Task 3); the existing ledger tests in `packages/shared` keep the superuser
  `DATABASE_URL`.
- **Upstream is injected.** Handlers call `deps.fetch`, never the global `fetch`, so tests serve fixtures and count
  requests per URL. (`fetchMock` no longer exists in `@cloudflare/vitest-plugin` 1.5.)
- **Logging:** structured JSON through `console`, with an `event` field. Never log an error's message text
  (it can carry connection details); log its class, SQLSTATE or a fixed label, as edge-health does.
- **Approvals.** Tasks marked **[Daniel]** change cloud resources, spend or production data. Stop and get an
  explicit go-ahead in the conversation before running them.
- **Passwords** are read from Secrets Manager into shell variables and never printed (`grep -v "$PW"` on
  output); the operator /32 is removed after every admin window.
- **Record every task in Results** at the bottom of this file: date, commit, what was verified, deviations.
- **Deploy** with `pnpm --filter @democracy-watch/ingest run deploy` (bare `deploy` is pnpm's built-in).

---

## Tasks

Raw hour estimates; plan at ×1.7–2.2 (the measured optimism factor). **[Daniel]** = stop for an explicit go-ahead.

### Task 1: Spike S1, Worker egress to every source (~1.5 h)

**Why first:** senate.gov sits behind Akamai Bot Manager and clerk.house.gov behind Azure Front Door. Both
answered a residential IP, but neither has been tried from Cloudflare's egress. If one blocks Workers, the
design for that host changes before any code depends on it.

**Files:** `packages/ingest/spikes/egress/{wrangler.jsonc,src/index.ts}` (throwaway; deleted at the end of
the task, its result recorded in Results). Its `wrangler.jsonc` sets `workers_dev: false` and `preview_urls: false`;
it is never deployed.

**Steps:**
1. A Worker with one `fetch` handler that takes `?host=senate|house|govinfo|legis|fec|apis` and makes that host's
   requests sequentially at the planned rate (at most 21 fetches per request, reading only the first 120 bytes of
   each body), returning per-request status, bytes, the first 120 bytes and the response headers that matter:
   - `https://www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_119_2.xml` and 19 vote XMLs
     (`…/roll_call_votes/vote1192/vote_119_2_00001.xml` upward), with `redirect: 'manual'`;
   - `https://clerk.house.gov/evs/2026/roll001.xml` upward, plus one known-missing roll (`roll999.xml`) to
     capture the 65-byte body;
   - govinfo: the `BILLSTATUS/119/hr` JSON listing and 19 bill XMLs;
   - `https://unitedstates.github.io/congress-legislators/legislators-current.json`;
   - FEC: `HEAD` and a `Range: bytes=0-1023` GET on `https://www.fec.gov/files/bulk-downloads/2026/cn26.zip`
     (confirm the 302 to S3 is followed and the 206 survives the redirect);
   - `https://api.open.fec.gov/v1/committees/?designation=D&cycle=2026&api_key=DEMO_KEY&per_page=1` (one call);
   - `https://api.congress.gov/v3/house-vote/119/2?api_key=DEMO_KEY&limit=1` (one call).
2. Run it with `npx wrangler dev --remote` (runs on Cloudflare's network under the account's plan limits: on
   Workers Free that is 50 subrequests and 10 ms CPU per invocation, hence one host per request; it can run
   before Task 2). Set a plain `User-Agent: democracy-watch-ingest/1.0 (+https://democracy.watch)`.
3. **Pass:** every host returns correct bodies for all 20 requests, with no 403 and no challenge page.
4. A "Too many subrequests" or "Exceeded CPU" error is a spike bug, not a host block. **If a host fails:** record
   the exact response. The fallback for that host is a GitHub Actions cron that
   fetches into R2 over the S3 API (needs an R2 token: **[Daniel]**, +4 h), with Workers parsing from R2. For
   the Senate, Voteview (about 5 days behind) is the backstop. Amend this plan before Task 9.

### Task 2: Workers Paid (**[Daniel]**, ~15 min)

Daniel upgrades the account (Dashboard → Workers & Pages → Plans → Workers Paid, $5/month). Verify:

```bash
CLOUDFLARE_ACCOUNT_ID=7667a089f158acb4987e305681b3ec71 cf accounts subscriptions get | jq -r '.[].rate_plan.public_name'
# expect a Workers Paid entry alongside "Cloudflare Pro Plan"
```

The `democracy-watch-monthly` AWS budget does not see Cloudflare spend; note the new $5 line in Results.

### Task 3: Migrations 015–017, and CI as `dw_app` (~7 h)

**Files:**
- Create: `packages/database/src/migrations/015_ops_ingest.sql`, `016_members.sql`, `017_voting.sql`
- Create: `packages/database/src/__tests__/migrations-015-017.integration.test.ts`, plus a copy of the
  `integration-db.ts` gate from `packages/shared` (it throws when `CI` is set without its URL)
- Modify: `packages/database/package.json`: add `"test": "vitest run"` and devDependency `vitest ^2.1.8` (as in
  `packages/shared`). Without a test script turbo never runs the file, and `tsc` fails on the `vitest` import.
- Modify: `.github/workflows/ci.yml`, `turbo.json`

**`015_ops_ingest.sql`**

```sql
-- Ingestion bookkeeping for M2 (docs/plans/2026-12-09-m2-ingestion.md).
CREATE TABLE ops.raw_objects (
    sha256        CHAR(64) PRIMARY KEY,
    r2_key        TEXT NOT NULL,
    bytes         BIGINT NOT NULL,
    content_type  TEXT,
    url           TEXT NOT NULL,
    etag          TEXT,
    last_modified TEXT,
    fetched_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One row per source file or page we track: its current content and the parser that last applied it.
CREATE TABLE ops.source_files (
    source           TEXT NOT NULL,            -- e.g. 'billstatus', 'house.clerk', 'fec.cn'
    natural_key      TEXT NOT NULL,            -- e.g. '119/hr/1234', 'house/2026/341'
    current_sha256   CHAR(64) REFERENCES ops.raw_objects(sha256) ON DELETE RESTRICT,
    upstream_version TEXT,                     -- size:lastmod, ETag, Last-Modified ...
    parser_version   INT NOT NULL DEFAULT 0,
    checked_at       TIMESTAMPTZ,
    changed_at       TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (source, natural_key)
);

CREATE TABLE ops.ingest_runs (
    run_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_group TEXT NOT NULL,                -- 'congress' | 'fec-2024' | 'fec-2026' | 'geo'
    phase        TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'running'
                 CHECK (status IN ('running', 'succeeded', 'failed', 'abandoned')),
    config       JSONB NOT NULL DEFAULT '{}',  -- pinned versions, scope_sha, congresses
    error        TEXT,
    started_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at  TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- The run mutex: at most one running run per source group.
CREATE UNIQUE INDEX idx_ingest_runs_one_running ON ops.ingest_runs (source_group) WHERE status = 'running';

CREATE TABLE ops.source_manifests (
    run_id         UUID NOT NULL REFERENCES ops.ingest_runs(run_id) ON DELETE CASCADE,
    source         TEXT NOT NULL,
    scope          TEXT NOT NULL,              -- e.g. '119/hr', 'senate/119/2', 'fec-2026/cn'
    expected_count BIGINT NOT NULL,
    keys_r2_key    TEXT,                       -- sorted expected keys, one per line, in R2
    raw_sha256     CHAR(64) REFERENCES ops.raw_objects(sha256) ON DELETE RESTRICT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (run_id, source, scope)
);

CREATE TABLE ops.count_assertions (
    run_id     UUID NOT NULL REFERENCES ops.ingest_runs(run_id) ON DELETE CASCADE,
    check_name TEXT NOT NULL,
    scope      TEXT NOT NULL,
    expected   BIGINT,
    actual     BIGINT,
    passed     BOOLEAN NOT NULL,
    detail     JSONB,                          -- e.g. up to 50 missing keys
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (run_id, check_name, scope)
);

-- Every upstream request, for the resume drill's "fetched exactly once" proof. Pruned after 30 days.
CREATE TABLE ops.fetch_log (
    id          BIGSERIAL PRIMARY KEY,
    run_id      UUID,
    kind        TEXT NOT NULL,
    natural_key TEXT NOT NULL,
    url         TEXT NOT NULL,
    status      INT,
    sha256      CHAR(64),
    bytes       BIGINT,
    ms          INT,
    fetched_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_fetch_log_key ON ops.fetch_log (natural_key, fetched_at);
CREATE INDEX idx_fetch_log_time ON ops.fetch_log (fetched_at);

-- Lanes are grouped in pools so tests can lease private lanes ('it.<uuid>') without touching production's.
CREATE TABLE ops.drain_lanes (
    pool             TEXT NOT NULL DEFAULT 'prod',
    lane             INT NOT NULL,
    holder           TEXT,
    lease_expires_at TIMESTAMPTZ,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (pool, lane)
);
INSERT INTO ops.drain_lanes (pool, lane) VALUES ('prod', 1), ('prod', 2), ('prod', 3), ('prod', 4)
ON CONFLICT DO NOTHING;

ALTER TABLE ops.work_items ADD COLUMN IF NOT EXISTS version TEXT;
ALTER TABLE ops.work_items ADD COLUMN IF NOT EXISTS run_id UUID;
CREATE INDEX IF NOT EXISTS idx_work_items_run ON ops.work_items (run_id, status);

-- Hosts M2 fetches from. Existing rows: congress.gov, clerk.house.gov unchanged; senate.gov and fec.gov retuned.
INSERT INTO ops.rate_limit_buckets (bucket_key, capacity, refill_per_sec, tokens) VALUES
    ('www.govinfo.gov', 8, 4.0, 8),
    ('unitedstates.github.io', 4, 2.0, 4),
    ('fec-bulk', 2, 0.5, 2),
    ('census.gov', 2, 1.0, 2),
    ('voteview.com', 2, 0.5, 2)
ON CONFLICT (bucket_key) DO NOTHING;
UPDATE ops.rate_limit_buckets SET capacity = 2, refill_per_sec = 1.0, tokens = LEAST(tokens, 2)
 WHERE bucket_key = 'senate.gov';
-- OpenFEC: 1,000/hour per key, and the 7,200/hour tier was not granted (docs/phase-0-correspondence.md).
UPDATE ops.rate_limit_buckets SET capacity = 5, refill_per_sec = 0.25, tokens = LEAST(tokens, 5)
 WHERE bucket_key = 'fec.gov';
```

**`016_members.sql`**

```sql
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
```

`members.committees.code` holds the `thomas_id` (`SSAF`, subcommittee `SSAF13`).

**`017_voting.sql`**

```sql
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
```

`packages/api` reads `votes.bill_id` and the dropped party columns. It is already broken against this schema
and is rewritten in M4; say so in the commit message.

**CI changes** (`.github/workflows/ci.yml`), so tests see production's privileges:
1. After the service starts, as the container superuser (`dw`), stand in for what RDS gives `dw_admin`:
   ```sql
   CREATE ROLE dw_admin LOGIN PASSWORD 'dw_admin' CREATEROLE CREATEDB;  -- the RDS master user has both
   ALTER DATABASE democracy_watch OWNER TO dw_admin;
   -- pgvector isn't a trusted extension: only a superuser (on RDS, rds_superuser) may create it.
   CREATE EXTENSION IF NOT EXISTS vector;
   CREATE EXTENSION IF NOT EXISTS pg_trgm;
   ```
   001 uses `IF NOT EXISTS`, so it then succeeds as `dw_admin`. (`CREATEDB` is needed: app-role.sql's
   `ALTER ROLE … NOCREATEDB` fails without it on PG16+.)
2. As `dw_admin`: migrate, migrate again (the idempotency check), seed (`pnpm --filter @democracy-watch/database seed`),
   then `DW_APP_PASSWORD=dw_app_ci_only_password pnpm --filter @democracy-watch/database app-role` (the script
   refuses passwords under 16 characters). All three scripts read `DATABASE_URL`, which the job sets to the
   superuser, so these steps override it: `DATABASE_URL=postgres://dw_admin:dw_admin@localhost:5432/democracy_watch`.
   Without the override the migrations silently run as superuser.
3. Export `DATABASE_URL` (Node tests; unchanged, superuser is fine for the ledger tests) and
   `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_INGEST=postgres://dw_app:dw_app_ci_only_password@localhost:5432/democracy_watch`
   (the migration test and the ingest tests connect as `dw_app` through it).
4. Add that variable to `turbo.json` `test.env`. **Strict env mode silently strips undeclared variables, and
   the ingest tests would then skip instead of failing** (the M1 lesson).

**Test** (`migrations-015-017.integration.test.ts`, real-Postgres gate): connect as `dw_app` and assert it can
INSERT/UPDATE/DELETE every new table and `nextval` the `fetch_log` sequence, cannot `CREATE TABLE`, and that
inserting a second `running` run for one source group violates `idx_ingest_runs_one_running`. Run locally in a
scratch database on `dw-pg-test` set up exactly as CI step 1, then push and watch CI. **Commit.**

### Task 4: The ledger in workerd (~6 h)

The queue (`work-items.ts`), the limiter (`rate-limit.ts`) and `fetchWithRetry` are correct SQL and logic but
can't load in a Worker: they import a module-level `pg.Pool`, and the `@democracy-watch/shared` barrel pulls in
the AWS SDK, pino and `fs`. Move them behind an injected database handle, and add the operations the ingest
design needs.

**Files:**
- Create: `packages/shared/src/ledger/{index.ts,types.ts,work-items.ts,rate-limit.ts,fetch-with-retry.ts}`
- Delete: `packages/shared/src/queue/work-items.ts`, `packages/shared/src/queue/rate-limit.ts`,
  `packages/shared/src/http/fetch-with-retry.ts` (moved, not copied)
- Modify: `packages/shared/src/index.ts` (re-export `./ledger` plus `nodeDb()`), `packages/shared/package.json`
  (`exports`, `pg` → `^8.23.1`)
- Move and update: the existing tests under `packages/shared/src/queue/__tests__/` and
  `packages/shared/src/http/__tests__/` → `packages/shared/src/ledger/__tests__/`

**The injected handle** (`ledger/types.ts`). Both `pg.Client` and `pg.Pool` satisfy it, so Node code passes the
pool and Workers pass a per-invocation client:

```ts
export interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string, params?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}
export interface LedgerLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}
export const silentLogger: LedgerLogger = { info() {}, warn() {}, error() {} };
```

**Rules for `src/ledger/**`:** no imports from outside `src/ledger/` and no Node built-ins (a test asserts this
by scanning the files' import lines). Every exported function takes `db: Queryable` as its first parameter. The
SQL of the existing functions does not change. `BucketKey` becomes `string`.

**`package.json`:** keep `main`/`types` for Node consumers and add

```json
"exports": {
  ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" },
  "./ledger": { "types": "./src/ledger/index.ts", "default": "./src/ledger/index.ts" }
}
```

so the Worker bundles the TypeScript source directly (wrangler's esbuild and the vitest plugin both handle it).
Before adding `exports`, confirm nothing imports a deep path: `grep -rn "@democracy-watch/shared/" packages --include='*.ts'`.

**New operations** (each with a failing test first, unit tests against a fake `Queryable` plus real-Postgres
tests through the existing `integration-db.ts` gate):

1. `upsertWork(db, kind, items: {naturalKey, version, payload?, priority?}[], {runId, maxAttempts})` →
   `{created, rearmed, skippedClaimed}`.
   One statement. Inserts new rows. For existing rows whose `version` differs and whose status is not
   `claimed`: set `status='pending'`, `attempts=0`, `version`, `payload`, `run_id`, `run_after=NOW()`,
   `last_error=NULL`. **Dead rows are re-armed too.** Same-version rows are untouched.

   ```sql
   INSERT INTO ops.work_items (kind, natural_key, version, payload, priority, max_attempts, run_id)
   SELECT $1, k, v, COALESCE(p, '{}'::jsonb), COALESCE(pr, 0), $6, $7 FROM UNNEST($2::text[], $3::text[], $4::jsonb[], $5::int[]) AS t(k, v, p, pr)
   ON CONFLICT (kind, natural_key) DO UPDATE
     SET status = 'pending', attempts = 0, version = EXCLUDED.version, payload = EXCLUDED.payload,
         run_id = EXCLUDED.run_id, run_after = NOW(), last_error = NULL, updated_at = NOW()
     WHERE ops.work_items.version IS DISTINCT FROM EXCLUDED.version
       AND ops.work_items.status <> 'claimed'
   RETURNING (xmax = 0) AS created
   ```
   (Rows filtered out by the `WHERE` return nothing, so `created` + `rearmed` = rows returned.) A second query
   in the same call returns `skippedClaimed`: keys that exist with a different version but are `claimed`.
   Callers that must not lose a re-arm (the FEC filter and fetch) roll back and `fail` when it is non-empty.
2. `claimKinds(db, kinds: string[], workerId, {limit, leaseSeconds})`: `claim` generalized to a priority-ordered
   kind list (`kind = ANY($1)`, ordered by `array_position($1, kind)`, then `priority DESC, run_after,
   created_at`). Keeps the `attempts < max_attempts` guard and the claim-time `attempts + 1`.
3. `succeedMany(db, ids: string[], workerId, result?)` → number updated. Fenced on `status='claimed' AND
   claimed_by=$workerId`. **The caller runs it inside its data transaction and rolls back if the count is short.**
4. `failPermanent(db, id, workerId, error)` → `'dead' | 'lost'`. Dead now, regardless of attempts.
5. `defer(db, id, workerId, reason, delaySeconds)` → `'pending' | 'dead' | 'lost'`. Back to pending with
   `run_after = NOW() + delay`; dead if attempts are exhausted. (It still counts the claim's attempt, so an
   unresolvable dependency eventually dead-letters instead of looping forever.)
6. Lane leases on `ops.drain_lanes` (table from Task 3):
   ```sql
   -- acquire: returns the lane number, or no row if all lanes are busy
   UPDATE ops.drain_lanes SET holder = $1, lease_expires_at = NOW() + make_interval(secs => $2), updated_at = NOW()
   WHERE pool = $4
     AND lane = (SELECT lane FROM ops.drain_lanes
                 WHERE pool = $4 AND lane <= $3 AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
                 ORDER BY lane FOR UPDATE SKIP LOCKED LIMIT 1)
   RETURNING lane
   -- release: UPDATE ops.drain_lanes SET holder = NULL, lease_expires_at = NULL
   --          WHERE pool = $3 AND lane = $1 AND holder = $2
   ```
7. `takeTokens(db, key, n)`: `tryConsume` in a loop with in-invocation sleeps, but **throws if `n > capacity`**
   (the caller must split), and returns the total wait. `fetchWithRetry` takes an optional
   `limiter: { take(key: string): Promise<void>; penalize(key: string, ms: number): Promise<void> }` instead of
   importing the bucket module, and an optional `fetchImpl` (default `globalThis.fetch`) so Worker handlers pass
   `deps.fetch`.

**Integration properties to add** (from `docs/integration-test-requirements.md`, through the real-Postgres
gate): **#4** fencing after reclaim (worker A's lease expires, B reclaims and succeeds, A's `succeedMany`
returns 0), and **#15** (`NOW()` freezes inside a caller's transaction: a claim and a reap inside one transaction
see the same instant, so the lane loop must not wrap them together). Keep #1, #2 and #10 green through
`nodeDb()`.

**Run:** `pnpm --filter @democracy-watch/shared build && DATABASE_URL=postgres://dw:dw@127.0.0.1:54329/democracy_watch pnpm --filter @democracy-watch/shared test`
(local container `dw-pg-test`, migrated to 015 first (Task 3); its password comes from `docker inspect`, never
typed). Lane tests lease lanes in a private pool `it.<uuid>` that the test inserts and deletes. Then the whole repo:
`pnpm build && pnpm -r exec tsc --noEmit && pnpm test`. **Commit** (one commit per new operation is fine).

### Task 5: Admin window 1 (**[Daniel]**, ~2 h)

Apply 015–017 to RDS, then create the two new resources.

1. Open the operator /32: `cdk deploy DemocracyWatch-Data -c adminCidr=<current ip>/32` (as in M1 Task 15).
2. Migrate as `dw_admin` over verify-full (build the URL as in M1 Task 15; password into a shell variable).
   Expect `Running 015_ops_ingest`, `016_members`, `017_voting`, and nothing on a second run.
   Then seed reference data as `dw_admin` over the same URL: `pnpm --filter @democracy-watch/database seed`
   (idempotent). **RDS has never been seeded**, and every member row needs `public.states`.
3. Verify `SELECT count(*) FROM public.states` = 56 (50 states, DC, 5 territories), then as `dw_app` the same
   checks as Task 3's test (a short `psql` script; output filtered with
   `grep -v "$PW"`).
4. Close the /32: redeploy without `-c adminCidr`. Confirm the security group again holds only the 15 CIDRs.
5. Create the uncached Hyperdrive config. Check the flag names first with `npx wrangler hyperdrive create --help`:
   ```bash
   APP_PW=$(aws secretsmanager get-secret-value --profile vpcopilot --secret-id democracy-watch/dw_app \
            --query SecretString --output text | jq -r .password)
   npx wrangler hyperdrive create dw-ingest --origin-host <endpoint> --origin-port 5432 \
     --database democracy_watch --origin-user dw_app --origin-password "$APP_PW" \
     --sslmode verify-full --ca-certificate-id <id from M1 Task 16> \
     --origin-connection-limit 10 --caching-disabled
   unset APP_PW
   ```
6. Create the bucket and its lifecycle rule:
   `npx wrangler r2 bucket create dw-raw`, then a rule deleting objects under `stage/` after 30 days
   (`npx wrangler r2 bucket lifecycle add --help` for the syntax). No public access, no custom domain.
7. Record the Hyperdrive id and the bucket in Results.

### Task 6: Spike S2, the FEC member stream-filter in a Worker (**[Daniel]**, ~3 h; needs Tasks 2 and 5)

**Question:** can one Worker invocation range-GET a `by_date` member of `indiv24`/`indiv26`, archive it to R2,
then inflate it with `DecompressionStream('deflate-raw')` and filter it line by line, within the CPU budget?

**Files:** `packages/ingest/spikes/fec-filter/` (throwaway, deleted at the end of the task). It must be deployed
(`wrangler tail` doesn't attach to `dev --remote`) and it writes to `dw-raw`, hence **[Daniel]**. Its
`wrangler.jsonc` sets `workers_dev: false`, `preview_urls: false`, `limits.cpu_ms: 300000` and no routes, and it
runs each step from `scheduled()` (as lane 4 will) on a temporary `*/5 * * * *` cron. Without `cpu_ms` the
default 30 s CPU cap would fail the spike for the wrong reason. At the end: `npx wrangler delete`, delete its R2
objects, and record both in Results.

1. Read the zip's end-of-central-directory with two Range GETs (the last 64 KB, then the central directory). Pick
   the **largest** `by_date` member of each zip.
2. Read its local header (30 bytes plus the name and extra lengths; **the local extra length can differ from the
   central directory's**) to find the data offset. Send `If-Match: <the zip's ETag>` on both Range GETs and
   confirm S3 honours it through the fec.gov 302 (Task 21 relies on a mid-week regeneration answering 412, not
   different bytes). Range-GET exactly `compressed_size` bytes into
   `RAW.put(key, body.pipeThrough(new FixedLengthStream(csize)))`.
3. Second invocation: `RAW.get`, inflate, split lines on `0x0a` at the byte level (a line can straddle chunks),
   keep a line if its first 9 bytes (`CMTE_ID`) are in a `Set` of 6,900 synthetic-but-realistic IDs (use the
   real S5 list from the Q8 work if available), count kept and total lines, and compute a running CRC32 and byte
   count. Try `node:zlib`'s `crc32` under `nodejs_compat` first; fall back to a table-driven JS CRC32.
4. Measure CPU with `wrangler tail` (the `cpuTime` field) and Workers Logs.

**Pass:** the largest member takes ≤ 90 s CPU, memory stays bounded, and the CRC32 and byte count match the
central directory. **If it fails:** the Container fallback (**[Daniel]**: `basic` or `standard-1`, `max_instances`
1; it writes the same `stage/` parts to R2 over the S3 API and **never** connects to RDS; +10–14 h, under $1 a
month). Task 21 is then rewritten around it; Tasks 20 and 22 are unchanged.

### Task 7: Spike S3, `UNNEST` upsert throughput through `dw-ingest` (**[Daniel]**, ~2 h; needs Task 5)

It writes to production RDS and spends T4g CPU credits, hence **[Daniel]**. A throwaway Worker (`workers_dev:
false`, `preview_urls: false`, no routes, run from a temporary cron, `npx wrangler delete` at the end) that upserts synthetic rows into
a temporary kind-scoped table shape. **Use only `ops.fetch_log`** (it exists, `dw_app` can write it, and it has
a natural index): insert batches of 1k, 2k and 5k rows with `INSERT … SELECT FROM UNNEST(...)`, measure p50/p95
statement time over 20 batches each, then `DELETE` them by `kind = 'spike.<uuid>'`. Watch `CPUUtilization` and
`CPUCreditBalance` in CloudWatch during and after.

**Pass:** 5k-row upserts at p95 under 5 s. **If not:** drop to 2k rows and one heavy lane (`LANES` stays 4 but
lane 4 loses `fec.part.load`). Record the numbers; Task 22 uses them.

### Task 8: Spike S4, FEC `SUB_ID` stability between weekly versions (~1.5 h; after 2026-12-13 17:00 UTC)

Local only, with DuckDB in a scratch virtualenv (never in the repo). Download `indiv26.zip` again after the
2026-12-13 Sunday regeneration and compare it with the 2026-12-06 version:
- how many `SUB_ID`s are shared, added and removed;
- of the shared ones, how many have identical content in every column;
- which `by_date` members changed CRC32, and whether member names and boundaries moved.

**Pass:** ≥ 99.9% of shared `SUB_ID`s have identical content. Then weekly loads touch only changed rows.
**If not:** the design stays correct (upserts compare content), but weekly 2026 loads approach a full upsert
(about 1–2 h of database time a week). Record which.

### Task 9: Scaffold `packages/ingest` (~8 h)

**Files** (same shape as `packages/edge-health`; commit `worker-configuration.d.ts`):
- `packages/ingest/{package.json,wrangler.jsonc,tsconfig.json,vitest.config.ts,worker-configuration.d.ts}`
- `packages/ingest/src/index.ts`: `scheduled()` switch on `event.cron`, `export { IngestAdmin }`
- `packages/ingest/src/db.ts`: `withClient`, `inTransaction`
- `packages/ingest/src/lanes.ts`: lane acquisition and the drain loop (the kind registry is Task 10's `registry.ts`)
- `packages/ingest/src/fetch.ts`: `fetchSource` (limiter, retries, conditional GET, content checks, `fetch_log`)
- `packages/ingest/src/archive.ts`: `archiveBytes` (sha256, R2 put, `ops.raw_objects`, `ops.source_files`)
- `packages/ingest/src/admin.ts`: the `IngestAdmin` Workflow
- `packages/ingest/src/log.ts`: the JSON logger (implements `LedgerLogger`)
- Tests under `packages/ingest/test/`

**`package.json`:** name `@democracy-watch/ingest`, `"type": "module"`, scripts `dev`, `deploy`, `types`,
`typecheck`, `test` as in edge-health. Dependencies: `@democracy-watch/shared` (`workspace:*`; imports only
`@democracy-watch/shared/ledger`), `pg ^8.23.1`, `fast-xml-parser ^5.3.4`. Dev dependencies as in edge-health
(including the **`vite ^8.0.16` pin**) plus `@types/pg`.

**`wrangler.jsonc`:**

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "democracy-watch-ingest",
  "main": "src/index.ts",
  "compatibility_date": "2026-11-01",
  // pg needs node:net/tls shims; on Workers it connects through cloudflare:sockets.
  "compatibility_flags": ["nodejs_compat"],
  "observability": { "enabled": true },
  // No public surface at all: cron and the admin Workflow are the only entry points. workers.dev would expose
  // the account's shared Railhead subdomain.
  "workers_dev": false,
  "preview_urls": false,
  // Cron invocations get 5 min CPU at intervals under 1 h; ask for all of it (Workers Paid).
  "limits": { "cpu_ms": 300000 },
  "triggers": {
    "crons": [
      "* * * * *",      // lane tick: drain up to 9 min per lane
      "*/10 * * * *",   // finalizer: reap, advance phases, assertions, prune
      "15 8 * * *"      // planner: after FEC's ~06:40 UTC daily refresh
    ]
  },
  "hyperdrive": [
    {
      "binding": "HYPERDRIVE_INGEST",
      // dw-ingest: dw_app, caching DISABLED (claims and existence checks must never be stale), origin limit 10.
      "id": "<id from Task 5>",
      // CI's credentials; locally, set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_INGEST instead.
      "localConnectionString": "postgres://dw_app:dw_app_ci_only_password@localhost:5432/democracy_watch"
    }
  ],
  "r2_buckets": [{ "binding": "RAW", "bucket_name": "dw-raw" }],
  "workflows": [{ "name": "ingest-admin", "binding": "ADMIN_WF", "class_name": "IngestAdmin" }],
  "vars": {
    "LANES": "4",
    "INGEST_PAUSE": "",        // any non-empty value: the crons return at once (checked in scheduled());
                               // IngestAdmin ops, including replan, still run
    "INGEST_FAULT_AFTER": "",  // drills only: throw inside the Nth batch transaction of each invocation
    "INGEST_OFFLINE": ""       // rebuild drill only (Task 25): no upstream fetches, R2 writes only under
                               // rebuild-drill/, nothing written to index/ or manifest/
  }
}
```

**`db.ts`** (the edge-health pattern, generalized):

```ts
import { Client } from 'pg';

export async function withClient<T>(env: Env, ctx: ExecutionContext, fn: (c: Client) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString: env.HYPERDRIVE_INGEST.connectionString,
    connectionTimeoutMillis: 10_000,
    query_timeout: 55_000,          // under Hyperdrive's 60 s cap; dw_app's own statement_timeout is 30 s
  });
  let closing = false;              // pg-cloudflare's end() raises a code-less TypeError: not a real error
  client.on('error', (e) => { if (!closing) log.error('ingest_db_client_error', describe(e)); });
  await client.connect();
  try { return await fn(client); }
  finally { closing = true; ctx.waitUntil(client.end().catch(() => {})); }
}

export async function inTransaction<T>(c: Client, fn: () => Promise<T>): Promise<T> {
  await c.query('BEGIN');
  try { const r = await fn(); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
}
```

**The drain loop** (`lanes.ts`):

```ts
export interface KindHandler {
  kind: string;
  group: string;                   // 'congress' | 'fec' | 'geo'; an 'fec' handler serves runs of both fec-2024
                                   // and fec-2026 and takes the cycle from the run's config
  phase: string;                   // the run phase whose items it processes
  bucket: string | null;           // rate-limit bucket for its host
  batch: number;                   // items claimed at once
  leaseSeconds: number;            // 720 light, 840 heavy
  exclusive?: boolean;             // FEC fetch/filter: one item, then end the invocation
  process(items: WorkItem[], c: Client, deps: Deps): Promise<void>;  // must succeedMany inside its transaction
}
```

- `Deps` = `{ env, fetch, raw, log, workerId, now }`. `fetch` is injected (production passes `globalThis.fetch`)
  so tests serve fixtures and count requests per URL.
- `scheduled()` returns at once if `INGEST_PAUSE` is set. Otherwise acquire a lane in pool `prod` (Task 4 SQL)
  with a 14-minute lease (under the 15-minute wall limit); if none, return.
- Loop until 9 minutes of wall time (no `exclusive` or `fec.part.load` item starts after 7 minutes):
  `reapExpiredLeases`, then `claimKinds(laneKinds, workerId, {limit:
  handler.batch})` for the first kind with eligible work; run the handler; on a thrown error, `fail` every item
  still claimed by this worker (the ledger's backoff applies); stop if nothing was claimed.
- Release the lane in `finally`.
- `workerId` = `lane-{n}-{crypto.randomUUID()}` per invocation.
- `INGEST_FAULT_AFTER=N`: the Nth batch transaction throws after its parent upserts and before its child
  writes and `succeedMany`. It logs `ingest_fault_injected` (lane, kind, batch) first, so a drill can prove the
  fault fired. Used by the resume tests and the production drill only.

**`fetch.ts`:** `fetchSource(deps, {url, bucket, kind, naturalKey, conditional?: {etag, lastModified},
redirect?, range?, check})` returns `{status: 'ok' | 'not-modified' | 'missing', bytes?, headers}`.
- Every request goes through `deps.fetch`, never the global. With `INGEST_OFFLINE` set it throws. A forced item
  (`payload.force`) never calls it: the handler reads `raw/sha256/…` for `payload.sha256` and bypasses skip rule 2.
  Before touching `ops.source_files` it upserts `ops.raw_objects` from the R2 object's size and custom metadata
  (url, fetched_at, etag, last_modified), because in a fresh database (the rebuild) the foreign key would fail.
- Takes a token before every attempt; `fetchWithRetry` semantics (timeouts, 408/425/429/5xx retries,
  `Retry-After`, `penalize` on 429/503); writes one `ops.fetch_log` row per attempt.
- Every source request sets `cache: 'no-store'` (passed through `fetchWithRetry`'s `init`): Spike S1 found that
  without it Cloudflare's subrequest cache answers repeat fetches (Results, Task 1, deviation 2). The per-attempt
  timeout stays at `fetchWithRetry`'s 30 s default or longer, never shorter: the 4 MB govinfo `hr` listing took
  7.6–10.4 s to its first byte (the other types were not measured). A test asserts both on the init `deps.fetch`
  receives.
- `check` is the per-source content rule: House rejects a body that doesn't start with `<?xml` and contain
  `<rollcall-vote` (**the 65-byte error body is transient: retry, never parse**); Senate treats a 301 as
  `missing`; JSON sources must parse; zips must start with `PK`.

**`archive.ts`:** `archiveBytes(deps, {bytes, url, contentType, etag, lastModified, source, naturalKey,
parserVersion})` computes sha256 with `crypto.subtle.digest`, puts to `raw/sha256/{aa}/{bb}/{sha}` only if
`RAW.head` misses, upserts `ops.raw_objects`, and returns `{sha256, unchanged}` where `unchanged` = the sha and
`parser_version` both equal `ops.source_files`. The caller updates `ops.source_files` **inside its data
transaction**, so a rolled-back batch is re-applied next time.

**`IngestAdmin`:** a Workflow whose `run(event, step)` switches on `event.payload.op`: `stats`
(`getQueueStats` + latest runs and failed assertions), `dead` (`getDeadItems`, 100), `redrive {kind}`, `replan
{group}` (runs the planner for one group now), `reparse {kind}` (re-arms a kind's items with version
`reparse-<timestamp>` and payload `{force: true, sha256: <ops.source_files.current_sha256>}`, so they replay from
R2 with no upstream request), `fec-reload {cycle, allowShrink?}`, `analyze {tables}` (runs `ANALYZE` as `dw_app`, with `SET LOCAL statement_timeout = '55s'` in its
transaction), `assertions {group}` (read-only: every `ops.count_assertions` row of the group's latest finished
run),
and `rebuild {sources}` (Task 25). Each op is one `step.do` with a fresh
client. Usage: `npx wrangler workflows trigger ingest-admin '{"op":"stats"}'`, then
`npx wrangler workflows instances describe ingest-admin <id> --json | jq` (without `--json` the step output is cut
at 5,000 characters).

**Tests** (workerd, `@cloudflare/vitest-plugin`; DB tests gated on `DB_TESTS` exactly as edge-health does,
with `HYPERDRIVE_INGEST` from the CI variable):
- the lane loop never exceeds `LANES` concurrent lanes (run 6 ticks concurrently against 4 lanes in a private pool: 4 drain,
  2 exit after one query);
- a paused system claims nothing;
- `fetchSource` retries the House 65-byte body and never returns it as `ok` (with an injected `deps.fetch` stub);
  a Senate 301 is `missing`; a 304 is `not-modified`;
- `archiveBytes` puts once for identical bytes (second call: `RAW.head` hit, no put);
- a handler error leaves no item `claimed` (all failed back to pending with `run_after` in the future);
- `INGEST_FAULT_AFTER` rolls back the faulted batch completely and logs `ingest_fault_injected`;
- a `reparse` item whose sha and parser_version are unchanged still rewrites its rows and makes no upstream request;
- with `INGEST_OFFLINE` set, `fetchSource` throws and an R2 put outside `rebuild-drill/` throws.

**Commit** after each green test group.

### Task 10: The run framework and the congress calendar (~6 h)

**Files:** `packages/ingest/src/{runs.ts,calendar.ts,registry.ts,finalizer.ts,planner/index.ts,assert.ts}`, tests.

**`calendar.ts`** (pure functions, unit-tested with a fake clock):

```ts
// A congress starts on January 3 of the odd year after the election.
export function congressOn(date: Date): number {
  const y = date.getUTCFullYear();
  const beforeJan3 = date.getUTCMonth() === 0 && date.getUTCDate() < 3;
  const effectiveYear = beforeJan3 ? y - 1 : y;
  return Math.floor((effectiveYear - 1789) / 2) + 1;
}
export function houseYear(congress: number, session: 1 | 2): number { return 2 * congress + 1787 + (session - 1); }
// Every congress from the 118th through the current one, so the 120th stays planned after the 121st begins.
export function configuredCongresses(date: Date): number[] {
  const cur = congressOn(date);
  return Array.from({ length: cur - 118 + 1 }, (_, i) => 118 + i);
}
// Only sessions whose calendar year has started.
export function sessionsToPlan(congress: number, date: Date): (1 | 2)[] {
  return ([1, 2] as const).filter((s) => houseYear(congress, s) <= date.getUTCFullYear());
}
// "Zero so far" is acceptable for a session only until Feb 15 of its year.
export function emptyIsOk(congress: number, session: 1 | 2, date: Date): boolean {
  return date < new Date(Date.UTC(houseYear(congress, session), 1, 15));
}
```

Tests at 2027-01-02, 2027-01-03, 2027-01-04 and 2027-02-16 (`congressOn` → 119, 120, 120, 120;
`emptyIsOk(120, 1, …)` → true, true, true, false); `houseYear(118, 1) = 2023`, `houseYear(119, 2) = 2026`;
`sessionsToPlan(120, 2027-03-01)` = [1]; an empty 120/2 is OK on 2028-01-10 and an error on 2028-02-16;
`configuredCongresses(2029-01-03)` = [118, 119, 120, 121].

**`registry.ts`:** every `KindHandler` declares `{group, phase}`. Each phase may declare an `enqueue(run)` step
(the planner runs it for a new run's first phase; the finalizer runs it once on each advance, idempotently via
`upsertWork` keys that include the run) and, for single-statement phases, a `phase.step` handler keyed
`{run_id}/{phase}`. The lane loop and the planner take the registry as a parameter, so tests register `it.<uuid>`
kinds and groups.

**`IngestAdmin replan {group}`:** register it here with `registerAdminOp('replan', …)` (Task 9 left it
unregistered): it runs the planner for one group now. Task 15 starts M2a with `replan congress`. Test: an unknown
group fails with the known groups in the error.

**`runs.ts`:** `startRun(c, group, phase, config)` (catches the unique violation → returns the existing running
run), `advancePhase`, `failRun(reason)`, `finishRun`, `abandonStaleRuns` (running > 7 days → abandoned; its
items persist and the next run re-plans them). `putManifest(c, deps, {runId, source, scope, keys})` sorts the
keys, writes them to `manifest/{source}/{scope}/{run_id}.txt`, and inserts `ops.source_manifests`. On a 304, or
when the index item wasn't re-armed, the planner reads the keys from the stored body (Architecture › Runs).

**`finalizer.ts`** (the `*/10` cron): reap expired leases; `abandonStaleRuns`; for each running run, if every
item with its `run_id` in the current phase is `succeeded` and none is `dead`, advance (the `assert` phase
enqueues `assert.chunk` items); if any is dead, `failRun` with the dead item list in `error`; when a run finishes,
write the rebuild index (`index/{source}/{run_id}.jsonl`, then `index/{source}/latest`) unless `INGEST_OFFLINE`
is set; prune `ops.fetch_log` older than 30 days. The index files ship with M2a (Task 15), so production holds
them long before the Task 25 drill.

**`assert.ts`:** `assert.chunk` items carry `{check, scope, chunk}`. The generic key-set check streams the
manifest's keys from R2 in chunks of 5,000 and runs
`SELECT k FROM UNNEST($1::text[]) k WHERE NOT EXISTS (<check's key query>)`, recording `expected`, `actual` and
up to 50 missing keys in `ops.count_assertions`. Each check registers its key query (e.g. for House rolls:
`SELECT 1 FROM voting.roll_calls r WHERE r.chamber='house' AND 'house/'||r.congress||'/'||r.session||'/'||r.roll_call_number = k`).

**Tests:** a run cannot start twice for one group; a phase doesn't advance while an item is pending; a dead item
fails the run and names the item; a key-set check with 12,345 expected keys and 3 missing (crossing the 5,000
chunk boundary) reports exactly those 3; the planner enqueues only the current phase's kinds; a 304 on an index
still yields a manifest of N keys; an empty manifest fails unless `emptyIsOk`; the index file is written when a
run finishes and not when `INGEST_OFFLINE` is set. **Commit.**

### Task 11: Members, terms and committees (~4 h)

**Files:** `packages/ingest/src/sources/legislators.ts`, `packages/ingest/src/parse/json-array-stream.ts`, tests,
fixtures (trimmed copies of the four files: 20 current members including one senator appointed mid-term, one
with two FEC ids, one House-to-Senate switcher; 10 historical members, 3 with terms ending after 2023-01-03).

- **Kind** `legis.file`, bucket `unitedstates.github.io`, 4 items keyed by file name, version = ETag.
- `legislators-historical.json` (13.5 MB) is scanned with a **streaming top-level array splitter** (tracks
  depth and string/escape state; emits each element's text for `JSON.parse`). Keep only people with a term ending
  strictly after the start of the earliest configured congress (2023-01-03 while the 118th is the first: everyone
  who served in the 118th or later; Daniel, 2026-12-09), plus an explicit exception list (`ALSO_KEEP` in
  `legislators-parse.ts`), today only M001200 (McEachin, whom the Clerk lists on 2023 roll 1; Task 15 fix 2). Test it on a fixture where an element contains `]`, `{` and escaped quotes in
  strings.
- **Writes** (one transaction per file):
  - `members.members` upsert on `bioguide_id`: names, `fec_ids`, `lis_member_id`, `icpsr_id`, `wikidata_id`,
    `ballotpedia_id`, `opensecrets_id`, `govtrack_id`, `thomas_id`, `votesmart_id`; `party`, `state_code`,
    `chamber`, `district`, `current_term_start`/`end` from the **latest** term; `is_active` = present in
    `legislators-current.json`; `website_url` = latest term `url`; `src_sha256`.
  - `members.member_terms`: replace that member's terms (DELETE by member, then UNNEST INSERT) in the same
    transaction. Chamber `rep` → `house`, `sen` → `senate`.
  - Committees (code = `thomas_id`; subcommittees as `{parent}{sub thomas_id}` with `parent_committee_id`) and
    current-congress memberships (`side`, `rank`, `title`), replaced per file. The memberships are filed under the
    congress `legislators-current.json` reflects: the newest configured congress in which some current term has
    started, from the body the run fetched (Daniel, 2026-12-09; not the calendar date).
  - The `committee-membership-current.json` item defers (60 s) until the other three items have succeeded at
    their current versions. These waits give their attempt back for 6 h after the run started, then count
    (`max_attempts` 20 for this kind). An unknown bioguide or committee code → defer, never a partial write.
    A body the database refuses (SQLSTATE class 22 or 23) dead-letters on its first attempt.
- Members that drop out of both files are **never deleted** (votes reference them); they keep their last state.
- **Manifest/assertions:** the bioguide key set of everyone kept by the rule above (640 on the 2026-12-09 files:
  539 current + 101 historical; 641 on the 2026-12-11 files with the exception list), committee and subcommittee counts, assignment count.
- **Unit tests** on the fixtures for every mapping above, and that a member with no `fec` id gets `{}`.
- **Carried from Task 10 review:** `sessionScopeEmptyIsOk` (`assert.ts`) only treats scopes ending
  `/{congress}/{session}` as possibly empty. govinfo BILLSTATUS scopes such as `120/hr` must also be empty-OK until
  Feb 15 of the congress's first session year (Architecture › rollover: a 404 on `BILLSTATUS/120` is "zero so far"
  until 2027-02-15). Extend it, with a test, before any BILLSTATUS check registers it. Enqueue steps arm items
  with `ctx.upsertWork` (Task 10 second review pass), not `upsertWork` directly.

**Commit.**

### Task 12: House roll calls (~6 h)

**Files:** `packages/ingest/src/sources/house.ts`, `packages/ingest/src/parse/house-clerk.ts` (ported from
`packages/ingestion/src/congress/house-clerk.ts`), `packages/ingest/src/vote-types.ts`,
`packages/ingest/src/vote-type-map.json`, tests, fixtures: rolls 2025/2 (Speaker election), one `Aye`/`No`
recorded vote, one quorum call, one with 432 rows, a vote on an amendment, the 65-byte error body.

**Index (the planner):** per configured congress and each of `sessionsToPlan(c, today)` (year from `houseYear`),
probe upward from the
highest roll already loaded: `Range: bytes=0-255` GETs looking for `<rollcall-vote`, doubling the step until a
miss, then binary search; **confirm the end twice** (N exists, N+1 and N+2 don't). Cross-check with
`GET https://api.congress.gov/v3/house-vote/{c}/{s}?limit=1&api_key=…` (`pagination.count`; send the key as the
`X-Api-Key` header through `fetchSource`'s `headers` where the API accepts it; a key left in the query string is
redacted from `ops.fetch_log`, R2 metadata and errors): **if the API
count exceeds N, fail the run** (the probe stopped early); if it is smaller, warn (the API's 118th coverage is
unverified). Manifest: keys `house/{c}/{s}/1..N`. A session with no rolls follows `emptyIsOk(c, s, today)`.

**Item** (kind `vote.house`, key `house/{c}/{s}/{roll}`, the manifest's key; the URL year comes from `houseYear`;
batch 10):
- Fetch; content check (Task 9); archive; skip rule.
- Parse; **congress, session and roll number come from the XML**; if the URL year disagrees, `failPermanent`.
  The port changes the old parser's "use today's date" fallback into a thrown error. Store `vote_question` and
  `document_ref` (from `legis-num`, normalized to `{congress}/{type}/{number}`, e.g. `119/hr/1`).
- Positions: `Yea`/`Aye` → Yea, `Nay`/`No` → Nay, `Present`, `Not Voting`; anything else (Speaker candidates)
  → `Other`, with the text kept in `position_raw`.
- **Vote types are resolved in SQL, not at parse time**, so fixing the map never needs a reparse. At the start of
  every planner run, `vote-types.ts` upserts `voting.vote_types` and then `voting.vote_type_map` from
  `vote-type-map.json` (no migration window needed). The congress `link` phase then runs:

  ```sql
  UPDATE voting.roll_calls r SET vote_type_code = m.code
  FROM voting.vote_type_map m
  WHERE m.chamber = r.chamber
    AND m.raw_value = regexp_replace(btrim(r.vote_question), '\s+', ' ', 'g')
    AND r.vote_type_code IS DISTINCT FROM m.code
  ```

  An unmapped question leaves a NULL code and fails the `unmapped_vote_types = 0` assertion (the dead list stays
  empty); a reviewed addition to the JSON fixes it on the next run. Seed the JSON from the fixtures plus a
  one-off local script (output kept in the scratchpad, not committed) that fetches every 2023–2026 House and
  Senate vote question at the bucket rates, so Task 15 fails only on genuinely new questions.
- **Before BEGIN**, one query finds the batch's unknown members:
  `SELECT b FROM UNNEST($1::text[]) b WHERE NOT EXISTS (SELECT 1 FROM members.members WHERE bioguide_id = b)`.
  Exactly the items that reference one dead-letter at once (`HouseDataError: house/{c}/{s}/{roll}: unknown
  bioguides …`, with the roll's vote date in the item's `result`); the rest proceed. The run then fails in the
  `votes` phase; recovery is the re-check below (Architecture › Outcomes per item).
- **One transaction per batch:** upsert `roll_calls` on (congress, chamber, session, roll_call_number) with
  `DO UPDATE … WHERE (cols…) IS DISTINCT FROM (EXCLUDED.cols…)`. **Then read the ids by natural key**, because
  `RETURNING` gives nothing for an unchanged row:
  `SELECT id, congress, session, roll_call_number FROM voting.roll_calls WHERE chamber = 'house' AND
  (congress, session, roll_call_number) IN (SELECT * FROM UNNEST($1::int[], $2::int[], $3::int[]))` (a batch can
  mix congresses). Then per roll call

  ```sql
  WITH v AS (
    SELECT * FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[]) AS t(bioguide, position, position_raw, party)
  ), unmatched AS (
    SELECT count(*) AS n FROM v LEFT JOIN members.members m ON m.bioguide_id = v.bioguide WHERE m.id IS NULL
  ), ins AS (
    INSERT INTO voting.votes (roll_call_id, member_id, position, position_raw, party_at_vote, vote_date)
    SELECT $1, m.id, v.position, v.position_raw, v.party, $6 FROM v JOIN members.members m ON m.bioguide_id = v.bioguide
    ON CONFLICT (roll_call_id, member_id) DO UPDATE
      SET position = EXCLUDED.position, position_raw = EXCLUDED.position_raw, party_at_vote = EXCLUDED.party_at_vote
      WHERE (voting.votes.position, voting.votes.position_raw, voting.votes.party_at_vote)
            IS DISTINCT FROM (EXCLUDED.position, EXCLUDED.position_raw, EXCLUDED.party_at_vote)
    RETURNING 1
  )
  SELECT (SELECT n FROM unmatched) AS unmatched, (SELECT count(*) FROM ins) AS written
  ```

  If `unmatched` > 0 anyway (a race with the pre-check), roll back, dead-letter only the offending item
  (`… unknown bioguides … at write time`), and re-run
  the rest in a new transaction; never a partial roll call. Then prune members the roll no longer lists:
  `DELETE FROM voting.votes WHERE roll_call_id = $1 AND member_id NOT IN (SELECT m.id FROM UNNEST($2::text[]) b
  JOIN members.members m ON m.bioguide_id = b)`; replace `roll_call_party_totals` with one grouped INSERT from the
  stored vote rows; run the in-item assertion; update `ops.source_files`; `succeedMany`; COMMIT.
- **In-item assertion**, after the writes and before `succeedMany`: `SELECT count(*) FROM voting.votes WHERE
  roll_call_id = $1` = number of `<recorded-vote>` elements = the XML totals sum. A mismatch throws and the batch
  rolls back.
- **Re-check policy** (planner): rolls voted in the last 14 days are re-armed nightly (version
  `recheck-{date}`), and so are dead rolls whose recorded vote date is that recent; the whole current session
  weekly on Sundays, dead rolls included; everything on a `PARSER_VERSION` bump. A dead roll outside the current
  session and older than 14 days needs `IngestAdmin redrive vote.house`.

**Tests:** each fixture's mapping; in a batch where one roll references an unknown bioguide, only that item
dead-letters (naming the bioguide) and the others are written, and the nightly re-check re-arms it once the member
is loaded; v2 of a roll with one member removed leaves exactly v2's rows; a forced
reparse that changes only positions rewrites the votes while the `roll_calls` row's `xmin` is unchanged; a map
addition fixes a NULL `vote_type_code` on the next link phase without a reparse; a 432-row roll written in one
statement; the in-item assertion catches a dropped row (mutate the
parsed array in the test); the probe finds N with a gap-free fixture server and refuses to stop at a single
transient miss. **Commit.**

### Task 13: Senate roll calls (~3 h)

**Files:** `packages/ingest/src/sources/senate.ts`, `packages/ingest/src/parse/senate-lis.ts` (ported from
`senate-clerk.ts`), tests, fixtures: `vote_menu_119_2.xml`, a 99-member vote, a cloture vote, an impeachment
vote with Guilty/Not Guilty (find one in the 116th if none exists since; otherwise a synthetic variant of a real
file, labelled as such), an en-bloc entry in a menu.

- **Index:** `vote_menu_{c}_{s}.xml` for each of `sessionsToPlan(c, today)` (bucket `senate.gov`,
  `If-Modified-Since`). Manifest = its vote numbers; on a 304 they come from the stored body. A 301 on the menu
  follows `emptyIsOk(c, s, today)`.
  `vote_date` in the menu has no year: take it from `congress_year`.
- **Item** (kind `vote.senate`, key `senate/{c}/{s}/{n}`): fetch with `redirect: 'manual'` (`checks.senate`
  makes it fetchSource's default and refuses an explicit `'follow'`, Task 9); a 301 for a listed
  vote is transient (`fail`); members by `lis_member_id`; party from `<party>`; positions include `Guilty` and
  `Not Guilty`; `majority_requirement` from the XML; same transaction shape and unmatched-member rule as the
  House (pre-check by `lis_member_id`, and a vote naming an unknown one dead-letters at once, as in Task 12; ids
  read by natural key; unlisted members pruned).
  `document_ref` from `<document><document_type>` + `<document_number>`.
- **In-item assertion:** stored rows for the vote = `<member>` elements = the XML `count` block's sum. **Never
  assert 100.**
- Same re-check policy as the House.

**Tests:** mapping per fixture; a 301 is retried, not stored; the 99-member vote passes its assertion; a 304 on
the menu still yields a manifest of N keys, and a vote missing from the database fails the run. **Commit.**

### Task 14: Resume, fencing and replay tests in CI (~4 h)

**File:** `packages/ingest/test/resume.integration.test.ts` (real Postgres via `HYPERDRIVE_INGEST`, R2 via
Miniflare, upstream via an injected `deps.fetch` fixture server that counts requests per URL; lanes in a private
pool, kinds and group `it.<uuid>…`).

1. **Interrupted backfill.** 23 House roll fixtures at batch size 10 (copies of real files in which the test
   mechanically rewrites `<congress>` to 901, the roll numbers to 1..23 and the bioguides to synthetic `Z9…`
   ids, served at `houseYear(901, 1)` URLs),
   with `INGEST_FAULT_AFTER=2`: batch 2's transaction throws after the roll-call upserts and before the votes.
   Run the lane loop to completion over repeated ticks. Assert: no roll call exists without its vote rows (no
   half-written roll); batch 1's URLs were fetched exactly once; final counts equal the manifest; batch 2's
   items have `attempts = 2`; nothing is dead.
2. **Lease loss.** Worker A claims, stalls past its lease (shorten it to 2 s); B reclaims and commits; A's
   commit rolls back because `succeedMany` returned 0, and the data A wrote is not visible.
3. **Replay is a no-op.** Re-arm the 23 items with `{force: true}` (so skip rule 2 can't short-circuit the
   upserts) and drain again: zero rows change
   (`updated_at` and `xmin` unchanged on `roll_calls`; vote rows untouched because of `IS DISTINCT FROM`).
4. **All-or-nothing roll.** A 432-row roll whose vote insert is forced to fail after the roll-call upsert leaves
   neither row behind.
5. **Stale rows are pruned.** v2 of a roll with one member removed, forced through, leaves exactly v2's rows and
   party totals.

Each test must be seen to fail against a deliberately broken variant (e.g. `succeedMany` outside the
transaction for test 1). **Commit.**

### Task 15: Deploy M2a, members and votes (**[Daniel]**, ~2 h)

0. **Admin window for migration 018** (`018_roll_call_vote_desc.sql`, from the Tasks 11–12 review fix pass; RDS
   is at 017). Apply it in an admin window as Task 5 did, steps 1–4 for 018 alone: open the operator /32; migrate
   as `dw_admin` over verify-full (expect `Running 018_roll_call_vote_desc` and nothing on a second run; the seed
   is already applied); verify as `dw_app` that `SELECT vote_desc FROM voting.roll_calls LIMIT 0` succeeds; close
   the /32 and confirm the security group again holds only the 15 CIDRs. **It must be applied before the House
   writer runs on RDS:** the writer writes `vote_desc`, so without it every House batch fails. Record it in Results.
1. Set the Hyperdrive id in `wrangler.jsonc`; regenerate types; `pnpm --filter @democracy-watch/ingest run deploy`
   with the crons **paused** (`INGEST_PAUSE=1`). Deploying first creates the Worker with workers.dev and preview
   URLs off; a `secret put` against a Worker that doesn't exist yet would create a placeholder without them.
2. Daniel enters the secrets: `npx wrangler secret put CONGRESS_API_KEY` and `FEC_API_KEY` (in `packages/ingest`;
   each put deploys a new version of the paused Worker). Their current location is unknown; if they can't be
   found, request new keys from api.data.gov (the OpenFEC and Congress.gov APIs share that key system).
3. Trigger `replan congress` through `IngestAdmin`, inspect `stats` (expected item counts per kind), then
   deploy with `INGEST_PAUSE=""`.
4. Watch it drain (`stats` every ~30 min; `wrangler tail` for errors; CloudWatch `CPUCreditBalance` and
   `FreeStorageSpace`). Expected wall time: members minutes, House about 2,100 rolls at 2/s, Senate about
   1,700 at 1/s, so a few hours.
5. **Done when** the congress run (phases `members → votes → link → assert`; `bill.status` joins the `votes` phase in Task 16) reaches
   `done` with every assertion passed (members, House rolls per session,
   Senate votes per session, per-roll vote rows, `unmapped_vote_types = 0`, dead = 0).
6. Record in Results: counts per table, wall time, CPU-credit behaviour, any host trouble. **M2a ships.**

### Task 16: Bills from BILLSTATUS (~8 h)

**Files:** `packages/ingest/src/sources/billstatus.ts`, `packages/ingest/src/parse/billstatus.ts`, tests,
fixtures: HR 1 of the 119th (2 MB, 493 amendments, 87 recorded votes, no cosponsors), a bill with cosponsors
including one withdrawn, a simple resolution, a bill whose sponsor is not in the fixture member set.

- **Planner:** for each configured congress, GET the 8 type listings
  (`https://www.govinfo.gov/bulkdata/json/BILLSTATUS/{c}/{type}`; types `hr s hjres sjres hconres sconres hres
  sres`), archive them as the manifest, and `upsertWork` one item per file with version
  `{size}:{formattedLastModifiedTime}`. Each listing fetch allows ≥ 30 s per attempt (Spike S1 measured 7.6–10.4 s
  to first byte for the 4 MB `hr` listing), and bill URLs come only from the listing, never from a number range
  (numbers are skipped: `hr6` 404s). Only changed files are re-armed (about 930 a week). This task adds the
  `bill.status` kind to the congress `votes` phase.
- **Item** (kind `bill.status`, key `{c}/{type}/{n}`, batch 25): `If-Modified-Since` (a 304 is a success only if the stored object's byte length equals the listing's `size`,
  else a transient `fail`);
  archive; skip rule; parse all 25 outside the transaction (a parse failure → `failPermanent` for that item
  only, the rest proceed).
- **One transaction per batch:** upsert `voting.bills` on (congress, bill_type, bill_number) with title,
  short title, `introduced_date`, `origin_chamber`, `latest_action`, `latest_action_date`, `became_law`,
  `law_number`, sponsor (by bioguide), `primary_policy_area_id` (find-or-create by name), `subjects`, the latest
  summary text in `summary`, `source_update_date`, `src_sha256` (`DO UPDATE … WHERE … IS DISTINCT FROM`), then
  read the ids by natural key over `(congress, bill_type, bill_number)` arrays, as in Task 12; replace `bill_actions`,
  `bill_summaries` and `bill_recorded_votes` per bill (dedupe recorded votes on chamber, congress, session,
  roll); upsert and prune `bill_cosponsors`. **Unknown sponsor or cosponsor bioguides are found before BEGIN, as in Task 12, and only those items are
  deferred.**
- **Link step** (the congress `link` phase, one `phase.step`): compute a target for **every** roll call in the
  configured congresses: the bill from `bill_recorded_votes` when exactly one bill references the roll, else the
  bill matching `roll_calls.document_ref` when exactly one does, else NULL (ambiguous or unreferenced). Then
  `UPDATE voting.roll_calls r SET bill_id = t.bill_id FROM targets t WHERE r.id = t.roll_call_id AND r.bill_id
  IS DISTINCT FROM t.bill_id`, so a link that becomes ambiguous or disappears is cleared. Ambiguous rolls go
  into the assertion detail. The same phase runs Task 12's vote-type UPDATE.
- **Assertions:** bill key set per (congress, type) from the listing manifest; every `bill_recorded_votes` row
  in scope resolves to a loaded roll call (`unresolved_recorded_votes = 0`, after the 14-day re-check window).
- The 2 MB HR 1 must parse within the CPU budget: test it.

**Commit.**

### Task 17: Bills backfill and the production resume drill (**[Daniel]**, ~3 h)

1. Deploy Task 16. `replan congress`. About 39,700 bill items at 4/s ≈ 3 hours.
2. **The drill (the exit criterion's resume half):** at about 50% through, deploy with `INGEST_FAULT_AFTER=3`
   for 15 minutes, then redeploy clean. (A 9-minute invocation runs only ~20 bill batches at 4/s, so a large N
   would never fire.)
3. **Proof**, recorded in Results: at least one `ingest_fault_injected` event per lane during the window (none
   means the drill is void: run it again); every assertion passes at the end; **no item that had succeeded before the
   fault was fetched again after it** (no `ops.fetch_log` rows after the fault time for those natural keys;
   earlier rows can be transient retries); no item is dead; the faulted batches show one extra attempt.
4. Record wall time, counts and CPU-credit behaviour. **M2b ships.**

### Task 18: Migrations 019–020, finance and geography (~4 h; needs Tasks 6 and 8)

**Files:** `packages/database/src/migrations/019_finance_bulk.sql`, `020_geo.sql` (018 is
`018_roll_call_vote_desc.sql`, Task 12), an integration test like
Task 3's; `packages/infrastructure/src/stacks/data-stack.ts` (+ its test): a CloudWatch alarm on the instance's
`FreeStorageSpace` < 6 GB, notifying the budget-alert address read from SSM `/democracy-watch/alerts/email` at
deploy time (never committed). It deploys with Task 19's window.

**`019_finance_bulk.sql`.** Replaces the never-populated legacy finance tables with tables shaped like the FEC
bulk files. `ref_sectors`, `ref_industries` and `classification_cache` stay (the taxonomy seed uses them).

```sql
DROP TABLE IF EXISTS finance.classified_contributions, finance.raw_contributions,
    finance.member_industry_totals, finance.member_top_donors, finance.member_funding_summary,
    finance.id_crosswalk, finance.fec_committee_cache;

-- cn: candidate master (header: cn_header_file.csv)
CREATE TABLE finance.fec_candidates (
    cycle SMALLINT NOT NULL, cand_id CHAR(9) NOT NULL,
    cand_name TEXT, cand_pty_affiliation TEXT, cand_election_yr SMALLINT, cand_office_st TEXT,
    cand_office CHAR(1), cand_office_district TEXT, cand_ici CHAR(1), cand_status CHAR(1), cand_pcc CHAR(9),
    cand_st1 TEXT, cand_st2 TEXT, cand_city TEXT, cand_st TEXT, cand_zip TEXT,
    src_sha256 CHAR(64) NOT NULL,
    PRIMARY KEY (cycle, cand_id)
);
-- cm: committee master
CREATE TABLE finance.fec_committees (
    cycle SMALLINT NOT NULL, cmte_id CHAR(9) NOT NULL,
    cmte_nm TEXT, tres_nm TEXT, cmte_st1 TEXT, cmte_st2 TEXT, cmte_city TEXT, cmte_st TEXT, cmte_zip TEXT,
    cmte_dsgn CHAR(1), cmte_tp CHAR(1), cmte_pty_affiliation TEXT, cmte_filing_freq CHAR(1), org_tp CHAR(1),
    connected_org_nm TEXT, cand_id CHAR(9),
    src_sha256 CHAR(64) NOT NULL,
    PRIMARY KEY (cycle, cmte_id)
);
-- ccl: candidate-committee linkages
CREATE TABLE finance.fec_linkages (
    cycle SMALLINT NOT NULL, linkage_id BIGINT NOT NULL,
    cand_id CHAR(9) NOT NULL, cand_election_yr SMALLINT, fec_election_yr SMALLINT, cmte_id CHAR(9) NOT NULL,
    cmte_tp CHAR(1), cmte_dsgn CHAR(1),
    src_sha256 CHAR(64) NOT NULL,
    PRIMARY KEY (cycle, linkage_id)
);
CREATE INDEX idx_fec_linkages_cand ON finance.fec_linkages (cycle, cand_id);
-- weball (all candidates) and webl (House/Senate current campaigns): same 30 columns
CREATE TABLE finance.fec_candidate_summaries (
    cycle SMALLINT NOT NULL, source_file TEXT NOT NULL CHECK (source_file IN ('weball', 'webl')),
    cand_id CHAR(9) NOT NULL, cand_name TEXT, cand_ici CHAR(1), pty_cd TEXT, cand_pty_affiliation TEXT,
    ttl_receipts NUMERIC(14,2), trans_from_auth NUMERIC(14,2), ttl_disb NUMERIC(14,2), trans_to_auth NUMERIC(14,2),
    coh_bop NUMERIC(14,2), coh_cop NUMERIC(14,2), cand_contrib NUMERIC(14,2), cand_loans NUMERIC(14,2),
    other_loans NUMERIC(14,2), cand_loan_repay NUMERIC(14,2), other_loan_repay NUMERIC(14,2),
    debts_owed_by NUMERIC(14,2), ttl_indiv_contrib NUMERIC(14,2), cand_office_st TEXT, cand_office_district TEXT,
    spec_election TEXT, prim_election TEXT, run_election TEXT, gen_election TEXT, gen_election_precent NUMERIC,
    other_pol_cmte_contrib NUMERIC(14,2), pol_pty_contrib NUMERIC(14,2), cvg_end_dt DATE,
    indiv_refunds NUMERIC(14,2), cmte_refunds NUMERIC(14,2),
    src_sha256 CHAR(64) NOT NULL,
    PRIMARY KEY (cycle, source_file, cand_id)
);
-- webk: PAC and party summaries (27 columns)
CREATE TABLE finance.fec_committee_summaries (
    cycle SMALLINT NOT NULL, cmte_id CHAR(9) NOT NULL, cmte_nm TEXT, cmte_tp CHAR(1), cmte_dsgn CHAR(1),
    cmte_filing_freq CHAR(1), ttl_receipts NUMERIC(14,2), trans_from_aff NUMERIC(14,2), indv_contrib NUMERIC(14,2),
    other_pol_cmte_contrib NUMERIC(14,2), cand_contrib NUMERIC(14,2), cand_loans NUMERIC(14,2),
    ttl_loans_received NUMERIC(14,2), ttl_disb NUMERIC(14,2), tranf_to_aff NUMERIC(14,2), indv_refunds NUMERIC(14,2),
    other_pol_cmte_refunds NUMERIC(14,2), cand_loan_repay NUMERIC(14,2), loan_repay NUMERIC(14,2),
    coh_bop NUMERIC(14,2), coh_cop NUMERIC(14,2), debts_owed_by NUMERIC(14,2), nonfed_trans_received NUMERIC(14,2),
    contrib_to_other_cmte NUMERIC(14,2), ind_exp NUMERIC(14,2), pty_coord_exp NUMERIC(14,2),
    nonfed_share_exp NUMERIC(14,2), cvg_end_dt DATE,
    src_sha256 CHAR(64) NOT NULL,
    PRIMARY KEY (cycle, cmte_id)
);
-- independent_expenditure_{yyyy}.csv (23 columns). Replaced per file: the natural key's uniqueness is unverified.
CREATE TABLE finance.fec_indep_exp (
    cycle SMALLINT NOT NULL, line_no INT NOT NULL,
    cand_id TEXT, cand_name TEXT, spe_id TEXT, spe_nam TEXT, ele_type TEXT, can_office_state TEXT,
    can_office_dis TEXT, can_office TEXT, cand_pty_aff TEXT, exp_amo NUMERIC(14,2), exp_date DATE,
    agg_amo NUMERIC(14,2), sup_opp TEXT, pur TEXT, pay TEXT, file_num BIGINT, amndt_ind TEXT, tran_id TEXT,
    image_num TEXT, receipt_dat DATE, fec_election_yr SMALLINT, prev_file_num BIGINT, dissem_dt DATE,
    src_sha256 CHAR(64) NOT NULL,
    PRIMARY KEY (cycle, line_no)
);
CREATE INDEX idx_fec_indep_exp_cand ON finance.fec_indep_exp (cycle, cand_id);

-- Leadership PACs and their sponsors, from OpenFEC (bulk cm links only 37 of 949).
CREATE TABLE finance.fec_leadership_pac_sponsors (
    cycle SMALLINT NOT NULL, cmte_id CHAR(9) NOT NULL, sponsor_cand_id CHAR(9) NOT NULL,
    run_id UUID NOT NULL,
    PRIMARY KEY (cycle, cmte_id, sponsor_cand_id)
);

-- The committee scope (S5) is computed once per FEC run and pinned by its sha256.
CREATE TABLE finance.fec_scope_sets (
    cycle SMALLINT NOT NULL, scope_sha CHAR(64) NOT NULL, n INT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (cycle, scope_sha)
);
CREATE TABLE finance.fec_committee_scope (
    cycle SMALLINT NOT NULL, scope_sha CHAR(64) NOT NULL, cmte_id CHAR(9) NOT NULL, reasons TEXT[] NOT NULL,
    PRIMARY KEY (cycle, scope_sha, cmte_id),
    FOREIGN KEY (cycle, scope_sha) REFERENCES finance.fec_scope_sets (cycle, scope_sha) ON DELETE CASCADE
);

-- One row per by_date member of an indiv zip: the provenance and the reconciliation state.
CREATE TABLE finance.fec_indiv_members (
    id                SMALLINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    cycle             SMALLINT NOT NULL,
    member_name       TEXT NOT NULL,            -- e.g. by_date/itcont_2026_20250101_20250131.txt
    crc32             BIGINT NOT NULL,
    csize             BIGINT NOT NULL,
    usize             BIGINT NOT NULL,
    zip_url           TEXT NOT NULL,
    zip_last_modified TEXT NOT NULL,
    raw_r2_key        TEXT,
    scope_sha         CHAR(64),
    total_lines       BIGINT,
    kept_lines        BIGINT,
    ends_with_newline BOOLEAN,
    filter_run        UUID,                     -- the run whose stage parts are current; older part loads are obsolete
    present           BOOLEAN NOT NULL DEFAULT TRUE,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (cycle, member_name)
);

-- Per-member, per-committee totals from the filter. The reconciliation assertion compares fec_indiv against
-- these, so it never depends on objects under the expiring stage/ prefix.
CREATE TABLE finance.fec_indiv_member_cmte_totals (
    member_id SMALLINT NOT NULL REFERENCES finance.fec_indiv_members(id) ON DELETE CASCADE,
    cmte_id   CHAR(9) NOT NULL,
    n         BIGINT NOT NULL,
    sum_cents BIGINT NOT NULL,
    PRIMARY KEY (member_id, cmte_id)
);

-- Itemized individual receipts (indiv), filtered to the scope. ~22M rows, budget ~330–360 B/row.
CREATE TABLE finance.fec_indiv (
    sub_id          BIGINT PRIMARY KEY,
    cycle           SMALLINT NOT NULL,
    cmte_id         CHAR(9) NOT NULL,
    amndt_ind       CHAR(1),
    rpt_tp          TEXT,
    transaction_pgi TEXT,
    image_num       TEXT,
    transaction_tp  TEXT,
    entity_tp       TEXT,
    name            TEXT,                       -- contributor PII: keep column-allowlisted for paid exports
    city            TEXT,
    state           TEXT,
    zip_code        TEXT,
    employer        TEXT,
    occupation      TEXT,
    transaction_dt  DATE,                       -- NULL when the source date is invalid
    transaction_amt NUMERIC(14,2),
    other_id        TEXT,
    tran_id         TEXT,
    file_num        BIGINT,
    memo_cd         CHAR(1),
    memo_text       TEXT,
    src_member_id   SMALLINT NOT NULL REFERENCES finance.fec_indiv_members(id) ON DELETE RESTRICT
);
CREATE INDEX idx_fec_indiv_cmte_date ON finance.fec_indiv (cmte_id, transaction_dt);
CREATE INDEX idx_fec_indiv_member ON finance.fec_indiv (src_member_id, sub_id);

-- pas2: committee contributions to candidates. Small enough to replace per cycle.
CREATE TABLE finance.fec_pas2 (
    sub_id BIGINT PRIMARY KEY, cycle SMALLINT NOT NULL, cmte_id CHAR(9) NOT NULL, amndt_ind CHAR(1),
    rpt_tp TEXT, transaction_pgi TEXT, image_num TEXT, transaction_tp TEXT, entity_tp TEXT, name TEXT,
    city TEXT, state TEXT, zip_code TEXT, employer TEXT, occupation TEXT, transaction_dt DATE,
    transaction_amt NUMERIC(14,2), other_id TEXT, cand_id CHAR(9), tran_id TEXT, file_num BIGINT,
    memo_cd CHAR(1), memo_text TEXT,
    src_sha256 CHAR(64) NOT NULL
);
CREATE INDEX idx_fec_pas2_cand ON finance.fec_pas2 (cycle, cand_id);
```

**`ANALYZE` as `dw_app`:** PostgreSQL 17's `MAINTAIN` privilege allows it (verified on PG 17.12). Don't put the
grant in 019: CI migrates before `dw_app` exists. Add it to `packages/database/src/roles/app-role.sql`:

```sql
DO $$ BEGIN
  IF to_regclass('finance.fec_indiv') IS NOT NULL THEN
    GRANT MAINTAIN ON finance.fec_indiv, finance.fec_pas2 TO dw_app;
  END IF;
END $$;
```

CI already applies the app role after migrating; production re-runs it in Task 19.

**`020_geo.sql`.** One ZIP table. The two existing ones conflict, and `get_representatives_for_zip()` references
columns that don't exist, so it fails when called.

```sql
DROP FUNCTION IF EXISTS members.get_representatives_for_zip(VARCHAR);
DROP FUNCTION IF EXISTS members.get_districts_for_zip(VARCHAR);
DROP TABLE IF EXISTS members.zip_to_districts;               -- its trigger goes with it
DROP FUNCTION IF EXISTS members.update_zip_districts_timestamp();
DROP TABLE IF EXISTS public.zip_districts;
CREATE TABLE public.zip_districts (
    zcta       CHAR(5) NOT NULL,
    state_code CHAR(2) NOT NULL REFERENCES public.states(code),
    district   SMALLINT NOT NULL CHECK (district >= 0),       -- 0 = at-large or delegate
    congress   SMALLINT NOT NULL,                             -- the district map's congress (119)
    land_share NUMERIC(6,5) NOT NULL,                         -- share of the ZCTA's land in this district
    source     TEXT NOT NULL,
    src_sha256 CHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (zcta, state_code, district, congress)
);
```

`packages/api` reads the dropped ZIP table; it is rewritten in M4. **Commit.**

### Task 19: Admin window 2 (**[Daniel]**, ~1.5 h)

As Task 5 steps 1–4 for 019–020. Before closing the /32, re-run `pnpm --filter @democracy-watch/database app-role`
as `dw_admin` with `DW_APP_PASSWORD` read from Secrets Manager `democracy-watch/dw_app` into a shell variable (the
**same** value, so Hyperdrive keeps working), which adds the `MAINTAIN` grant. Verify
`SELECT has_table_privilege('dw_app', 'finance.fec_indiv', 'MAINTAIN')` is true. Record in Results.

### Task 20: FEC small files, leadership PACs and the scope (~7 h)

**Files:** `packages/ingest/src/sources/fec-small.ts`, `fec-lpac.ts`, `fec-scope.ts`,
`packages/ingest/src/parse/{zip.ts,pipe.ts,csv.ts,fec-dates.ts}`, tests, fixtures (the first 200 lines of each
real file, re-zipped with the same layout; the real IE CSV head).

- **Planner** (FEC groups `fec-2024`, `fec-2026`): `HEAD https://www.fec.gov/files/bulk-downloads/{yyyy}/{file}`
  (follows the 302); version = S3 `Last-Modified` + `ETag`. Files: `cn{yy}.zip`, `cm{yy}.zip`, `ccl{yy}.zip`,
  `weball{yy}.zip`, `webl{yy}.zip`, `webk{yy}.zip`, `pas2{yy}.zip`, `independent_expenditure_{yyyy}.csv`.
- **`zip.ts`:** read the end-of-central-directory (signature `0x06054b50`; for zip64 the locator `0x07064b50`
  and record `0x06064b50`), walk central-directory entries (`0x02014b50`; zip64 sizes and offset come from
  extra field `0x0001` when the 32-bit fields are `0xFFFFFFFF`), and for a member return
  `{name, method, crc32, csize, usize, localHeaderOffset}`. `dataOffset(localHeaderBytes)` reads the local header
  (`0x04034b50`) and adds **its own** name and extra lengths. Tested on: a small real zip, a synthetic zip64
  built in the test, and a member whose local extra length differs from the central one.
- **Item** (kind `fec.file`): buffer and archive the whole small file (largest is ~25 MB); inflate its single
  member through `DecompressionStream('deflate-raw')`; split lines; decode as UTF-8 with `fatal: true`,
  falling back to latin-1 per line (2024's `cn`/`ccl` are UTF-8, other files latin-1); split on `|`. The IE
  CSV uses an RFC 4180 parser with its header row.
- **Writes:** replace per (cycle, file) in one transaction: `DELETE … WHERE cycle = $1` (and `source_file` for
  the summaries), then inflate and parse **incrementally inside the transaction**, flushing every 5k rows (Task
  7's number) as one `UNNEST` INSERT. Never hold the whole file as rows: the isolate has 128 MB and a parsed
  `pas2` alone is ~200 MB; only the compressed bytes (≤ 25 MB) stay in memory. This is database I/O only, no
  upstream request, so the no-network-in-a-transaction rule holds. Duplicate primary keys: duplicates whose
  lines are byte-identical are collapsed and counted (a `Map` of key → 32-bit line hash, a number, to stay small); duplicates with differing
  content `failPermanent` the item, listing up to 50 keys, until a per-file rule is added. `pas2` goes to
  `fec_pas2` the same way.
- **Assertion:** rows = distinct keys in the verified stream, with zero rejected lines.
- **Leadership PACs** (kind `fec.lpac.page`, bucket `fec.gov`): `GET https://api.open.fec.gov/v1/committees/?designation=D&cycle={yyyy}&per_page=100&page={n}`
  with the key in the `X-Api-Key` header (`fetchSource`'s `headers`; api.data.gov, which fronts OpenFEC, documents
  the header; confirm it in the first live call, and fall back to `api_key=…`, which fetchSource redacts);
  page 1 enqueues the rest from `pagination.pages`. Items use version = `run_id`, so every run re-fetches every
  page. Write `(cmte_id, sponsor_cand_id)` for each `sponsor_candidate_ids` entry with the run's `run_id`. The
  `scope` phase step begins by asserting that the distinct `cmte_id`s written for (cycle, run_id) equal `pagination.count` as
  reported by both the first and the last page (recorded in `ops.count_assertions`); only then delete the
  cycle's rows from other runs. A mismatch (the set moved under offset pagination) fails the run and keeps the
  previous rows.
- **Scope** (FEC phase `scope`, one `phase.step`; gated on the congress `members` phase having succeeded once):
  one statement computes S5 for the cycle and pins it:

  ```sql
  WITH cands AS (
    SELECT cand_id, cand_pcc FROM finance.fec_candidates WHERE cycle = $1 AND cand_office IN ('H', 'S')
  ), reasons AS (
    SELECT cand_pcc AS cmte_id, 'pcc' AS reason FROM cands WHERE cand_pcc IS NOT NULL
    UNION ALL SELECT l.cmte_id, 'ccl-' || l.cmte_dsgn FROM finance.fec_linkages l JOIN cands USING (cand_id)
              WHERE l.cycle = $1 AND l.cmte_dsgn IN ('P', 'A')
    UNION ALL SELECT m.cmte_id, 'cm-' || m.cmte_dsgn FROM finance.fec_committees m JOIN cands c ON c.cand_id = m.cand_id
              WHERE m.cycle = $1 AND m.cmte_dsgn IN ('P', 'A')
    UNION ALL SELECT s.cmte_id, 'lpac-openfec' FROM finance.fec_leadership_pac_sponsors s
              JOIN members.members mm ON s.sponsor_cand_id = ANY (mm.fec_ids) WHERE s.cycle = $1
    UNION ALL SELECT m.cmte_id, 'lpac-cm' FROM finance.fec_committees m
              JOIN members.members mm ON m.cand_id = ANY (mm.fec_ids) WHERE m.cycle = $1 AND m.cmte_dsgn = 'D'
    UNION ALL SELECT l.cmte_id, 'lpac-ccl' FROM finance.fec_linkages l
              JOIN members.members mm ON l.cand_id = ANY (mm.fec_ids) WHERE l.cycle = $1 AND l.cmte_dsgn = 'D'
  )
  SELECT cmte_id, array_agg(DISTINCT reason ORDER BY reason) AS reasons
  FROM reasons
  WHERE cmte_id NOT IN ('C00401224', 'C00694323')   -- ActBlue, WinRed: their gifts appear under the recipient
  GROUP BY cmte_id ORDER BY cmte_id
  ```

  `scope_sha` = sha256 of the sorted `cmte_id`s joined by `\n`. Insert `fec_scope_sets` and
  `fec_committee_scope` (idempotent on the primary key), and write the list to `manifest/fec/{cycle}/scope/{sha}.txt` (never expires; the rebuild filters with it).
  **Shrink guard:** if the new scope drops more than 1% of the committees in the cycle's previously pinned scope,
  fail the run with the dropped list; `fec-reload {cycle, allowShrink: true}` overrides. Register that op here
  with `registerAdminOp('fec-reload', …)` (Task 9 left it unregistered); test that the shrink guard fails a run
  without `allowShrink` and passes with it.
  **Sanity check, recorded in Results:** for 2026 the set should be close to Q8's 6,863 committees (S5), 3,392
  of them with 2026 rows.

**Commit.**

### Task 21: FEC itemized, planning, member fetch and filter (~9 h)

**Files:** `packages/ingest/src/sources/fec-indiv/{plan.ts,fetch.ts,filter.ts}`, `packages/ingest/src/parse/{lines.ts,crc32.ts}`, tests.

- **Plan** (FEC phase `members`, one `phase.step`; at most one active run per cycle): runs in every FEC run and
  enqueues nothing when neither the member CRCs nor the `scope_sha` changed (a scope-only change still
  re-filters). Read the zip's EOCD and central directory with Range
  GETs (bucket `fec-bulk`) and record the zip's ETag in the run's `config`; **never download the whole zip or `itcont.txt`.**
  **Every Range GET goes directly to the S3 Location** (Task 6): resolve it each run with a `HEAD` on the fec.gov URL
  with `redirect: 'manual'` (never hard-code the cloud.gov bucket host) and record it in `config` with the ETag. Through
  www.fec.gov, a range past byte 138 answers 416 and any `If-Match` answers 412, so a 412 there can't tell a
  regenerated zip from an unchanged one. Both zips carry a ZIP64 EOCD; the `by_date` members need no ZIP64 extras.
  - **Assert Σ uncompressed size(`by_date/*`) = uncompressed size(`itcont.txt`)**, counting the tail member and
    `itcont_{yyyy}_invalid_dates.txt`. A mismatch fails the run.
  - Per `by_date` member, version = `{crc32}:{csize}:{scope_sha}`: CRC changed → `fec.member.fetch`; only the
    scope changed → `fec.member.filter` from the archived raw object; both unchanged → nothing. Members known
    to the database but absent from the central directory → `present = false` (swept in Task 22).
- **Fetch** (kind `fec.member.fetch`, lane 4, exclusive): read the local header; Range-GET exactly `csize`
  bytes; `RAW.put('raw/fec/{cycle}/indiv/{member}/{crc32}-{csize}.deflate', body.pipeThrough(new FixedLengthStream(csize)))`;
  verify the stored size; upsert `fec_indiv_members`; in the same transaction, enqueue the member's filter item.
  Both Range GETs send `If-Match: <the ETag the plan recorded>`: a 412 (FEC regenerated the zip mid-run) fails
  the run, and the next plan re-reads the directory. The local header's file name must equal `member_name`.
- **Filter** (kind `fec.member.filter`, lane 4, exclusive; ≤ 90 s CPU per Task 6):
  - `RAW.get` → `DecompressionStream('deflate-raw')`, with a running CRC32 and byte count.
  - `lines.ts`: a byte-level splitter on `0x0a` that carries a partial line across chunks (tested with a line
    split at every possible offset of a small input). At end of stream it emits any non-empty remainder as a
    final line. The filter checks Σ(line bytes + 1 per newline) + remainder = `usize` and records
    `ends_with_newline`. An empty line is a rejected line, never silently skipped. Tests also cover input with no
    trailing newline and input ending in two newlines.
  - Keep a line if its first 9 bytes are a `cmte_id` in the pinned scope `Set` (read from
    `finance.fec_committee_scope` for the pinned `scope_sha`); decode only kept lines.
  - Write 25k-row parts, each buffered, gzipped (`CompressionStream('gzip')`) and put with a known length:
    `stage/fec/{cycle}/{run}/{member}/part-{NNNN}.tsv.gz`.
  - Collect kept `SUB_ID`s in a growable `BigInt64Array`, sort, write `ids.bin`.
  - Write `member.json` **last**, as the commit marker: `total_lines`, `kept_lines`, `parts`, and per committee
    `{count, sum_cents}`.
  - At the end, **CRC32 must equal the central directory's and bytes must equal `usize`**. On a mismatch the
    filter deletes the raw object, clears `raw_r2_key`, re-arms `fec.member.fetch` with version
    `{crc32}:{csize}:{scope_sha}:refetch-{n}` (a new version, so `upsertWork` re-arms it; the refetch enqueues its
    filter item with the same suffix), and succeeds with `{refetch: true}`. After two refetches a mismatch fails
    the run instead: a deterministic mismatch is a bug, not bad bytes.
  - Transaction: update `fec_indiv_members` (`scope_sha`, line counts, `ends_with_newline`, `filter_run` = this
    run); replace the member's rows in `finance.fec_indiv_member_cmte_totals` from `member.json`; mark the
    member's pending `fec.part.load` items from older runs as succeeded with result `{obsolete: true}`;
    `upsertWork` this run's `fec.part.load` items (version = `{run}:{part}`); if `upsertWork` reports
    `skippedClaimed`, roll back and `fail` (retry later); succeed.
  - A filter killed mid-stream reruns deterministically and overwrites the same part keys; load items exist only
    after `member.json` commits.

**Tests:** a synthetic zip with three `by_date` members of 61,234, 40,001 and 7 lines plus an `invalid_dates`
member, built in the test with real field layouts; CRC mismatch detection (flip one byte); scope-only change
produces filter items and no fetch; a vanished member is marked `present = false`; a CRC mismatch re-arms the
fetch and deletes the bad object; a 412 on `If-Match` fails the run. **Commit.**

### Task 22: FEC itemized, load, sweep and assert (~9 h)

**Files:** `packages/ingest/src/sources/fec-indiv/{load.ts,sweep.ts,assert.ts}`, tests.

- **Load** (kind `fec.part.load`, lanes 3–4): read the part; 5 × 5k-row `UNNEST` upserts (Task 7's batch size)
  in one transaction with `succeedMany`. The transaction first runs `SELECT 1 FROM finance.fec_indiv_members
  WHERE id = $member AND filter_run = $run FOR SHARE`; no row means a newer filter superseded this part, so it
  succeeds with `{obsolete: true}` and writes nothing:

  ```sql
  INSERT INTO finance.fec_indiv (sub_id, cycle, cmte_id, …, src_member_id)
  SELECT * FROM UNNEST($1::bigint[], $2::smallint[], $3::text[], …, $23::smallint[])
  ON CONFLICT (sub_id) DO UPDATE SET cycle = EXCLUDED.cycle, cmte_id = EXCLUDED.cmte_id, …,
                                     src_member_id = EXCLUDED.src_member_id
  WHERE (finance.fec_indiv.cmte_id, …, finance.fec_indiv.src_member_id)
        IS DISTINCT FROM (EXCLUDED.cmte_id, …, EXCLUDED.src_member_id)
  ```

  No run stamp is ever compared, so an unchanged row writes nothing. A row that moved to another member gets
  its `src_member_id` rewritten.
  **`SUB_ID` is never a JS number** (values reach 4.1 × 10¹⁸, above 2⁵³): parse it as a string, validate
  `/^\d{1,19}$/`, pass it as text in `$1::bigint[]`, and convert `ids.bin` values with `.toString()` for sweep
  parameters. A unit test round-trips 4123120251299841031.
- **Sweep** (FEC phase `sweep`, after every load of the run succeeded; kind `fec.member.sweep`): for each member
  whose rows changed, walk its sorted `ids.bin` in windows of 50,000 ids. Window *i* covers
  `(ids[50000·i − 1], ids[50000·(i+1) − 1]]`, with the first window open below and the last open above. There are k = max(1, ⌈n / 50,000⌉) windows: with
  n = 0 the single window is open on both sides with an empty `$4`, which deletes every row of the member, and
  window k − 1 is open above even when n is a multiple of 50,000. Pass NULL for an open bound:

  ```sql
  DELETE FROM finance.fec_indiv f
  WHERE f.src_member_id = $1
    AND ($2::bigint IS NULL OR f.sub_id > $2)       -- NULL: open below
    AND ($3::bigint IS NULL OR f.sub_id <= $3)      -- NULL: open above
    AND NOT EXISTS (SELECT 1 FROM UNNEST($4::bigint[]) AS k(id) WHERE k.id = f.sub_id)
  ```

  Members with `present = false`: delete all their rows in `sub_id`-range batches, then delete the member row.
  Together this handles amendments (new `SUB_ID`s plus superseded originals that disappear), withdrawn rows,
  rows re-sliced between members, and committees entering or leaving the scope.
- **Assert** (kind `assert.chunk`): per member, `count(*) WHERE src_member_id = $m` = `kept_lines`; per
  committee, `(count, sum(transaction_amt))` = `SELECT cmte_id, sum(n), sum(sum_cents) FROM
  finance.fec_indiv_member_cmte_totals GROUP BY cmte_id` (pure SQL; never reads `stage/`; both sides include memo
  rows, because this reconciles storage, not reporting), in about 64 `cmte_id`-range chunks; the Σ-size check from Task 21. **On a mismatch the run fails, and the next run automatically does one
  full reconcile** (re-filter every member from R2, load, sweep). A second consecutive failure stays failed.
- **Re-measure throughput** on the real `finance.fec_indiv` during the first 2024 loads (p95 per 5k upsert, for
  first inserts and for replays). Task 7 measured narrow plain inserts; if p95 exceeds 5 s here, drop to 2k rows
  before continuing Task 23.

**CI test (d), the FEC resume test:** the Task 21 synthetic zip, end to end; kill the run after part 2 of 3
loads; resume; DB rows equal `kept_lines` and committee sums match. Then **version 2** of the zip with one row
removed, one changed, one moved between members, one committee added to the scope and one member vanished:
after the sweep the table equals the exact expected set. Also: a member whose re-filter keeps 0 lines ends with
0 rows; a member with exactly 100,000 kept ids plus one stale row above `ids[99999]` loses that row; an old-run
part load drained after the new run's filter writes nothing. Seen to fail with the sweep disabled. **Commit.**

### Task 23: FEC backfill, 2024 and 2026 (**[Daniel]**, ~3 h; the M2 data exit)

1. Deploy. `replan fec-2024` and `replan fec-2026`. The database grows by about 7.5–8 GB: watch CloudWatch
   `FreeStorageSpace` (the volume autoscales to 100 GB at +$0.115/GB-month) and `CPUCreditBalance` (T4g
   Unlimited charges for sustained surplus; expect a few dollars once).
2. After the loads: `npx wrangler workflows trigger ingest-admin '{"op":"analyze","tables":["finance.fec_indiv","finance.fec_pas2"]}'`.
   `ANALYZE` only warns when the privilege is missing, so confirm with `SELECT relname, last_analyze FROM
   pg_stat_user_tables WHERE relname IN ('fec_indiv', 'fec_pas2')` that both were just analyzed.
3. **Done when** both FEC runs reach `done` with every assertion passed, and the congress run's latest
   assertions still pass.
4. Record in Results: rows per table per cycle, the scope size, storage used, wall time, CPU credits.
   **This is the M2 data exit:** full corpus loaded, row-count assertions passing, resume drill recorded (Task 17).
   M2 closes when Task 25's rebuild drill is recorded too.

### Task 24: ZIP → 119th-district crosswalk (~3 h)

**Files:** `packages/ingest/src/sources/geo.ts`, tests, fixture (the file's first 500 lines).

- Find the Census 2020 ZCTA5 ↔ CD119 relationship file under `https://www2.census.gov/geo/docs/maps-data/data/rel2020/`
  (confirm the exact name and columns in the task and record them here). Kind `geo.zcta`, bucket `census.gov`,
  version = `Last-Modified`.
- Parse: state from the district GEOID's 2-digit FIPS (a constant FIPS → postal map in code, covering DC and the
  territories); district from the last 2 digits (`00` and `98` → 0); skip unassigned (`ZZ`) rows;
  `land_share` = land area of the part / land area of the ZCTA.
- Replace per file in one transaction. Assertion: rows = parsed lines kept.
- **Known limit:** states that redrew districts after 2022 aren't reflected in a CD119 file; record which states
  in Results when the file's notes say so, for M4 to flag.
- Geo phases: `files → assert → done`. **[Daniel]** deploy, then
  `npx wrangler workflows trigger ingest-admin '{"op":"replan","group":"geo"}'`. Done when the geo run reaches
  `done`; record the row count and the redistricted states in Results.

**Commit.**

### Task 25: The rebuild-from-R2 drill (**[Daniel]**, ~3 h)

This is the M2 backup proof (decision 4). The index files it reads have been written by every run that finished
since Task 15 (Task 10's finalizer), so production already holds them. **[Daniel]** because the drill reads and
writes production `dw-raw` over a read-write remote binding (writes only under `rebuild-drill/`).

1. **`rebuild` op:** an `IngestAdmin` op (registered with `registerAdminOp('rebuild', …)`; Task 9 left it
   unregistered) that reads `index/{source}/latest` for the requested sources, opens the
   run-scoped index it points to, and `upsertWork`s one item per key with payload `{force: true, sha256 |
   raw_r2_key}`. A fresh database has no `ops.source_files`, so the payload carries what the handler needs. For
   FEC members the op upserts `finance.fec_indiv_members` from the index line (`crc32`, `csize`, `usize`,
   `zip_url`, `zip_last_modified`, `raw_r2_key`) and loads `fec_scope_sets` / `fec_committee_scope` from the
   archived `manifest/fec/{cycle}/scope/{scope_sha}.txt`. The scope is **never recomputed** in a rebuild (a
   recompute could give a different sha, and its manifest write would throw offline); the filter keeps reading
   the scope from the database as in Task 21.
2. **Offline guard:** with `INGEST_OFFLINE=1`, `fetchSource` throws, `RAW.put` and `RAW.delete` throw except under
   `rebuild-drill/` (where stage parts go), and nothing is written under `index/` or `manifest/`. Unit tests (Task
   9) prove each guard. Nothing else makes the remote binding read-only.
3. **The drill:** `npx wrangler dev -c wrangler.rebuild.jsonc`, a copy of `wrangler.jsonc` whose `r2_buckets` entry
   has `"remote": true` (production `dw-raw`, read-write) and whose vars set `INGEST_OFFLINE=1`. Point
   `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_INGEST` at a fresh scratch database on `dw-pg-test`
   (`127.0.0.1:54329`), set up as in Task 3's CI step 1 (create the roles only if missing), migrated to 020,
   seeded, and with the app role applied using the CI password. Crons don't fire in local dev:
   drive the lanes with repeated `curl 'http://localhost:8787/cdn-cgi/local/scheduled?cron=*+*+*+*+*'` (and
   `*/10+*+*+*+*` for the finalizer) until `stats` shows nothing pending. Trigger the admin ops against the
   **local** Worker: `npx wrangler workflows trigger ingest-admin '{"op":"rebuild",…}' --local --port 8787`, and
   `npx wrangler workflows instances describe ingest-admin <id> --local --port 8787 --json`. **Without `--local`
   the command hits the deployed Worker and would enqueue the rebuild into production RDS.** Rebuild in order:
   members; the 118th Congress's Senate votes; for one FEC cycle the small files and leadership-PAC pages, then
   one `by_date` member (its scope loaded from the archive, step 1).
4. Compare the rebuilt counts with production's, read with the deployed Worker's read-only
   `assertions {group}` op (no admin window needed), and the member's rows with its production `kept_lines`. Delete `rebuild-drill/` afterwards. Record timing and the comparison in
   Results. **M2 is complete.**

### Task 26: Runbook, write-up, and retiring the legacy package (~2.5 h)

- `docs/runbooks/ingest.md`: pause and resume (`INGEST_PAUSE`); reading `stats` and `dead`; redrive; reparse
  after a parser fix; adding a `vote-type-map.json` entry; what each assertion failure means and the first
  thing to check; the admin-window procedure for migrations; the drill commands.
- **Delete `packages/ingestion`** (its parsers and mappings now live in `packages/ingest` with tests). Remove
  it from anything that references it; `pnpm install`; CI green.
- Results: totals, the hours actually spent against these estimates, and the follow-ups for M4 (the
  `pg_dump` runner, the `packages/api` and `packages/ai` rewrite, industry classification, metrics).

### Task 27 (optional): Cross-checks and an M4 input (~4 h)

- **Voteview cross-check** (warn-only): `HS{c}_rollcalls.csv` House rolls = Clerk rolls minus quorum calls;
  Senate counts equal, allowing for its ~5-day lag.
- **Spike S5 (M4 input, [Daniel] for the Container):** a `lite` Container reports its egress IP and tries a
  TCP connect to RDS:5432. If the IP falls inside the 15 Cloudflare CIDRs, M4's `pg_dump` runner can be a
  Container; otherwise it is an in-VPC Fargate task.

---

## Estimates and milestones

| Milestone | Tasks | Raw hours | At ×1.7–2.2 |
|---|---|---|---|
| Spikes and approvals | 1, 2, 6, 7, 8 | 8 | 14–18 |
| Foundations | 3, 4, 5, 9, 10 | 29 | 49–64 |
| **M2a: members and votes** | 11–15 | 19 | 32–42 |
| **M2b: bills and the resume drill** | 16, 17 | 11 | 19–24 |
| **FEC** | 18–23 | 33.5 | 57–74 |
| Wrap-up | 24–26 | 8.5 | 14–19 |
| **Total (excluding 27)** | | **≈ 109** | **≈ 185–240 h ≈ 14–18 weeks at 13.5 h/week** |

The gap analysis guessed 40–60 h for M2, against a D1 design with no FEC itemized load. Cut candidates, in
order, if time runs short: Task 27, Task 24 (moves to M4), then the FEC itemized block (Tasks 21–23) as an
"M2.5". Daniel chose to keep FEC in M2 (2026-12-09).

## Monthly cost

| Item | $/month |
|---|---|
| Workers Paid (cron invocations ≈ 48k, well inside the included 10M requests and 30M CPU-ms) | 5.00 |
| R2 `dw-raw`: ~1 GB XML + ~4 GB current FEC members + superseded versions + 30-day stage ≈ 10–14 GB | 0–0.50 |
| RDS storage: ~11–12 GB stays inside the 20 GB volume | 0 |
| T4g CPU surplus during the backfills | one-off, ≤ 5 |
| **Delta** | **≈ 5.00–5.50**, so the stack is ≈ $23–24/month |

## Risks, highest first

| Risk | Retired by | If it bites |
|---|---|---|
| senate.gov or clerk.house.gov blocks Cloudflare egress | Task 1 | GitHub Actions fetcher into R2 for that host; Voteview as the Senate backstop |
| The FEC member filter exceeds the Worker CPU budget | Task 6 | Container fallback that writes the same R2 parts |
| The t4g.micro can't absorb 5k-row upserts | Task 7 | Smaller batches, one heavy lane; slower backfill |
| Weekly FEC versions rewrite most rows | Task 8 | Correct but slower weekly loads |
| A new silent-loss path | Tasks 12–14, 22: key-set and sum assertions, boundary-crossing fixtures, the drill | The run fails loudly; nothing passes "mostly done" |
| Schedule: 12–17 weeks for a solo founder | Shippable increments (M2a, M2b, FEC) | Cut list above |

---

## Results

Record each task here as it completes: date (UTC), commit, what was verified, numbers, deviations.

- **2026-12-09 (19:30–19:57 UTC): Task 1 (Spike S1) done. Every source answers Cloudflare egress, so no host
  needs the GitHub Actions fallback.** The throwaway Worker (`packages/ingest/spikes/egress`, `workers_dev` and
  `preview_urls` false) ran under `npx wrangler dev --remote` on Workers Free, colo PHX, and was deleted
  afterwards, uncommitted. `wrangler deployments list --name dw-spike-egress` answers 10007 "does not exist", so
  nothing was deployed. Commits: 99e6e74 (this entry), 68377f2 (corrections), f4114b1 (pointers from Tasks 9
  and 16 to the findings below), and d23f14f (the review follow-up that names those hashes and the `hr` listing in Task 9).
  UA `democracy-watch-ingest/1.0 (+https://democracy.watch)`;
  requests ran sequentially at the planned bucket rates, reading 120 bytes of each body. The final run used
  `cache: 'no-store'`, so every number below came from the origin:
  - **senate** (1/s, `redirect: 'manual'`): 20/20 HTTP 200 `text/xml`: `vote_menu_119_2.xml` opens
    `<vote_summary><congress>119</congress><session>2</session>`, and votes 00001–00019 each open `<roll_call_vote>`.
    No 403, no 3xx, no challenge, no Set-Cookie (Akamai Bot Manager sets none). 25–221 ms, 20.9 s wall.
  - **house** (2/s, manual): roll001–019 are 19/19 HTTP 200 `application/xml`, each opening `<rollcall-vote><vote-metadata>`, and
    `roll999.xml` (the 20th request) is HTTP 200, `content-length: 65`, `<xml>Error sanitizing file "roll999.xml". Please try again.</xml>`, which matches
    what a residential IP gets. No 403 or challenge from Azure Front Door. 92–358 ms.
  - **govinfo** (4/s): the `json/BILLSTATUS/119/hr` listing is 200 `{"files":[…` (4,008,500 B, 11,236 files),
    plus 19 bill XMLs, all 200 `<billStatus><version>3.0.0</version>`. **Gotcha:** the listing takes **7.6–10.4 s**
    to its first byte uncached (8.1 s from a residential IP as well), so planner fetch timeouts must allow ≥ 30 s.
  - **legis**: `legislators-current.json` 200 `[{"id":{"bioguide":"C000127",…`, weak ETag, `cache-control: max-age=600`.
  - **fec**: `HEAD cn26.zip` 200 after following the 302 to
    `cg-519a459a-….s3-us-gov-west-1.amazonaws.com` (`res.redirected` true), `content-length: 316232`, ETag, Last-Modified
    2026-12-09 06:41:02 GMT. `Range: bytes=0-1023` GET **206** with `content-range: bytes 0-1023/316232`, body `PK\x03\x04…cn.txt`.
    The Range header survives the redirect. **Corrected by Task 6:** only because this range started at 0. www.fec.gov
    is CloudFront serving a cached 302 with a 138-byte body and checks Range against that body (a range starting
    past byte 138 → 416 `bytes */138`), and any If-Match, even the right ETag, → 412 from CloudFront.
  - **apis**: Congress.gov `house-vote/119/2` 200 `{"houseRollCallVotes":[{"congress":119,…` (both runs). It sets a `__cf_bm`
    cookie on Cloudflare egress (both runs), so Cloudflare Bot Management fronts api.congress.gov, yet it answered 200 JSON
    with no cookie sent and no challenge. Task 12's `pagination.count` cross-check (run live in Task 15)
    needs no cookie handling, but should treat a non-JSON body as a challenge, not a count.
    OpenFEC `committees?designation=D` 200 `{"api_version":"1.0","pagination":{"count":949,…` on the first run, then
    **429 `OVER_RATE_LIMIT`** on the no-store rerun (`x-ratelimit-limit: 10`, remaining 0, `retry-after: 14548`,
    about 4 h). The body says "40 calls per hour", which disagrees with the header, so neither figure is a usable
    `DEMO_KEY` budget. That is api.data.gov's
    per-IP `DEMO_KEY` quota on shared Cloudflare egress IPs, not a block. With the real `FEC_API_KEY` the limit
    is per key (1,000/h). Never use `DEMO_KEY` from Workers, even in smoke tests.
  - **Deviations:** (1) govinfo `hr6, 9, 11, 13, 16, 19` are absent from the listing and return an nginx HTML 404
    from both egresses. They were never introduced, which is a spike bug and not a block. The rerun used the first 19
    listed numbers (1–5, 7, 8, 10, 12, 14, 15, 17, 18, 20–25), so bill URLs must always come from the listing.
    (2) The first runs went through Cloudflare's subrequest cache: the govinfo listing took 336 ms on its second
    fetch, and the FEC HEAD and GET shared one `x-amz-request-id`. Hence the `no-store` rerun. Production fetches of
    sources that change need `cache: 'no-store'` too. (3) Every response carries `server: cloudflare`, even senate.gov's, which sends `Server: Apache` to a
    residential IP. So a Worker can't use `Server` to detect the origin CDN.
- **2026-12-09 (20:00–20:15 UTC): Task 3 done; CI passed after the controller's push (below).** Commit ddd596a
  (migrations 015–017 byte-for-byte as the SQL above, the dw_app migration test with its gate, `vitest ^2.1.8` and
  a `test` script in `packages/database`, `ci.yml`, `turbo.json`), plus this entry. Verified on `dw-pg-test`
  (pgvector pg17) in scratch databases set up as CI step 1, dropped afterwards; `democracy_watch` there was not used:
  - **Red first.** Scratch DB migrated through 014 only, seeded, app-role applied: the suite fails
    (`column "fec_ids" of relation "members" does not exist`). After 015–017 apply as `dw_admin`: 8/8 pass.
  - **Each assertion fails against its defect**, then passes once restored: dropping `idx_ingest_runs_one_running`
    fails the mutex test (no 23505); `GRANT CREATE ON SCHEMA ops TO dw_app` fails "cannot CREATE TABLE in ops";
    revoking INSERT on `voting.bill_recorded_votes`, UPDATE on `members.member_terms` or DELETE on
    `ops.raw_objects` fails the CRUD test with `permission denied for table …`; revoking USAGE on
    `ops.fetch_log_id_seq` fails the nextval and CRUD tests; appending a 17th `CREATE TABLE` to 017 fails the
    check that the test covers every table 015–017 create (16).
  - **Turbo strict env.** Before the `turbo.json` change, `CI=1 turbo run test` with the `_INGEST` variable set
    fails at the gate (`… is not set in CI`), because turbo strips it; after it, 8 pass.
  - **The CI sequence, fresh DB** (step 1 SQL extracted from `ci.yml`): first migrate runs 17 files as `dw_admin`,
    the second is 17 skips, seed and app-role succeed. Every relation in `ops`, `members`, `voting` is owned by
    `dw_admin`; 4 `prod` lanes, 12 vote types, 9 buckets (`fec.gov` 5 / 0.25, `senate.gov` 2 / 1.0, five new hosts).
  - **Whole repo** with `CI=true`, superuser `DATABASE_URL` on that DB and the `_INGEST` URL as `dw_app`:
    `pnpm build && pnpm -r exec tsc --noEmit && pnpm test` exits 0, 16/16 turbo tasks: database 8, shared 91
    (the ledger integration tests included), api 33 + 4 todo, ai 24, ingestion 25, infrastructure 18, web 74,
    holding 9, edge-health 13. The suite leaves no rows (it runs in one transaction that it rolls back).
  - **CI.** Run 48395907770 on 5ae7140 passed: the new `dw_admin`, migrate, idempotency, seed and app-role steps
    were all green, and the database package ran `migrations-015-017.integration.test.ts`, 8 tests as `dw_app`.
  - **Deviations:** (1) The gate copy keys on `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_INGEST`, the
    URL this suite connects through, not `DATABASE_URL`. (2) CI step 1 runs `psql` through `docker exec` on the
    service container (`job.services.postgres.id`), so it doesn't depend on the runner image having a client.
    (3) Beyond the listed assertions, the suite checks `current_user = 'dw_app'`, that a finished run and another
    group's running run don't trip the mutex, and the table-coverage check above. (4) `app-role.sql` grants CONNECT
    on `democracy_watch` by name, so the local runs touched that database's ACL; the grant was revoked (the ACL
    is now `{=Tc/dw,dw=CTc/dw}`, the explicit form of the default it had) and the `dw_admin`/`dw_app` roles
    (absent before) dropped at the end. `packages/api` still reads the columns 017 drops,
    as the commit message says.
- **2026-12-09 (20:20–20:40 UTC): Task 4 done locally, not pushed.** Commits 107094c (the move), 1d0c630
  (`upsertWork`), c2ec9cd (`claimKinds`), e17f4a9 (`succeedMany`, #4), a391f66 (`failPermanent`, `defer`), 50972c8
  (lane leases), 16ab1f7 (`takeTokens`), f2bb988 (#15), 09ef216 (review fixes), and this entry. Verified on
  `dw-pg-test` in a scratch database (`dw_t4_ledger`, set up like CI: `dw_admin` owner, migrations 001–017,
  seed, app-role), dropped afterwards; `democracy_watch` there was not used:
  - **The move.** `git mv` keeps the history of the three modules and their tests. No package outside `shared`
    imported them (grep), and nothing imports a deep `@democracy-watch/shared/…` path. Every SQL statement of the
    moved functions is byte-identical to 5ae7140 (checked by script: 13 + 4 statements). `tsc` accepts
    `nodeDb(): Promise<Queryable>` returning the `pg.Pool`, so the Pool satisfies the interface. The boundary test
    scans import, export-from, `import()` and `require()` lines; its own sample proves it rejects `../`, bare
    packages, `fs` and `node:` specifiers. esbuild resolves `@democracy-watch/shared/ledger` through `exports`
    from `packages/database` with `--platform=neutral`: 22.8 KB, 30 exports, no import or `require` left.
  - **Red first, and each test fails against the defect it guards** (a scripted mutation, restored after each
    run): `upsertWork` without the claimed guard, the version guard or the payload COALESCE, with dead rows
    excluded, or with the skipped-claimed query broken; `claimKinds` without `array_position`, the attempts guard
    or the `run_after` guard; `succeedMany` without the `claimed_by` fence (both #4 tests) or the status fence;
    `failPermanent` honouring attempts or unfenced; `defer` never dead-lettering, unfenced, or taking the delay as
    ms; lanes without the lock, without SKIP LOCKED, without `lane <= $3`, the outer `pool` filter or the expiry
    clause, or with release unfenced; `takeTokens` without the capacity guard, with it off by one, or not
    totalling the wait; #15 with the reap reading `clock_timestamp()`; `fetchWithRetry` without the limiter
    guard, `take` or `penalize`, or with `fetch` captured at module load.
  - **Server behaviour checked, not assumed:** `ON CONFLICT DO UPDATE … WHERE` locks a conflicting row even when
    the `WHERE` filters it out (a second session's `UPDATE` of that claimed row hit `lock_timeout` while the
    upsert's transaction was open), so `skippedClaimed`, queried after the upsert in the same transaction, is
    exact. Six concurrent `acquireLane` calls for 3 of 4 lanes got exactly lanes 1–3.
  - **Whole repo** with `CI=true`, superuser `DATABASE_URL` on the scratch DB and the `_INGEST` URL as `dw_app`:
    `pnpm build && pnpm -r exec tsc --noEmit && pnpm test` exits 0 before every commit, 16/16 turbo tasks; shared
    goes from 91 to 138 tests (14 of them real-Postgres: work items 9, lanes 3, buckets 2), database 8, the
    rest unchanged. Offline (no `DATABASE_URL`, no `CI`) shared runs 124 and skips 14, warning per suite.
    After the runs no `it.*` work item, bucket or lane pool remains, and no `prod` lane is held.
  - **Deviations:** (1) Logging goes through an optional trailing `{log}` (default `silentLogger`), with snake_case
    events; the moved code logs an error's class, not its message, per the ground rules (`last_error` still
    stores the message). (2) `fetchWithRetry` throws a `TypeError` when given a `bucketKey` without a `limiter`,
    rather than silently not rate limiting. (3) `consumeToken` is now `takeTokens` without the total; the capacity
    guard is the existing one in the wait estimate, which the first dry `tryConsume` always reaches for such a
    request. (4) `WorkItem` gains `version` and `run_id`. (5) Deliberately failing (mutation) runs exposed that a
    client released mid-transaction can carry `afterAll`'s cleanup into a transaction that is never committed;
    the transaction tests now `ROLLBACK` in `finally` (09ef216). (6) `penalize` still fires on 429 only, as
    before; the architecture's "429 or 503" is left to Task 9's `fetch.ts`. (7) A `claimKinds` batch can span
    kinds when the first kind has fewer eligible rows than `limit`; Task 9's loop must group by kind or claim per
    kind. (8) `app-role.sql` names `democracy_watch` in its CONNECT grant, but ran as `dw_admin`, which doesn't own
    that database locally, so nothing was granted: its ACL was `{=Tc/dw,dw=CTc/dw}` before and after. The REVOKE
    was issued anyway (a no-op), and the `dw_admin`/`dw_app` roles (absent before) were dropped at the end.
  - **Review fix pass** (2026-12-09, 2ba726e, and this note; not pushed). The review approved with minor findings,
    each fixed red first (the new test seen failing, then passing): (1) `takeTokens`, `tryConsume` and
    `consumeToken` throw a `RangeError` for a count that isn't a positive integer, before any query (a negative
    count used to add tokens above capacity); 18 cases. (2) `HttpError.url` now holds the redacted URL, and
    redaction matches `api_key`, `apikey`, `key` and `token` case-insensitively, every occurrence, on the raw
    string, so relative URLs are covered; the log events share it. (3) `errorClass` gives
    `DatabaseError:23505` for a node-postgres error (whose `name` is `'error'`), never the message, tested with
    `pg`'s own `DatabaseError`. (4) The boundary test walks `src/ledger` recursively, skipping `__tests__`, and
    resolves a subfolder's `../` imports against its own folder. A planted `zz-planted/bad.ts` importing `fs`
    and `../../utils/database` passed the old scan and fails the new one. (5) `releaseLane` sets `updated_at`
    (red in the unit test and against real Postgres). (6) The inline option bags are exported interfaces:
    `EnqueueManyItem`, `EnqueueManyOptions`, `UpsertWorkOptions`, `BackoffOptions`, `AcquireLaneOptions`. Whole
    repo on a scratch DB set up like CI: exit 0, 16/16 turbo tasks, shared 167 (offline 153 + 14 skipped),
    database 8, the rest unchanged.
- **2026-12-09 (20:50–21:20 UTC): Task 9 done locally, not pushed.** Commits 5d1a9df (ledger: `reapExpiredLeases`
  takes an optional `kinds` filter, `errorClass` exported), b5cc93e (`packages/ingest`), and this entry. Nothing
  was deployed and no cloud resource was created or changed: the Hyperdrive id in `wrangler.jsonc` is a placeholder
  of 32 zeros marked "replaced in Task 15"; R2 `dw-raw` and the `ingest-admin` Workflow exist only in Miniflare.
  Verified on `dw-pg-test` in a scratch database (`dw_t9_ingest`, set up as CI does: `dw_admin` owner, extensions,
  migrations 001–017, seed, app-role with the CI `dw_app` password), dropped afterwards with the `dw_admin`/`dw_app`
  roles (absent before); `democracy_watch` was not used and its ACL stayed `{=Tc/dw,dw=CTc/dw}`:
  - **Tests:** ingest 50 in workerd (32 offline, 18 against Postgres as `dw_app`): fetch 22, archive 6, lanes 8,
    admin 10, index 4. Offline (no `_INGEST` variable, no `CI`) 32 run and 18 skip with a warning; with `CI=true` and
    the variable unset, vitest refuses to start. turbo.json's test `env` already lists the variable and `CI`, so no
    CI or turbo change was needed: under turbo's strict env all 50 ran. Shared goes from 167 to 169 (offline 154 + 15
    skipped). After the runs no `it.*` item, lane pool, bucket, source file, fetch-log row or run remains,
    `ops.raw_objects` is empty, and no `prod` lane is held.
  - **Each test fails against the defect it guards.** The reap filter's unit and integration tests failed before
    the filter existed. The ingest tests were written alongside the code, so they were proven by mutation instead:
    29 scripted mutations (each restored after its run), each caught by the test named for it: the House check accepting the 65-byte body; no `cache: 'no-store'`; a per-attempt
    timeout under 30 s; no 503 penalty; 304 not handled; Senate 301 not `missing`; no `INGEST_OFFLINE` check; one
    token per call instead of per attempt; `fetch_log` written only for the final attempt; a 404 retried; an R2 put
    despite a head hit; `unchanged` ignoring `parser_version`; the offline R2 guard off; `readArchived` not
    registering `ops.raw_objects`; no fail of unresolved items (3 tests); `lanes` unbounded; the tick ignoring pause;
    a mixed-kind claim; the fault never firing; exclusive not ending the invocation; late starts allowed; the wall
    time ignored; the lane not released; reparse without `force`; analyze without `SET LOCAL statement_timeout`;
    analyze ignoring ANALYZE's warning; `assertions` reading an unfinished run; `stats` listing passed assertions;
    `scheduled()` ignoring pause.
  - **Behaviour checked, not assumed:** six ticks connected first and then run at once against a pool of five
    lanes with `LANES` 4 took exactly lanes 1–4, ran 4 handlers concurrently and drained 41 items (not a multiple of
    the batch of 2); the other two returned after exactly one query. `INGEST_FAULT_AFTER=2` over 5 items in batches
    of 2 left k003–k004 with no parent and no child rows, pending at attempt 1, and logged one
    `ingest_fault_injected` with lane, kind and batch 2. The forced reparse made zero upstream requests and moved
    the row's write time, while the same bytes unforced were skipped (rule 2). As `dw_app`, `ANALYZE ops.work_items`
    only warns `permission denied to analyze "work_items", skipping it`; the op turns that into a failure. A thrown
    `NonRetryableError` outside a step surfaces only as "terminated … NonRetryableError", so an unknown op throws a
    plain error, whose message (naming the known ops) is the instance's error. `wrangler types --strict-vars=false
    --check` is up to date (exporting `IngestAdmin` typed `ADMIN_WF` with its payload; caught before commit).
  - **Fixtures** (captured 2026-12-09 with the project UA): Clerk 2025 `roll010.xml` (94,620 B, CRLF) and
    `roll999.xml` (HTTP 200, `application/xml`, 65 B); Senate 119/2 `vote_119_2_00001.xml` (28,742 B) and
    `vote_119_2_09999.xml` (the 301's 275-byte body; Location `…/legislative/roll-call-vote-not-available.htm`).
  - **Deviations:** (1) `fetchSource(deps, c, req)` and `archiveBytes(deps, c, req)` take the invocation's client
    as a second argument (`Deps` has no database handle). (2) `fetchSource` runs its own retry loop with
    `fetchWithRetry`'s defaults (4 attempts, 500 ms base, 60 s cap, 240 s total) and its exported `backoffMs`,
    `retryAfterMs` and `HttpError`, rather than calling it: per-attempt `fetch_log` rows, content-check retries, the
    304/301 outcomes and the 503 penalty don't fit its ok-or-throw contract. The 30 s per-attempt timeout is a
    floor. (3) `Deps` gains `faultPoint()`, the `INGEST_FAULT_AFTER` hook a handler calls between its parent upserts
    and child writes; the Nth call of an invocation throws. (4) The loop claims one kind at a time in priority order
    (an idle lane costs acquire, reap, one claim per kind, release). (5) After every batch, not only after a throw,
    items the handler left claimed are failed (`UnresolvedItemError`). (6) `reparse` takes `{kind, source}` until
    Task 10's registry can map a kind to its source; it matches `ops.source_files` by natural key (so handlers must
    key source files by the item's natural key), and merges `{force, sha256}` into the payload instead of replacing
    it. (7) `analyze` fails on ANALYZE's warning; its success path needs `MAINTAIN` (Task 18), so a unit test checks
    the statement sequence. (8) The JSON check parses up to 8 MiB and above that checks the outer bracket pair (the
    13.5 MB historical file in a 128 MB isolate); the Senate check also retries a 200 that isn't XML (a challenge
    page). (9) The `types` script is `wrangler types --strict-vars=false`, so vars are `string` and tests can
    override them; CI doesn't run `--check` (as for edge-health). (10) `describeError`'s label is `errorKind`: as
    `kind` it overwrote the work-item kind in lane logs (found by a test). (11) The finalizer and planner crons log
    `ingest_cron_not_implemented` and the lane tick has no handlers until Task 10; `updateSourceFile` and
    `readArchived` were added in `archive.ts` for the data transaction and forced items. (12) Two code commits
    instead of one per test group.
    (13) `IngestAdmin` registers `stats`, `dead`, `redrive`, `reparse`, `analyze` and `assertions` only; `replan`,
    `fec-reload` and `rebuild` are **not registered yet** (they need Task 10's planner, Task 20's scope and Task
    25's index reader). `registerAdminOp` lets those tasks add them, and Tasks 10, 20 and 25 now say so.
  - **Review fix pass** (2026-12-09 21:14–21:25 UTC, commit 113c5c2 and this note; not pushed). Each fix's test was seen failing first
    (10 ingest tests and 1 shared test red, for the reason named), then green:
    (a) **API keys never reach storage.** `redactUrl` is exported from `@democracy-watch/shared/ledger`.
    `fetchSource` writes the redacted URL to `ops.fetch_log.url`, and `ContentCheckError` (`.url` and message) and
    `OfflineError` quote it, so `fail()` can't copy a key into `last_error`; `archiveBytes` stores it in
    `ops.raw_objects.url` and the R2 object's `url` metadata. Tests use `?api_key=SUPERSECRETVALUE`: the request
    still carries it, and no fetch_log param, error, log line or raw-object param does (4 unit, 1 real-Postgres).
    `FetchSourceRequest` gains `headers` (for OpenFEC's `X-Api-Key`, now what Task 20 uses); they never replace
    the User-Agent and are never stored. (b) An `exclusive` handler claims exactly one item whatever its `batch`
    (batch 3 over 3 items: one claimed, two pending). (c) `checks.senate` carries `redirect: 'manual'`, which
    `fetchSource` uses by default and refuses to override with `'follow'` (a `TypeError` before any request or
    query), so a Senate handler that omits the option still sees its 301 as `missing`. (d) Beyond the review:
    with `INGEST_OFFLINE` set, `RAW.delete` outside `rebuild-drill/` throws too (one key or any key of a list), as
    Task 25 step 2 says Task 9 proves. Not changed: the ingest tests written before this pass were proven by
    mutation, not red first (disclosed above). Whole repo with `CI=true` on a scratch DB set up like CI
    (`dw_t9_fix`, dropped afterwards with the `dw_admin`/`dw_app` roles; `democracy_watch`'s ACL stayed
    `{=Tc/dw,dw=CTc/dw}`): exit 0, 17/17 turbo tasks; ingest 59 (offline 39 + 20 skipped), shared 170, the rest
    unchanged; `wrangler types --check` up to date; no `it.*` rows, fetch-log, raw-object, source-file or run rows
    left, no `prod` lane held.
  - **Second fix pass** (2026-12-09, commit 40418ae and this note; not pushed). A second review approved with minor
    findings. Red first: 22 new ingest tests failed for the reason named (missing exports, a 5 s timeout and an
    unused fake sleep for the token wait, a full `deps.env`, no log line, the database reached) and the
    `@ts-expect-error` on `deps.env.RAW` failed `tsc` as unused; then green. (a) `scheduled()` catches
    infrastructure errors (connect, reap/claim timeouts, `failUnresolved`), logs `ingest_cron_failed` with
    `describeError` only (class/SQLSTATE or a fixed label) and rethrows `IngestCronError` with a fixed message, so the
    cron's outcome still shows the failure. (b) The lane tick refuses to run unless `LANES` is an integer 1..16
    (`ingest_bad_lanes`, no database touched). (c) Exhausted network failures throw `FetchNetworkError` (class and
    redacted URL only), so `fail()` never copies a raw message into `last_error`. (d) `fetchSource` takes `maxBytes`
    (default `MAX_BODY_BYTES`, 64 MiB): a larger `Content-Length` is refused before reading and the stream is
    cancelled once over; a 200 to a Range request is refused (`RangeNotHonouredError`); neither is retried, and each
    writes one `fetch_log` row with no byte count. (e) Token waits are bounded by the remaining retry budget (and
    60 s) and use the injected sleep, so `retry.maxTotalMs` is a ceiling; the 503 Postgres test now stubs only the
    backoff sleep and waits out the block for real. (f) `Deps.env` is `Omit<Env, 'RAW'>` and the lane loop removes
    `RAW` at runtime. (g) Small fixes, no red possible: the unknown-op test uses `no-such-op`; the `fec-reload`
    comment says Task 20; `ReapOptions` moved above `reapExpiredLeases`' docblock; `head()` relies on TextDecoder's
    BOM stripping (plus two regression guards, a BOM-prefixed roll and an exactly-`maxBytes` body). Whole repo with
    `CI=true` on a scratch DB set up like CI (`dw_t9_fix2`, dropped afterwards with the `dw_admin`/`dw_app` roles):
    exit 0, 17/17 turbo tasks; ingest 83 (offline 62 + 21 skipped), shared 170, the rest unchanged;
    `wrangler types --check` up to date; no test rows left, no `prod` lane held.
- **2026-12-09 (21:25–21:40 UTC): Task 2 done; Task 5 done.** Daniel upgraded the account to
  Workers Paid (`cf accounts subscriptions get`: "Workers Paid, Paid, 5 USD monthly"). Admin window 1, with
  Daniel's go-ahead:
  - Opened the operator /32 (`cdk diff` showed one "Operator" ingress rule on 5432), then migrated as `dw_admin`
    over verify-full: `Running 015_ops_ingest`, `016_members`, `017_voting`; a second run had 0 "Running" lines.
    Seeded (`industry_taxonomy`, `policy_areas`, `states`): RDS's first seed.
  - As `dw_app` over verify-full, in a transaction rolled back at the end: `current_user` = dw_app; states 56,
    prod lanes 4, vote types 12, buckets 9; 0 tables in ops/members/voting missing SELECT/INSERT/UPDATE/DELETE;
    0 with TRUNCATE; CREATE false on public, ops, members, voting; USAGE on `ops.fetch_log_id_seq`; the
    `idx_ingest_runs_one_running` index present; `CREATE TABLE ops.should_fail` → permission denied for schema ops.
  - Closed the /32 (redeploy without `-c adminCidr`): the security group holds exactly the 15 Cloudflare CIDRs,
    no IPv6, no operator rule.
  - Hyperdrive **`dw-ingest` = `623c916bc05c4f71925e54bfaf665d29`**: dw_app, verify-full with CA
    `dc352f6a-fd34-4147-80fe-b7726d076d3b` (the RSA2048 G1 root from M1), origin connection limit 10, caching
    disabled (checked with `wrangler hyperdrive get`). Origin limits total 30 with `dw-postgres` (20) against
    max_connections 79. `packages/ingest/wrangler.jsonc` keeps its placeholder until Task 15, as planned.
  - R2 was not enabled on the account at first (`wrangler r2 bucket create` → code 10042); Daniel enabled it in
    the dashboard. **`dw-raw`** created 2026-12-09 21:40 UTC (Standard class, location WNAM). Lifecycle: rule
    `expire-stage` (prefix `stage/`, expire after 30 days) plus R2's default 7-day multipart abort. The r2.dev
    URL is disabled and no custom domain is connected.
- **2026-12-09 (21:42–21:57 UTC): Task 10 done locally, not pushed.** Commits fe93004 (calendar, registry, runs,
  planner, finalizer, assert, `replan`, and the finalizer and planner crons wired) and the follow-up with this entry
  (`LANE_KINDS` renamed `laneKinds`). Nothing deployed, no cloud resource touched. Verified on `dw-pg-test` in a
  scratch database (`dw_t10_runs`, set up as CI does: `dw_admin` owner, extensions, migrations 001–017, seed,
  app-role with the CI `dw_app` password), dropped afterwards with the `dw_admin`/`dw_app` roles (absent before);
  `democracy_watch` was not used and its ACL stayed `{=Tc/dw,dw=CTc/dw}`:
  - **Tests:** ingest 113 (was 83): calendar 6, registry 5, runs 12 and assert 6 new, admin +1 (`replan`).
    Offline (no `_INGEST` variable, no `CI`) 75 run and 38 skip. The four new files failed first (missing modules)
    and the admin tests failed on the op list and the unknown-group message; then green.
  - **Each test fails against the defect it guards:** 40 scripted mutations, each restored after its run, all
    caught: the calendar's Jan 3 (`< 3` → `<= 3`), Feb 15 (→ 16, and `<` → `<=`), `sessionsToPlan` (`<=` → `<`),
    `configuredCongresses` off by one and `houseYear`; `startRun` without its conflict clause; the planner enqueuing
    for a running run, validating group names after starting a run, or enqueuing every phase; no
    `enqueued_phase` mark, or the finalizer ignoring it; claimed items not counted as open; dead items ignored; the
    step item not enqueued or the step not run; no conditional GET on the index; manifest keys unsorted or not
    de-duplicated; the rebuild index not written, written while offline, or listing a never-fetched key; abandon at
    6 or 8 days; prune at 29 or 31 days; the chunk reader dropping a split line, the last unterminated key, or the
    cancel; a 5,001-key chunk; missing keys not merged across chunks; a chunk counted twice; an empty manifest
    always or never OK, or judged at "now" instead of the manifest's `created_at`; a manifest without a check
    skipped; failed assertions ignored; lane order; `kindGroup` ignored; `replan` unregistered.
  - **Behaviour checked, not assumed:** the real Senate menu `vote_menu_119_2.xml` (captured 2026-12-09 with the
    project UA: 187,210 B, 299 votes, ETag and Last-Modified) gave a 299-key manifest on the 200 and again on the
    304 (two requests, the second with `If-None-Match`), read back from R2. 12,345 expected keys with 3 missing
    (index 1,234, index 5,000 = the first key of chunk 1, and the last key) ran as 3 chunk items and recorded
    expected 12345, actual 12342 and exactly those 3; re-running chunk 1 by hand changed nothing; the run failed
    with `keys house/901/1: expected 12345, actual 12342`. 5,001 present keys passed in 2 chunks and the run finished.
    An empty `house/120/1` manifest observed 2027-01-10 passed, observed 2027-02-16 failed, and with no
    `emptyIsOk` rule failed. After every run no test row is left (items, runs, manifests, assertions, source files,
    raw objects, fetch log, private lanes) and no `prod` lane is held. Whole repo with `CI=true`: exit 0, 17/17
    turbo tasks; `wrangler types --check` up to date.
  - **Deviations:** (1) `startRun` absorbs the conflict with `ON CONFLICT (source_group) WHERE status = 'running'
    DO NOTHING` and then selects the running run, instead of catching 23505: same result, and it works inside a
    transaction. (2) A run records `config.enqueued_phase` once a phase's enqueue step completes; the finalizer
    re-runs the enqueue of an unmarked phase before judging it, so a planner or finalizer that dies (or an index
    fetch that fails) between starting a phase and arming its items never lets the empty phase pass as "every item
    succeeded". An enqueue step throws `RunFailure` to fail the run; any other error is logged and retried on the
    next finalizer tick (the planner throws `PlannerError` for those groups after planning the rest). (3) A key-set
    assertion row is created with its chunk items (`passed` false) and each chunk folds its result in under
    `FOR UPDATE`, so `ops.count_assertions` keeps one row per (check, scope) as its primary key demands; `detail` is
    `{missing (≤ 50, sorted), missing_count, chunks, total_chunks, empty_ok}`. The row reads `passed` false while
    chunks are outstanding; `stats` lists such rows apart (`assertionsInProgress`), not as failures (review pass). (4) `emptyIsOk` is judged at the manifest's `created_at` (when the source said "zero"),
    through a check's `emptyIsOk(scope, at)`; `sessionScopeEmptyIsOk` applies the calendar to scopes ending
    `/{congress}/{session}`. (5) A manifest whose source has no registered check fails the run at the assert phase.
    (6) `phase.step` and `assert.chunk` are built into every `Registry` (tests name them `it.<uuid>`) with group and
    phase `'*'`; a phase's items are its kinds' items armed by the run plus the `{run_id}/{phase}` step item. The
    lane loop keeps Task 9's `handlersForLane` parameter; production passes `registry.handlersForLane`. (7) The
    production registry defines only `congress` (phases `members → votes → link → assert`, config
    `{congresses}`, no sources yet): Tasks 11–13 add its kinds, enqueue steps, checks and rebuild-index sources;
    Tasks 20 and 24 define the FEC and geo groups. Until then a congress run stores no manifest and so fails at
    its assert phase (review pass; before it, the run would have passed its phases empty). Nothing is deployed
    before Task 15. (8) The rebuild index lists `ops.source_files` rows with a stored body
    (`current_sha256` not null), sorted by natural key. (9) Superseded by the review pass: a new run's first-phase enqueue
    adopts the pending, claimed and dead items of its group's failed and abandoned runs, so it waits on them or
    fails naming the dead ones. (10) `replan`'s happy path isn't run in the tests
    (it would start a real `congress` run in the shared database); the planner it calls is.
  - **Review fix pass (2026-12-09, 22:10–22:15 UTC), commit e4e308b**, on the same kind of scratch database
    (`dw_t10_fix`, set up as CI does, dropped afterwards with the `dw_admin`/`dw_app` roles):
    (a) a run that reaches its assert phase with no manifest now fails with `no manifests recorded for run …;
    nothing to assert`, unless its group sets `noManifests` (no production group does);
    (b) `Registry.validate()` throws for a kind whose `{group, phase}` doesn't resolve: no group runs that group, or
    a group sharing the kindGroup lacks the phase. A test runs it on the production registry;
    (c) `stats` keeps key-set rows still waiting for chunks out of `failedAssertions` (they appear in
    `assertionsInProgress` with `chunks_done`/`total_chunks`), and `assertions` returns `complete`;
    (d) the finalizer doesn't re-run an unrecorded enqueue younger than 15 minutes, the wall limit, measured from
    `started_at` or from `config.phase_started_at`, which `advancePhase` now records. A slow but live planner or
    finalizer enqueue is no longer duplicated upstream; one that died is retried on the first tick after 15 minutes
    (after a retryable planner failure at 08:15, that is 08:40). The advance and its own enqueue in one pass still
    have no grace;
    (e) `fail()` logs `ingest_run_failed` only when `failRun` ended the run, and a run ended elsewhere meanwhile is
    reported as the new outcome `gone`, not `waiting`/`failed`; `finishRun` returning false also reports `gone`;
    (f) adoption, as in deviation 9: only the group's own registered kinds, never `phase.step` or
    `assert.chunk` items, and scoped by the old runs' `source_group`;
    (g) `lanes.test.ts` (Task 9): the fault test's flakiness came from `enqueueMany` giving every row one `NOW()`,
    so the claim's `ORDER BY priority, run_after, created_at` tied and the batch members depended on the plan. It
    didn't reproduce here in 20 runs, nor in 8 with index and bitmap scans off for `dw_app`. Inserting the same 5
    items in reverse key order made it fail deterministically. The test helper now sets distinct `created_at` in
    key order, which passes with both insertion orders. The production claim SQL is unchanged.
    **Tests:** ingest 119 (was 113): runs +3, assert +1, registry +2, and the enqueue-retry, stats and assertions
    tests extended. Offline: 77 run, 42 skip. All 9 new or changed tests failed first against e4e308b's parent.
    17 scripted mutations, each restored after its run, were all caught: grace dropped, applied after an advance,
    13 or 17 minutes; `phase_started_at` not recorded; `fail()` logging for a run already ended; `gone` reported
    as `waiting`; adoption dropped, skipping dead items or abandoned runs, or taking step/assert items; the
    no-manifest failure or its opt-out removed; `validate()` checking only the first kindGroup group, or missing an
    orphan group; in-progress rows listed as failed; completeness always true. Whole repo with `CI=true` (install
    `--frozen-lockfile`, build, `pnpm -r exec tsc --noEmit`, `pnpm test` with the superuser `DATABASE_URL` as CI
    does, `--force`): exit 0, 17/17 tasks, 0 cached; shared 170 tests. `wrangler types --check` reports the types up to date. No test
    rows were left and no `prod` lane was held. Not done: a test for `finishRun` returning false (it needs a
    concurrent finalizer).
  - **Second review pass (2026-12-09, about 22:17–22:27 UTC), commit 1d98d50**, on a scratch database
    (`dw_t10_fix2`, set up as CI does, dropped afterwards with the `dw_admin`/`dw_app` roles, absent before):
    (a) when `advancePhase` loses, the finalizer re-reads the run: still running (another finalizer advanced it) →
    `waiting`, reported in its current phase; failed or abandoned meanwhile → `gone`;
    (b) `index/{source}/latest` is written only after `finishRun` returns true (`pointLatest`); the per-run file is
    still written before. A run abandoned between the two reports `gone` and `latest` keeps naming the previous
    succeeded run. This closes the first pass's "not done": the test injects the change through an `R2Bucket`
    proxy (and the advance test through a `Client` proxy), so no concurrency is needed;
    (c) `ASSERTION_COMPLETE_SQL` is NULL-safe (`COALESCE(jsonb_array_length(…), 0)`): a row with `total_chunks`
    but no `chunks` array is in progress (`chunks_done` 0) and `complete` false, not missing from both lists;
    (d) `validate()` requires every group's last phase to be `assert`, `noManifests` groups included (the plan
    gives every group an assert phase; `noManifests` only means it has nothing to check). No opt-out was added:
    only the production registry and `registry.test.ts`'s own registries are validated;
    (e) enqueue steps get `EnqueueContext.upsertWork` (the ledger's, bound to the run); claimed rows it couldn't
    re-arm are logged once per enqueue, even if the step then throws, as `ingest_enqueue_skipped_claimed`
    (warn: `runId`, `group`, `phase`, `count`, `kinds`). `PhaseDef.enqueue` documents that they finish on their
    old version and the next planner run re-arms them. Task 11's carried note: use `ctx.upsertWork`.
    **Tests:** ingest 123 (was 119): runs +3, registry +1, and the stats and assertions tests extended. Offline:
    78 run, 45 skip. All 6 new or changed tests failed first against e4e308b's code (the claimed-items test with
    `PlannerError`, since `ctx.upsertWork` didn't exist yet). 11 scripted mutations, each restored after its run,
    were all caught: the `gone` branch dropped; `waiting` reporting the stale phase; `latest` written before
    `finishRun`, or never; the `COALESCE` removed; the assert-last check removed, exempting `noManifests`, or
    accepting `assert` anywhere; the skipped-claimed log dropped, miscounted, or skipped when the step throws.
    Whole repo with `CI=true` (install `--frozen-lockfile`, build, `pnpm -r exec tsc --noEmit`, `pnpm test`
    `--force` with the superuser `DATABASE_URL`): exit 0, 17/17 tasks, 0 cached; shared 170 tests.
    `wrangler types --check` up to date. No test rows were left and no `prod` lane was held.
- **2026-12-09 (21:45–22:40 UTC): Task 6 (Spike S2) passed, with Daniel's go-ahead.** Throwaway Worker
  `dw-spike-fec-filter` (`workers_dev`/`preview_urls` false, no routes, `cpu_ms` 300000, cron `* * * * *` with an R2
  state lock; files in the session scratch dir, not `packages/ingest/spikes/`, so a concurrent task's commits couldn't
  pick them up). From `wrangler tail`, every outcome ok:
  - indiv26 largest (`itcont_2026_20260917_20261010.txt`, csize 69.5 MB, usize 379.6 MB): archive 4 ms CPU / 8.0 s wall;
    filter **1.34 s CPU** / 5.8 s; inflated bytes and CRC32 `a30e3bc4` match the central directory; 1,982,816 lines,
    526,422 kept against 6,900 real CMTE_IDs from cm26.
  - indiv24 largest uncompressed (`itcont_2024_20000101_20230330.txt`, 386.1 MB): filter 1.24 s CPU, CRC/bytes match.
  - indiv24 largest compressed (`itcont_2024_20230710_20230811.txt`, 78.8 MB → 382.9 MB): filter **3.08 s CPU**
    (the worst, 29x under the 90 s bar), CRC/bytes match. No exceededMemory; DecompressionStream emits 4,096-byte chunks.
  - `node:zlib` `crc32` works under `nodejs_compat`. Local extra length 28 vs 24 in the central directory on every
    member (the plan's warning holds). Both zips are ZIP64 at the EOCD.
  - **Finding:** Range/If-Match only work sent directly to the S3 Location (direct: correct If-Match → 206, wrong →
    412 with no data). Through www.fec.gov (CloudFront): ranges past byte 138 → 416, any If-Match → 412. Task 21 and
    the ground-truth table are corrected; the Task 1 entry carries a correction.
  - First cron fired ~7 min after the first deploy (Task 7 saw ~10 min); expect that at Task 15.
  - Cleanup: the Worker deleted (`deployments list` → 10007), 5 objects under `spike/s2/` deleted (220.8 MB written),
    each confirmed absent with `r2 object get --remote`. An independent verifier recomputed every number from the
    raw tail log and confirmed the cleanup. Not measured: memory directly (inferred from no exceededMemory), parsing and
    stage-part writes (production CPU will be higher, with ~30x headroom).
- **2026-12-09 (21:45–22:35 UTC): Task 7 (Spike S3) passed, with Daniel's go-ahead.** Throwaway Worker
  `dw-spike-upsert` through `dw-ingest`; one `INSERT … SELECT FROM UNNEST` (8 typed arrays) per batch into
  `ops.fetch_log`, rows tagged `spike.a3dc2b07-…`, 20 batches per size, every rowCount right, every outcome ok:
  - 1k rows: p50 201 ms, p95 216 ms, max 407. 2k: p50 237, p95 258, max 638. **5k: p50 616, p95 653, max 1,375 ms**
    (bar: 5 s). The first statement of each invocation is ~2x (fresh client). ~8,100 rows/s at 5k.
  - Worker CPU per invocation ≤ 495 ms (20 x 5k, 13.4 s wall).
  - RDS (t4g.micro): CPU peak 7.64% (baseline 3.4–4.9%); CPUCreditBalance never dropped (154.78 → 158.69); ~0.33
    credits above baseline in total; connections peaked at 3.
  - Caveats for Task 22: plain inserts on an empty table with 3 indexes, no ON CONFLICT (fetch_log has no natural
    unique key); real upserts will be slower, but the margin is ~7x.
  - Cleanup: 160,000 rows deleted, COUNT 0 logged twice (the sequence advanced by 160,000; autovacuum takes the
    dead tuples); the Worker deleted (10007). An independent verifier recomputed the percentiles from the raw log.
- **2026-12-09 (22:34–23:10 UTC): Task 11 done locally, not pushed.** Commit 2ed6349 (`sources/legislators.ts`,
  `parse/json-array-stream.ts`, the BILLSTATUS empty-OK rule, the production registry's members phase) and this
  entry. Nothing deployed, no cloud resource touched. Verified on `dw-pg-test` in a scratch database
  (`dw_t11_legis`, set up as CI does: `dw_admin` owner, extensions, migrations 001–017, seed, app-role with the CI
  `dw_app` password), dropped afterwards with the `dw_admin`/`dw_app` roles (absent before); `democracy_watch` was
  not used and its ACL stayed `{=Tc/dw,dw=CTc/dw}`:
  - **Design.** The four files are their own index, so the members phase's enqueue fetches each with a
    conditional GET (`If-None-Match` = the ETag its item was last armed with), archives the body, and arms one
    `legis.file` item per file (version = ETag, `max_attempts` 20, payload `{sha256}`, the membership file also
    `{congress}` = the newest of the run's pinned congresses) through `ctx.upsertWork`. It then reads back what each
    item is armed with and records four manifests from those bodies (a 304 reads the armed body from R2):
    `legis.members/kept` (bioguides of everyone kept), `legis.committees/current`, `legis.subcommittees/current`
    (`{parent}/{code}`, so the check proves the parent link) and `legis.assignments/current`
    (`{congress}/{code}/{bioguide}`), each with a key-set check (members must also have terms). Items never fetch:
    they read their pinned body from R2 (`readArchived`), apply skip rule 2 unless forced (so `reparse`/rebuild
    work unchanged), and write in one transaction per file with `faultPoint`, `updateSourceFile` and a fenced
    `succeedMany`. A batch (4) is processed with the membership file last. The congress group indexes source
    `legis`.
  - **Tests:** ingest 144 (was 123): `json-array-stream` 5, `legislators` 14 (9 offline mapping, 5 real-Postgres
    runs), `assert` +1 (BILLSTATUS), `registry` +1 (the production members phase). Offline (no `_INGEST`, no `CI`)
    94 run, 50 skip. Fixtures under `test/fixtures/unitedstates.github.io/congress-legislators/`: the four files
    captured 2026-12-09 with the project UA (ETags `"6b107052-…"`, Last-Modified 2026-12-02), trimmed by a script
    that re-serialises exactly as upstream does (`json.dumps(indent=2, ensure_ascii=True)` reproduces each real file
    byte for byte): 20 current members (C000127 House→Senate with two FEC ids; G000608 appointed mid-term, no FEC
    id; H001104 appointed; R000618 special election), 10 historical (3 kept: S000320 ending exactly 2023-01-03 with
    a party switch, G000551, M001190; D000482 ending 2022-12-31 is dropped; C001082 with escaped quotes), 3
    committees with 6 subcommittees (house, senate, joint) and their 51 assignments for those members. The DB tests
    rewrite bioguides to `Z9nnnnn`, committee codes to `Z9…` and use congress 901.
  - **Red first:** the BILLSTATUS test failed (`expected false to be true`) before `sessionScopeEmptyIsOk` learned
    `{congress}/{type}`; the splitter tests failed on the missing module. The legislators and registry tests were
    written alongside the code, so they were proven by mutation instead: scripted mutations, each restored after
    its run, all caught by the test named for it: 29 (6 on the splitter: escapes, strings in containers, the partial
    element across chunks, non-streaming decode, a swallowed scalar delimiter, a trailing comma; 22 on the source:
    chamber map, earliest term, `['']` for no FEC id, the 2023-01-03 boundary exclusive, historical active,
    subcommittee code without parent, side swapped, `website_url` not compared, no IS DISTINCT FROM, terms not
    deleted first, no dependency wait, 6 h dependency wait, no unknown-reference pre-check, no assignment prune,
    skip rule off, no conditional GET, 5 attempts, version not the ETag, manifest of the wrong congress, the
    assignment check ignoring congress, the subcommittee check ignoring the parent, the member check ignoring
    terms (survived at first; a test row without terms now catches it); 1 on the registry).
  - **Behaviour checked, not assumed:** a run fetches each file exactly once and the items none (the tick's fetch
    rejects); with only the membership file eligible it defers 60 s (`attempts` 1, `waiting for
    committees-current.json, legislators-current.json to succeed`) and writes nothing, then succeeds at attempt 2;
    an unknown bioguide and an unknown committee code defer it 6 h naming both, with 0 assignments written; v2 of
    the current file without one member leaves her row byte-identical (never deleted); a new ETag on the same
    committees bytes re-arms the item, which skips (`{skipped: 'unchanged'}`) with every committee's `xmin`
    unchanged; the 304'd files still give the second run its manifests; a changed website rewrites exactly one
    member row (`xmin`), and a dropped assignment is deleted while a rank change is updated.
    **The full real files**, end to end through planner, lane and finalizer in the scratch DB (a temporary,
    uncommitted test; its rows deleted): run succeeded, 4 requests; 714 members kept (539 current, 175 historical),
    3,790 terms, 49 committees + 181 subcommittees, 3,915 assignments for the 119th, 0 unknown references; all four
    assertions passed (714, 49, 181, 3,915); 4 members have `fec_ids = '{}'` (G000608 and 3 historical). The
    historical file splits in about 125 ms in Node with about 1 MB of heap kept.
  - **Whole repo** with `CI=true` (install `--frozen-lockfile`, build, `pnpm -r exec tsc --noEmit`, `pnpm test
    --force` with the superuser `DATABASE_URL`): exit 0, 17/17 tasks, 0 cached; shared 170. `wrangler types
    --strict-vars=false --check` up to date. No test rows left (members, committees, items, runs, source files, raw
    objects, fetch log, private lanes); no `prod` lane held.
  - **Deviations and interpretations:** (1) The enqueue fetches the bodies (they are the index, and the manifest
    needs them); items read them from R2, so the kind's bucket is spent by the enqueue. (2) "556 for the 119th"
    is not the kept count: keeping every term ending on or after 2023-01-03 keeps 714 people today, because
    117th-Congress terms end on 2023-01-03 itself. Implemented as written (`>=`). No operator on 2023-01-03 gives
    556: counted on the real files of 2026-12-09 (539 current), `>=` 2023-01-03 keeps 714 (175 historical),
    `>` 2023-01-03 keeps 640 (101; everyone who served in the 118th), and only "a term ending after 2025-01-03"
    (119th service) keeps 556 (17), the plan's figure. The rule and the number disagree; Daniel chooses among the
    three (corrected in the review fix pass below; an earlier version of this entry offered `>` as the fix).
    **Decided by Daniel on 2026-12-09: `>`**, everyone who served in the 118th Congress or later, 640 people on the
    2026-12-09 files (539 current + 101 historical), with the cutoff taken from the earliest configured congress;
    implemented in the third fix pass below. (3) An unknown bioguide or code
    defers 6 h (Architecture's default), not 60 s: the dependencies have succeeded by then, so only a later
    `legislators-current.json` can fix it. (4) Committees are upserted and never deleted (a delete would cascade
    the history of earlier congresses' assignments); assignments are replaced per congress by upsert plus prune
    rather than DELETE then INSERT (same result, unchanged rows untouched). (5) `src_sha256` on `members.members`
    is set when a row's data changes but isn't compared, so an unchanged member keeps the older file it was last
    written from; terms always carry the newest file's sha256. (6) A body the enqueue can't parse fails the run
    (`RunFailure`); the same body in an item dead-letters it (`failPermanent`). (7) Bio fields (birthday, gender)
    and `committee_type` are not written: the task doesn't list them. (8) Not tested here: that the handler calls
    `faultPoint` (Task 14's resume tests), and a forced `reparse` of `legis.file` (the generic path is Task 9's).
  - **Review fix pass (2026-12-09, about 22:52–22:59 UTC; commit 50654c6)**, on a scratch database
    (`dw_t11_fix`, set up as CI does, dropped afterwards with the `dw_admin`/`dw_app` roles, absent before;
    `democracy_watch` not used):
    - **Fixed (important): skip rule 2 ignored the membership file's congress.** On or after 2027-01-03 a Pages
      rebuild gives identical bytes a new ETag; the enqueue re-arms the item with `congress` 120 and builds a
      `120/…` manifest, but the item skipped as `unchanged` and wrote nothing, so every congress run would fail its
      assignments assertion until the bytes changed. Now the membership file skips only when its bytes are
      unchanged **and** the armed congress already holds assignments (`congressWritten`); runs only move to newer
      congresses, so those rows came from these bytes. A file listing no assignments is never skipped (rewriting
      it changes nothing). New real-Postgres test: run 1 on congresses [900, 901], then [901, 902] with the same
      membership bytes under a new ETag. Red before the fix (run 2 `failed` in phase `assert`, the item
      `{skipped: 'unchanged'}`); green after (run 2 succeeded, 51 assignments for 902, 901 keeps its 51), and a third
      run on 902 under yet another ETag skips again. Mutation "never skip the membership file" is caught by that
      third run. `legislators` 15 tests (was 14), all passing against the scratch DB.
    - **Whole repo** with `CI=true` (install `--frozen-lockfile`, build, `pnpm -r exec tsc --noEmit`,
      `turbo run test --force`): exit 0, 17/17 tasks, 0 cached; ingest 145 (was 144), shared 170. `wrangler types
      --strict-vars=false --check` up to date. No test rows left (Z9 members, Z9 committees, congress 900+
      assignments, `it.%` items, runs, source files, lanes: all 0) before the scratch DB was dropped.
    - **Corrected (minor):** deviation (2) above now gives the three rules with their counts.
    - **Noted (minor), no change:** the historical fixture keeps 3 people but only 2 end strictly after
      2023-01-03 (S000320 ends on it), deliberately, to test the inclusive boundary with D000482 (2022-12-31) as
      the dropped case. If Daniel picks another keep rule, the fixture must again cross the new boundary on both
      sides (for "after 2025-01-03", G000551 ending 2025-03-13 and M001190 ending 2026-03-23 are kept, but no
      fixture person ends on or just before 2025-01-03, so one would have to be added).
    - **Open for Daniel (not changed):** on 2027-01-03 `committee-membership-current.json` still lists the 119th's
      rosters until upstream republishes them, and any new body re-armed then is written as the 120th (the payload
      congress is the newest pinned one, as before this fix). This fix makes that write happen on an ETag-only
      change too, so the 120th can briefly hold 119th rosters. Upstream's file carries no congress; holding
      assignments back until a date, or labelling by term dates, would be a design change.
      (Narrowed by the second pass below.)
  - **Second review fix pass (2026-12-09, about 23:05–23:30 UTC), commit in the log after 50654c6**, on a scratch
    database (`dw_t11_fix2`, set up as CI does, dropped afterwards with the `dw_admin`/`dw_app` roles, absent before;
    `democracy_watch` not used, its ACL still `{=Tc/dw,dw=CTc/dw}`). Each new test was red before its fix:
    - **Fixed (important): a `PARSER_VERSION` bump re-armed nothing.** The version was the bare ETag, so after a bump
      the conditional GET answered 304, `upsertWork` saw the same version, and the items stayed `succeeded` with the
      old parser's rows until the next Pages rebuild. The version is now `p{PARSER_VERSION}:{ETag}` (or
      `p{N}:sha256:{sha}` when the host sends no ETag). The enqueue still sends `If-None-Match` with the stored ETag
      (prefix stripped): a 304 means the archived body is current, and the items read R2 anyway, so a bump costs no
      download. The new version re-arms all four items, and skip rule 2 lets them through because
      `ops.source_files.parser_version` differs. `ops.source_files.upstream_version` keeps the bare ETag.
      Interpretation of skip rule 3: this kind is re-armed by version rather than `{force: true}`; the
      `parser_version` comparison has the same effect. Test: run 1, then the same bodies and ETags with the config's
      parser version + 1: four conditional GETs, all 304; all four items re-armed on run 2 as `p2:…`, none skipped;
      no member-term `xmin` survives; `source_files` at parser 2; run 3 re-arms nothing. Red before: all four stayed
      on run 1 with bare ETags.
    - **Fixed (minor, the reviewer's smaller design): a membership body keeps the congress it was first armed for**
      while the same sha256 stays armed. So identical bytes re-armed on or after January 3 (new ETag, parser bump)
      stay labelled 119 and skip; only changed bytes are labelled 120. The rollover test is rewritten: congresses
      [900, 901], then [901, 902] with the same bytes under a new ETag (item re-armed on 901 and skipped, 0 rows for
      902, run succeeded), then changed bytes, one assignment fewer (902 gets 50, 901 keeps 51). Red before: 51 rows
      were written to 902. `congressWritten` stays as a guard for the one case pinning doesn't cover. Bytes B are
      armed for 902 and die (here: an unknown bioguide), then bytes A come back. A is armed for 902, while
      `source_files` still has A from 901. New test: 51 rows written to 902, run succeeded. This test also passed
      before, because it guards existing behaviour; the mutation "no `congressWritten`" fails it at `assert`.
    - **Fixed (minor): the membership file also waits for `legislators-historical.json`.** At the rollover, members
      who just left move there while the membership file still lists them. Test: one assignment rewritten to a
      historical-only member (G000551), the historical item held back. The membership file defers 60 s (`waiting for
      legislators-historical.json to succeed`, 0 assignments), then succeeds at attempt 2 with 51. Red before: a
      6 h defer, `unknown bioguides Z900010`. The first defer test's message now lists all three files.
    - **Fixed (minor): a bioguide in both legislators files fails the run before any item is armed** (`RunFailure`
      `legislators manifest: … is in both legislators-current.json and legislators-historical.json`). Before, the
      historical write would have marked a sitting member inactive. The enqueue now parses the fetched bodies once
      before arming, memoised by sha256, and the manifests reuse that parse. Test: the historical file with one
      sitting member appended. The run failed with that message, 0 items, 0 members. Red before: the run was not
      failed. On the real files of 2026-12-09 (539 current, 12,232 historical), 0 bioguides are in both, and 0 of
      3,915 assignments name a historical-only member.
    - **Behaviour change (deviation 6):** a body the enqueue can't map now fails the run before anything is armed.
      Before, it was armed, and the item dead-lettered.
    - **Mutations** (7, each restored after its run), each caught by the test named for it:
      - version without the parser prefix;
      - congress never kept;
      - no historical dependency;
      - no cross-file check;
      - no `congressWritten`;
      - skip rule 2 comparing the constant instead of the configured version;
      - `upstream_version` keeping the prefix.
    - **Tests:** `legislators` 19 (was 15).
      - **Whole repo** with `CI=true` (install `--frozen-lockfile`, build, `pnpm -r exec tsc --noEmit`,
        `pnpm exec turbo run test --force`): exit 0, 17/17 tasks, 0 cached. Ingest 149 (was 145), shared 170.
      - `wrangler types --strict-vars=false --check`: up to date.
      - No test rows left before the drop (Z9 members, Z9 committees, congress 900+ assignments, `it.%` items,
        runs, source files, lanes, fetch log, raw objects: all 0).
    - **Corrected:** the first review fix pass's time (commit 50654c6 is 22:59 UTC, not "23:50–00:10").
    - **Open for Daniel (narrowed):** only membership bytes that *change* on or after 2027-01-03 are labelled the
      120th. If upstream edits the 119th's rosters after January 3 and before it publishes the 120th's, those
      edits land in 120, departed members included (their rows still exist). The options are:
      - accept the brief overlap;
      - hold new-congress assignments back until a date (for example the 2027-02-15 grace);
      - hold them back until `legislators-current.json` shows 120th-Congress terms.

      The keep-rule question (714 / 640 / 556) is still open.

      (Both decided on 2026-12-09: see Daniel's decisions and the third fix pass below.)
  - **Daniel's decisions and third fix pass (2026-12-10, about 03:40–04:06 UTC; 2026-12-09 evening local).**
    Commits bfd3efa (03:47:58 UTC, the parse split), ecc977a (03:48:51, the ledger), e665e4f (04:01:21, the rules,
    waits and refusals), a587b99 (04:02:53, the count-mismatch test) and this entry. Nothing pushed or deployed, no
    cloud resource touched. Verified on a scratch database (`dw_t11_fix3`, set up as CI does: `dw_admin` owner with
    CREATEROLE CREATEDB, extensions, migrations as `dw_admin`, seed, app-role with the CI `dw_app` password), dropped
    afterwards with the `dw_admin`/`dw_app` roles (absent before); `democracy_watch` not used.
    - **Decided by Daniel on 2026-12-09:**
      - **A. Members kept:** a historical member is kept iff a term of theirs ends strictly **after** the start of
        the earliest configured congress: 2023-01-03 for the 118th, so everyone who served in the 118th or later.
        640 people on the 2026-12-09 files (539 current + 101 historical).
      - **B. Committee-membership rollover:** the membership bytes are filed under the congress
        `legislators-current.json` reflects: the newest configured congress in which some current term has started.
    - **A, as built.** `historicalCutoff(congresses)` = `congressStart(min)` (new in `calendar.ts`:
      `{houseYear(c, 1)}-01-03`), taken from the run's pinned congresses, so it follows the configured range. The
      `KEEP_TERMS_ENDING_FROM` literal is gone. The historical item carries the cutoff in its payload
      (`keepTermsEndingAfter`) and its version (`p1/kept-after-2023-01-03:{ETag}`).
      - When the cutoff changes, the item is re-armed **forced**: the same bytes then keep different people, and
        skip rule 2 can't see that.
      - A force that hasn't run yet is carried into the next re-arm. Without that, a forced item re-armed again
        by a new ETag on the same bytes would skip. This also closes the same gap for an `IngestAdmin reparse`
        overtaken by a new version.
    - **B, as built.** `rosterCongress(current rows, congresses)` runs on the current body the run fetched. The
      membership item's version names its congress (`p1/congress-119:{ETag}`), so identical bytes are filed again
      when the current file moves to the next congress.
      - This replaces both the newest-pinned-congress choice and the second pass's per-body pinning; the pinning
        conflicted with B.
      - `congressWritten` is **kept**, because it still serves a purpose. `ops.source_files` records the bytes last
        applied, not their congress. Unchanged bytes are armed for a new congress in two cases: the current file
        moves on, or a body comes back after a newer one died. In both the bytes look unchanged but the armed
        congress has no rows yet, so skipping would leave the manifest unmet. The mutation "no `congressWritten`"
        fails the rollover test and the died-then-back test.
      - `ops.source_files.upstream_version` is still the bare ETag.
      - **Residual cases (upstream updates both files together in practice):**
        - Early roster. A 120th roster published while the current file still shows only 119th terms is filed
          under the 119th, and replaces the 119th's assignments (they are pruned per congress). When the current
          file then shows 120th terms, the same bytes are filed under the 120th as well, but the 119th keeps that
          roster: nothing rewrites an earlier congress from a later file.
        - Early terms. If the current file shows 120th terms before the membership file changes, the 119th
          rosters are filed under the 120th until it does.
    - **Minor 1, waits.** The ledger's `defer` takes `{ refundAttempt: true }`, which sets attempts back to their
      pre-claim value and never dead-letters; the default is unchanged (shared tests +2).
      - The membership file refunds its dependency waits while its arming run (`item.run_id`) started less than
        `DEPENDENCY_WAIT_BUDGET_SECONDS` (6 h) ago.
      - After that, waits count again, with `(the 6 h wait budget is spent: waits now count)` appended to the
        reason. `LEGIS_MAX_ATTEMPTS` stays 20, so an outage longer than about 6 h 20 min still dead-letters the
        file and fails the run.
      - An item with no run row counts at once. An admin reparse re-arms items long after their run started, so
        its waits count from the start (about 20 minutes); it re-arms all four files together, so that is enough.
    - **Minor 2, refusals.** SQLSTATE classes 22 and 23 from the write transaction, and post-write count mismatches,
      now dead-letter the item on attempt 1 as `LegisDataError`. Before, they were retried.
      - The message names the table being written, the SQLSTATE, the constraint, the server's message and detail,
        and the bioguide where it can be traced. A bioguide is traced when it appears in the failing row, when the
        row's member id appears (ids are read inside the transaction before the terms insert), or when a missing
        `state_code` key is given.
      - Examples from the tests (bioguides synthetic):
        - `LegisDataError: legislators-current.json: writing members.members: SQLSTATE 23503, constraint
          members_state_code_fkey: … (Key (state_code)=(ZZ) is not present in table "states".); bioguide Z900011`;
        - `… writing members.member_terms: SQLSTATE 23514, constraint member_terms_district_check: …; bioguide …`;
        - `… SQLSTATE 23505, constraint member_terms_member_id_chamber_start_date_key: …; bioguide …`;
        - `… writing members.members: SQLSTATE 22001: value too long for type character varying(50)`;
        - `… committee-membership-current.json: congress 901 has 50 assignments, the file 51`.
      - The committee and assignment writes are wrapped the same way but name no bioguide.
      - The message goes to `last_error` only; logs carry the class.
    - **Minor 3, the split.** `mapPerson`, `parseLegislators`, `parseCommittees`, `parseMemberships` and their types
      moved to `src/sources/legislators-parse.ts`, which now also holds `historicalCutoff` and `rosterCongress`. A
      script checked that every line removed from `legislators.ts` appears verbatim in the new file; only `listed`
      gained `export`. The tests passed unchanged apart from their imports.
    - **Fixtures.** The historical fixture gains Ben Sasse (S001197, left 2023-01-08) and Kyrsten Sinema (S001191,
      left 2025-01-03, with `party_affiliations`). Both are taken from the real file of 2026-12-09 and re-serialised
      as upstream does (`json.dumps(indent=2, ensure_ascii=True)`, which reproduces the real file byte for byte).
      - That makes 12 people, 4 of them kept. Shelby (2023-01-03 exactly) and D000482 are the dropped boundary
        cases.
      - The fixture crosses both boundaries. Sasse is kept under the 118th cutoff and dropped under a 119th one;
        Sinema is dropped under the 119th cutoff because her term ends exactly on it.
      - The DB `party_affiliations` check moved from Shelby to Sinema.
      - The DB tests shift every date in the two legislators files by 1,564 years (2 per congress). That mechanical
        rewrite lets the synthetic congresses 900–902 stand for the 118th–120th.
    - **Red first.**
      - Calendar and parse: `congressStart is not a function`, `historicalCutoff is not a function`.
      - Ledger: the unit SQL tests and the real-Postgres refund test (`expected 2 to be 1`).
      - Then the enqueue was built with the old rules switched in, and the new DB tests failed for their own
        reasons. Rollover step (2): changed 119th bytes went to 902 (`congress: 902`, `p1/congress-902:…`). Cutoff
        extension: run `failed` in `assert`.
      - With force on but carry-forward off, the interrupted-force run still failed in `assert`.
      - The three wait tests: `attempts` 1, not 0.
      - The four refusal tests: `status` `pending`, not `dead`.
      - The count-mismatch test, run against a mutation that threw a plain `Error`: `pending`,
        `Error: congress 901 has 50 …`.
    - **Mutations** (scripted, each restored after its run). Ten were caught:
      - keeping with `>=`;
      - the cutoff from the newest congress;
      - roster by any congress;
      - waits never refunded;
      - waits always refunded;
      - refusals not classified;
      - no culprits;
      - no `congressWritten`;
      - membership or historical version without its qualifier (two mutations).

      "Count mismatch thrown as a plain `Error`" survived, so the `Client`-proxy test (a587b99) was added; it fails
      against that mutation. A mismatch in the terms count is not separately tested; it takes the same path.
    - **Real files, end to end.** The real files of 2026-12-09 (fetched once with the project UA; ETags
      `"6b107050-…"`) went through planner, lane and finalizer in the scratch DB, with congresses [118, 119]. This
      used a temporary, uncommitted test; its rows were deleted.
      - The run succeeded.
      - **640 members kept (539 active, 101 historical)**, 3,329 terms, 49 committees, 181 subcommittees.
      - 3,915 assignments filed under the 119th; payload `congress: 119`; historical `kept-after-2023-01-03`.
      - All four assertions passed (640, 49, 181, 3,915). 4 members have `fec_ids = '{}'`.
      - A second run with [118, 119, 120] (as on 2027-01-03, with no 120th terms published) also succeeded. All
        four conditional GETs got 304. Nothing was re-armed and the roster stayed on the 119th.
    - **Tests:** `legislators` 27 (was 19), `calendar` +1; ingest 158 (was 149), offline 96 run and 62 skipped;
      shared 172 (was 170).
      - **Whole repo** with `CI=true` (install `--frozen-lockfile`, build, `pnpm -r exec tsc --noEmit`,
        `pnpm exec turbo run test --force`, superuser `DATABASE_URL`, `dw_app` Hyperdrive string): exit 0, 17/17
        tasks, 0 cached.
      - `wrangler types --check` and `--strict-vars=false --check`: up to date.
      - No test rows were left before the drop (members, committees, assignments, work items, runs, source files,
        fetch log, raw objects, `it.%` lanes: all 0).
    - **Not changed:** Ground truth's "119th members 556 (539 current + 17 departed)" is a count of the 119th, not
      the kept set, so it stays.
- **2026-12-10 (to 04:34 UTC): Task 12 done locally, not pushed.** Commit 145f553 (`parse/house-clerk.ts`,
  `sources/house.ts`, `vote-types.ts`, `vote-type-map.json`, the `houseProbe` content check, `GroupDef.prepare`,
  the production wiring).
  - **What runs.** The congress group's votes phase enqueues `vote.house`:
    - per pinned congress and planned session it probes the last roll with 256-byte Range GETs (from the highest
      roll already loaded, the end confirmed by N+1 twice and N+2 once, at most 64 requests);
    - it cross-checks Congress.gov's `house-vote/{c}/{s}` `pagination.count`, before anything of the session is armed;
    - it arms rolls 1..N (`p1`, max attempts 10) and records the manifest `house/{c}/{s}`.
    - Items (batch 10, lease 720 s) write roll_calls, votes and party totals set-based in one transaction with
      `succeedMany`. The link phase sets `vote_type_code`. The assert phase checks two key sets on the manifest:
      `house.clerk.rolls` and `house.clerk.unmapped_vote_types`.
  - **Vote-type map.** A one-off seed script (not committed) read every House roll of 2023–2026 and every Senate vote
    menu of the 118th and 119th:
    - House: 724, 517, 362 and 346 rolls (the 2023 and 2024 counts were compared with Congress.gov and agree);
    - Senate: 352, 339, 659 and 300 votes;
    - 40 distinct House questions and 33 Senate menu questions (normalized; `<measure>` stripped). Each Senate
      menu question equals its vote file's `<question>` once normalized, checked on 24 sampled vote files.
    - House: passage 15, motion 12, procedural 5, quorum 3, amendment 3, election 1, veto_override 1. Senate:
      motion 18, passage 5, procedural 4, cloture 2, and amendment, nomination, treaty, veto_override 1 each.
    - The map is upserted at the start of every planner run by the group's new `prepare` hook. A failure is
      logged (`ingest_prepare_failed`) and reported among the failed groups, and the run is still planned with the
      map already in the database. Nothing is ever deleted from the map.
    - The other House shapes seen: legis-num `H R`, `H RES`, `H J RES`, `H CON RES`, `S`, `S J RES`,
      `S CON RES`, plus `QUORUM`, `ADJOURN` and empty. `vote-type` values reach 17 characters and `vote-result`
      values 12. The 20 Speaker elections are the only rolls with `totals-by-candidate`.
  - **Fixtures** (`test/fixtures/clerk.house.gov/evs/2025/`, captured 2026-12-09 with the project UA):
    - roll001: Call by States, 435 rows;
    - roll002: the Speaker election, 434 rows, every one `Other`;
    - roll010: suspension, H R 153;
    - roll018: 432 rows;
    - roll021: Aye/No, H RES 53;
    - roll079: an amendment, H R 1048, 436 rows including delegates.
    - The DB tests rewrite them mechanically to congress 901 (URL year 3589), bioguides `Z95nnnn` and rolls
      1–12, so the 12 rolls run as a batch of 10 and a batch of 2.
  - **Tests:** ingest 204 (was 158): `house-clerk` 14, `house` 26 (14 offline, 12 against Postgres), `vote-types` 3,
    and one each in `fetch` (`houseProbe`), `runs` (prepare runs every planner run) and `registry` (production wiring).
    - The Postgres tests cover:
      - the full run, with 2 roll_calls statements and one votes statement per roll (`written` 432 for roll018);
      - an unknown bioguide deferring only its roll;
      - the race where a member is deleted after the pre-check (that roll deferred, no partial roll);
      - v2 with one member removed;
      - a forced reparse with swapped positions (roll_calls `xmin` unchanged, no fetch);
      - a question change dropping the code until the link phase sets it again;
      - a map addition fixing a NULL code on the next run with no re-arm;
      - the in-item count assertion dead-lettering one roll;
      - the 65-byte body (retried, never stored);
      - a URL/XML mismatch (dead);
      - the cross-check failing the run with nothing armed;
      - nightly, Sunday and parser-bump re-checks.
    - **Red first:** `houseProbe`, `prepare` and the registry test (stashed code). The rest was written alongside
      the code and proven by 15 scripted mutations, each restored after its run and each caught:
      - probe confirmation of N+1 and of N+2;
      - `rollVersion` staleness and force carry;
      - the higher-count failure;
      - DEMO_KEY;
      - the vote_type_code reset;
      - the prune;
      - unmatched at write time;
      - the in-item assertion;
      - map normalization and unknown codes;
      - link whitespace, and the plan's trim-then-collapse order.
    - **Whole repo** with `CI=true` and the scratch database: exit 0, 17/17 tasks. `wrangler types
      --strict-vars=false --check`: up to date. No test rows were left before the drop.
  - **Deviations:**
    - **Probe check.** The probe uses its own content check: the 65-byte body is `missing`, not retried four times.
    - **Missing key.** A missing or DEMO_KEY `CONGRESS_API_KEY` fails the run, and a higher API count fails the
      run (RunFailure); a lower count only warns.
    - **Secret typing.** The key is read through a typed cast, not `secrets.required`, so a first deploy without
      the secret still works.
    - **Link statement.** It collapses whitespace before `btrim`; the plan trimmed first, and `btrim` removes only
      spaces.
    - **Question changes.** A changed question resets `vote_type_code` to NULL in the roll_calls upsert.
      `src_sha256` isn't compared, as for members. The votes upsert also sets and compares `vote_date`.
    - **Refusals.** A post-write count mismatch or a class 22/23 refusal dead-letters that roll at once and
      re-runs the rest of the batch, as in Task 11. A member unknown at write time defers only that roll, 6 h,
      counting the attempt as Task 11 does; a recent roll that runs out of attempts is re-armed by the next
      nightly re-check.
    - **Fetch failures.** A failed fetch fails only its own item. The fetch budget is 60 s per roll.
    - **Not recorded.** `upstream_version` is null (the Clerk sends no validators). `amendment_ref` and
      `majority_requirement` are not parsed.
    - **Versions.** `p{N}` and `p{N}/recheck-{date}`. "Current session" means the session whose House year is the
      run's year. A parser bump re-arms every applied roll forced from its archived bytes.
  - **[Daniel], Task 15:** set the Worker secret `CONGRESS_API_KEY` (`wrangler secret put CONGRESS_API_KEY`) before
    the first run. Without it every congress run fails at the House cross-check.
- **2026-12-10 (about 04:45–05:20 UTC; 2026-12-09 evening local): Tasks 11–12 review fix pass, done locally, not
  pushed.** Commits a6885ea (04:53:23 UTC, the ledger test), 9353ce9 (04:53:23, legislators), c6fdcba (05:04:08, the
  House fixes T12-1 to T12-7), 1424dcb (05:10:40, the special-rule refinement and migration 018) and this
  entry. Nothing pushed or deployed, no cloud resource touched. Verified on a scratch database (`dw_t1112_fix`, set
  up as CI does: `dw_admin` owner with CREATEROLE CREATEDB, extensions, migrations as `dw_admin` (a second run all
  skips), seed, app-role with the CI `dw_app` password), dropped afterwards with the `dw_admin`/`dw_app` roles
  (absent before); `democracy_watch` not used. No test reached the network (upstream injected through `deps.fetch`).
  - **Task 11 (from the independent review of the third fix pass):**
    - **T11-I1.** The "refund even on the last attempt" case never ran: every claim started at attempts 0. The test
      now sets `attempts = max_attempts - 1` before claiming, so the claim reaches `max_attempts`; a refunding defer
      must leave the item `pending` at `max_attempts - 1`. Red first: with `NOT $5 AND` dropped from `defer`, the
      new test fails (`expected 'dead' to be 'pending'`); the old test passed against the same mutation.
    - **T11-M1. The membership file is never skipped as unchanged.** The skip could keep a stale roster when the
      roster congress moves back: A on 901, the current file shows 902 and B is written to 902, the current file
      shows only 901 again, and B was skipped because 901 had A's rows (the assertion then failed on every run).
      Its write is an idempotent upsert plus prune (about 3,900 rows), so it now always runs; `congressWritten` is
      gone. Test: that sequence with B moving one assignment to another committee (a key A doesn't have). Red
      before: the third run `failed` in phase `assert`; after: succeeded, 901 holds B's 51 rows, the same keys as 902.
    - **T11-M2. A dead dependency dead-letters the membership file at once** (`LegisDependencyError:
      committee-membership-current.json: a dependency is dead: legislators-current.json (re-armed with it: a new
      version or a redrive)`) instead of polling with refunds. Its own version doesn't change when the dependency
      is re-armed, so the members enqueue now re-arms a membership item that died this way once none of its
      dependencies is dead (an `IngestAdmin redrive` of the kind re-drives both anyway). Dependency waits refund
      only while the arming run is still `running` (and younger than 6 h); otherwise they count, with `(the run
      that armed it is no longer running: waits now count)`. Tests: the dead dependency (red before: `pending`,
      not `dead`), then a new ETag for the current file makes the next run write both (mutation "no re-arm" fails
      it); a failed run's waits count (red before: `attempts` 0).
    - **T11-M3. `rosterCongress` refuses a file ahead of the configuration:** a current term starting on or after
      the start of (newest configured congress + 1) throws `LegisParseError: legislators-current.json: file
      reflects an unconfigured congress 120 (a term starts 2027-01-03)`; the enqueue turns it into a RunFailure.
      Red before: filed under the 119th. **Behaviour change:** the earlier test case "members-elect listed early
      while only the 118th–119th are configured: still the 119th" now expects the refusal, so congress runs fail
      (visibly) if upstream lists 120th terms before 2027-01-03 UTC.
  - **Task 12 (from its final reviews):**
    - **T12-1. An unknown member dead-letters the roll at once,** naming the bioguides
      (`HouseDataError: house/{c}/{s}/{roll}: unknown bioguides …`; `… at write time` for the race with the
      pre-check), and records the roll's vote date in the item's `result` (`{vote_date}`). The run then fails at
      the next finalizer pass naming the item (`dead items in phase votes: vote.house house/…`; the finalizer fails
      a run on a dead item in its current phase, so this is the votes phase, not assert). **Recovery:** the nightly
      re-check now also re-arms dead rolls whose recorded vote date is within the 14 days (before, it read only
      `voting.roll_calls`, which has no row for a roll never written, so a dead roll was never re-armed). Test:
      roll 4 dead and the run failed; a run weeks later leaves it dead (`p1`) and fails again; once the member is
      loaded, a run within 14 days of the vote re-arms it as `p1/recheck-{date}` and writes it (mutation "no
      recent-dead re-arm" fails it). **An older dead roll stays dead** (and fails every congress run, which adopts
      it) **until `IngestAdmin redrive vote.house`.** `UNKNOWN_MEMBER_DEFER_SECONDS` is gone. *Correction (follow-up,
      below): the Sunday whole-session re-check also re-arms the current session's dead rolls, whatever their age;
      only a dead roll outside the current session and older than 14 days needs the redrive.*
    - **T12-2. Strict fields before the batch statement.** The parser refuses `time-etz` outside 00:00–23:59 (and
      anything not `H:MM`/`HH:MM`; no `time-etz` at all is still null), integers past Postgres `integer`, and
      U+0000 in any text bound for a text column. If the batch `roll_calls` statement is still refused (class 22
      or 23), it is rolled back to a savepoint and the rolls are written one by one, each in its own savepoint;
      the refused roll dead-letters (`HouseDataError: roll …: SQLSTATE 22008: …`) and the batch re-runs without it.
      Tests: `24:30` in the XML dead-letters roll 3 as `HouseParseError … time-etz is not a time of day: "24:30"`
      and no batch statement carries it (red before: all ten claimed items failed transiently, `pending`); a parse
      override that sets `24:30` after the parser is isolated to roll 5 (red before: `pending`); parser unit tests
      (red before at `24:30`).
    - **T12-3.** The House enqueue checks `CONGRESS_API_KEY` (missing or DEMO_KEY: RunFailure) before any Clerk
      request. Test: no key and DEMO_KEY each fail the run with 0 Clerk and 0 API requests (red before: 9 probes).
    - **T12-4.** A Congress.gov 404, or a count of 0, inside the session's empty-is-OK window (`emptyIsOk`: until
      Feb 15 of the session's year) is "zero so far": warning `house_count_zero_so_far` and 0. After the window a
      404 fails the run: `house-vote/120/1: Congress.gov answered 404 after the session's empty-is-OK window closed
      (2027-02-15): the House count cross-check cannot run`. A 0 after the window is not special (below the probe
      it warns `house_count_api_behind`; an empty session is the assertion's to judge). Red before: a plain
      `HttpError` in both cases.
    - **T12-5.** `ResponseTooLargeError` and `RangeNotHonouredError` are final: an item dead-letters with the error,
      and the probe fails the run (`house probe 901/1: RangeNotHonouredError: …`). A roll is now capped at 2 MB
      (`ROLL_MAX_BYTES`; real rolls are about 100 KB), not the 64 MB default. The `house_roll_fetch_failed` log is
      gone; the ledger's `work_item_failed` (with the error class) is the one line. Tests: a 3 MB roll dead on its
      first fetch (red before: `succeeded`; mutation "retry it" leaves it `pending`); the probe (red before: the
      raw error); the 65-byte test asserts the single log line (red before).
    - **T12-6.** `normalizeQuestion` and the link use one explicit class, `[ \t\n\r\f\v]`, and trim only the
      collapsed space (no `String.prototype.trim`, no `\s`): this database's `\s` (`en_US.utf8`) matches U+2003 and
      U+3000 but not U+00A0, and JavaScript's `trim()` strips all three. Test: a question with U+2003 and U+00A0
      inside links through a map key with both (red before: 0 rows linked).
    - **T12-7. A batch's fetch deadline.** Lanes give handlers `deps.fetchDeadline` = lane start + lane lease −
      2 min (12 min by default), and stop claiming once it has passed. A House batch fetches until the earlier of
      that and claim + 720 s − 120 s; a roll it would fetch with under 30 s left is deferred with 0 delay and its
      attempt refunded (`the batch's fetch deadline passed before this roll was fetched`), and each fetch's budget is
      cut to the time left. Test with an injected clock (100 s per roll, an 8-minute lane lease): 4 rolls written,
      6 deferred at attempts 0, the 2 unclaimed untouched (red before: all fetched).
    - **T12-8. Special rules.** "On Agreeing to the Resolution" (and ", as Amended") on an `hres` whose normalized
      description starts "Providing for consideration" or "Providing for further consideration" links as
      `procedural`; every other resolution stays `passage`. The description is new: **migration
      `018_roll_call_vote_desc.sql`** adds `voting.roll_calls.vote_desc` (the parser reads `<vote-desc>`; the upsert
      writes and compares it, and a changed question, document or description drops `vote_type_code` until the
      link sets it). The rules live in `vote-type-map.json` under `refinements` (validated with the map; the link
      applies the first match). Fixtures: 2025 roll 21 (H RES 53, already captured; a real rule vote) and 2025
      roll 62 (H RES 189, "Censuring Representative Al Green of Texas", downloaded once with the project UA). Red
      first: the full-run test's roll 21 was `passage`; the new DB test covers censure → passage, a changed
      description re-linking, and whitespace in the description.
    - **T12-9. Every House roll of 2023–2026, offline.** Downloaded once into the scratchpad (not committed) with
      the project UA at 2 requests/s at most: 724, 517, 362 and 346 rolls (1,949 files, 180 MB). Each year ended on
      three 65-byte misses after its last roll, and no roll was missing in the middle of a session. A script ran
      the real parser (`parseHouseRoll`, with the strict checks above) over every file and checked the URL/XML
      match and the in-item invariant (rows = `<recorded-vote>` elements = totals sum). **0 of 1,949 would
      dead-letter**: no parse error, no impossible time (every roll has a valid `time-etz`), no int or U+0000
      problem, no URL mismatch, no invariant mismatch (845,837 rows), and every question is in the map. No parser
      fix was needed. Under the refinement, 132 resolution votes link as procedural (125 "On Agreeing to the
      Resolution" and 7 ", as Amended", all `hres` "Providing for (further) consideration …") and 65 stay passage.
      No description starting "Providing for consideration" appears on anything but an `hres`. Four more rolls carry
      a rule's description under "On Consideration of the Resolution", which the map already makes procedural.
  - **Map judgments for Daniel to review** (the shipped `vote-type-map.json`; House 40 questions plus the
    refinements, Senate 33):
    - House **passage** (15): On Passage; On Agreeing to the Resolution (and ", as Amended"), except special
      rules; On Motion to Concur in the Senate Amendment(s); every On Motion to Suspend the Rules and Pass / Agree /
      Concur variant (10).
    - House **procedural** (5, plus the special rules): On Ordering the Previous Question; On Consideration of the
      Resolution; On Closing Portions of the Conference; On Retaining Division A; On Retaining Divisions B and C.
    - House **motion** (12): Adjourn, Commit, Commit with Instructions, Discharge, Instruct Conferees, Recommit,
      Reconsider, Refer, Table, Table the Motion to Discharge Committee, go to Conference, Table Motion to Reconsider.
    - House **amendment** (3): On Agreeing to the Amendment (and ", as Modified"); **On Motion to Concur in the
      Senate Amendment with an Amendment** (arguably passage).
    - House **quorum** (3): Call by States, Call By States, Call of the House. **election**: Election of the
      Speaker. **veto_override**: Passage, Objections of the President To The Contrary Notwithstanding.
    - Senate: passage (On Passage of the Bill; On the Concurrent Resolution; On the Conference Report; On the Joint
      Resolution; On the Resolution), cloture (2), motion (18, including the court-of-impeachment adjournments and
      the generic "On the Motion"), procedural (On the Decision of the Chair; On the Point of Order and the two
      Schumer points of order), amendment, nomination, treaty (On the Resolution of Ratification), veto_override
      (On Overriding the Veto).
    - Resolutions left as **passage** that look like Rules Committee resolutions under other wording (Daniel: add
      a refinement for each he agrees with): 2025 "Relating to consideration of the Senate amendment to the bill
      …"; 2026 "Providing for disposition of the Senate amendment to the bill …"; 2026 "Waiving a requirement of
      clause 6(a) of rule XIII …" (same-day authority); 2026 "Providing that section 11 of House Resolution 1224
      shall have …".
    - Also passage, possibly worth another code: H RES 5 "Adopting the Rules of the House" (2023, 2025);
      "Declaring the office of Speaker … vacant" (2023); "Providing for the expulsion of …" (2023, twice; note the
      prefix "Providing for" alone would wrongly catch these); "Relating to the resolution (H. Res. 503)
      impeaching …" (2023); "Impeaching Alejandro Nicholas Mayorkas …" (2024, twice: `conviction` is for the
      Senate, there is no `impeachment` code); censures, condemnations and war-powers concurrent resolutions.
      `conviction` is unused (no Senate article-of-impeachment vote in 2023–2026).
  - **Tests:** ingest 221 (was 204): `legislators` 31 (+4), `house` 36 (+10), `house-clerk` 15 (+1),
    `vote-types` 5 (+2); shared 172 (the refund test changed, none added).
    - **Whole repo** with `CI=true` (install `--frozen-lockfile`, build, `pnpm -r exec tsc --noEmit`,
      `pnpm exec turbo run test --force`, superuser `DATABASE_URL`, `dw_app` Hyperdrive string): exit 0, 17/17
      tasks, 0 cached. `wrangler types --check` and `--strict-vars=false --check`: up to date.
    - One unexplained failure: in one run of `house.test.ts` the full-run test saw 1 `roll_calls` statement where
      it expects 2; it passed in that file 3 times and in the whole suite 4 times afterwards, and in the final
      gate. Not explained; watch for it in CI.
    - No test rows left before the drop (Z9/Z95 members, committees, congress 900+ roll calls and assignments,
      `it.%` items, runs, source files, lanes, fetch log, raw objects: all 0).
  - **[Daniel] before Task 15:** apply migration 018 to RDS (an admin window like Task 5): the House writer now
    writes `vote_desc`, so without it every House batch fails. Task 18's migrations become 019–020.
  - **Follow-up (same evening, local, not pushed):** the plan body now names Task 18's migrations `019_finance_bulk.sql`
    and `020_geo.sql` (Tasks 18, 19 and the rebuild drill's "migrated to 020"), and Task 15 gained step 0, the admin
    window for 018. The Architecture, Decided, Task 12 and Task 13 texts now describe an unknown bioguide on a vote
    as an immediate dead-letter with re-check recovery, not a 6 h defer. House `PARSER_VERSION` is now 2 (`voteDesc`
    and the strict checks), so every roll written by parser 1 is re-armed forced from R2 and rewritten; a new
    `house.test.ts` case writes the session under parser 1 without descriptions, then shows the shipped parser
    rewrites every roll as `p2` with no upstream request, `vote_desc` filled and H RES 53 re-linked `procedural`
    (red with `PARSER_VERSION` 1). Integration tests use `p${PARSER_VERSION}`; ingest 222 (+1). Whole repo with
    `CI=true` on a fresh CI-style scratch database: exit 0, 17/17 tasks, 0 cached.
- **2026-12-10 (about 05:15–06:15 UTC): Task 13 done locally, not pushed.** Commit 993f5ec (`parse/senate-lis.ts`,
  `sources/senate.ts`, the production wiring, the map addition, fixtures, tests) and this entry. Nothing deployed,
  no cloud resource touched, no migration needed. Verified on a scratch database (`dw_t13_senate`, set up as CI does:
  `dw_admin` owner with CREATEROLE CREATEDB, extensions, migrations 001–018 as `dw_admin` (a second run all skips),
  seed, app-role with the CI `dw_app` password), dropped afterwards with the `dw_admin`/`dw_app` roles (absent
  before); `democracy_watch` not used. No test reached the network (upstream injected through `deps.fetch`).
  - **What runs.** The congress group's votes phase enqueue runs the House enqueue, then the Senate's: per pinned
    congress and planned session it reads `vote_menu_{c}_{s}.xml` through `fetchIndex` (bucket `senate.gov`,
    conditional GET with the stored ETag and Last-Modified; a 304 reads the stored body back from R2; source
    `senate.lis.menu`), arms one `vote.senate` item per listed vote (`p1`, max attempts 10) and records the manifest
    `senate.lis.votes` `senate/{c}/{s}` with the menu's sha256. A menu 301 is "zero so far" while `emptyIsOk` allows
    (warning `senate_menu_zero_so_far`, empty manifest) and a RunFailure after; a menu that can't be parsed (a
    duplicate vote number, an unreadable date) or lists another session is a RunFailure. Items (batch 10, lease
    720 s, bucket `senate.gov`) follow the House's shape: fetch with `checks.senate` (so `redirect: 'manual'`; a 301
    for a listed vote is `SenateVoteMissingError`, transient), 2 MB cap (`ResponseTooLargeError` final), archive,
    skip rule 2, parse outside any transaction, XML congress/session/number must match the key (else dead), the batch
    fetch deadline from `deps.fetchDeadline`, a pre-check by `lis_member_id`, then one transaction per batch: the
    roll_calls UNNEST upsert with IS DISTINCT FROM (a savepoint per vote after a class 22/23 refusal), ids read back by
    natural key, one votes statement per vote joined on `members.members.lis_member_id`, prune, party totals,
    the in-item assertion (stored rows = `<member>` elements = `<count>` sum; never 100), `ops.source_files` (with
    the ETag as `upstream_version`), fenced `succeedMany`. The assert phase checks `senate.lis.votes` and
    `senate.lis.unmapped_vote_types`; the rebuild index lists source `senate.lis`. Members map by
    `members.members.lis_member_id`, which Task 11 writes from congress-legislators `id.lis`.
  - **Every Senate vote of the 118th and 119th, offline (as T12-9).** Downloaded once into the scratchpad (not
    committed) with the project UA at no more than 1 request/s and `redirect` not followed: the four menus and 352,
    339, 659 and 300 votes (1,650 files, 2026-12-10 05:30–06:02 UTC), plus 117/1 vote 59 for the impeachment fixture.
    A script ran the real parser and every in-item check over them against the four menus and the 2026-12-09
    legislators files (Daniel's keep rule, a term ending after 2023-01-03). **0 of 1,650 would dead-letter**: every
    file parses, matches its URL, carries the menu's date (so `congress_year` dates every menu entry correctly), and
    has rows = `<member>` elements = `<count>` sum (164,984 rows; 14 votes with 99 members and one with 98); the
    menus are gap-free 1..N; every `lis_member_id` is held by exactly one kept member; all 22 distinct `<question>`
    values are in the map; every vote has a time. Positions: Yea 90,072, Nay 68,493, Not Voting 6,401, Present 18.
    `document_ref` types: pn 928, hr 268, s 157, sjres 122, sconres 48, hjres 47, sres 27, hconres 26, treatydoc 2,
    none 25. Majority requirement: 1/2 1,382 (cloture on a nomination included), 3/5 262, 2/3 6. The 15 votes a Vice
    President broke carry `<tie_breaker>` and count only the members, so the assertion holds.
    - **Parser fix from the real data:** the first pass refused 56 of 118/1's votes: an amendment vote names
      `<document_type>S.Amdt.</document_type>` with an empty number (245 votes in all). Its `document_ref` is now the
      measure the amendment amends, `<amendment_to_document_number>` (`H.R. 4366` → `118/hr/4366`), as the House's
      legis-num names the bill on an amendment vote. An S.Amdt. naming no amended measure is still a parse error.
    - **senate.gov answered 27 of the 1,677 bulk requests 403** (`Server: AkamaiGHost`, a 467–469-byte "Access
      Denied" HTML page with an edgesuite reference), all for 119/1 votes 86–99, first in a burst and then on retries
      minutes apart; each was 200 on a later try (votes 86 and 90 after about five). Task 1 saw no 403 from
      Cloudflare egress. Production already treats it as transient: `fetchSource` throws `HttpError` (403 isn't in
      its retry set), the item `fail()`s and is retried with backoff within its 10 attempts; on a menu the enqueue
      throws a plain error and the finalizer retries it. Worth watching in Task 15 (`fetch_log` status 403).
    - Today's live `vote_menu_119_2.xml` lists 300 votes; the committed fixture (captured 2026-12-09) keeps 299.
  - **Fixtures** (under `test/fixtures/www.senate.gov/legislative/LIS/`, downloaded with the project UA, unmodified):
    the existing menu `vote_menu_119_2.xml` (its votes 124, 125, 221 and 225 are `<en_bloc>` entries with nested
    `<matter>` questions) and votes 119/2 1 (nomination, PN12-1), 119/2 297 (cloture on a nomination, 1/2), 119/2 225
    (the en-bloc confirmation, 87 KB), 118/1 244 (99 members), 118/1 283 (an amendment, S.Amdt. to H.R. 4366, 3/5),
    118/1 30 (a tie the Vice President broke) and **117/1 59** (the February 2021 trial, `Guilty or Not Guilty`,
    57 Guilty / 43 Not Guilty, 2/3; none exists in the 118th or 119th, so the 117th's, not a synthetic one). The DB
    tests rewrite them mechanically to congress 901 session 1 (year 3589), votes 1–12 and `lis_member_id`s `Z9{id}`
    (members `Z96nnnn`), and the menu to 901/1 with only its entries 1..12 kept (its January 2026 dates become
    3589-01-05 to 01-14).
  - **Tests:** ingest 252 (was 222): `senate-lis` 15 (parser and menu: each fixture's mapping, Guilty/Not Guilty,
    99 members, the amended measure, the tie, the en-bloc entry, the 301 body, 16 refusals, a one-entry menu and a
    one-member vote, the 12-hour clock), `senate` 15 (4 offline: URLs, checks, the menu 301 inside and after the
    window, a wrong or unreadable menu; 11 against Postgres: the full run in batches of 10 and 2 with each fixture's
    stored fields and vote type, the 99-member vote passing with 99 rows and party totals counting Guilty as yea; a
    304 on the menu still yielding 12 keys while a vote deleted from the database fails the run naming it; a 301 for
    a listed vote retried and never stored, a vote holding another vote dead, a 3 MB vote dead after one fetch; an
    unknown `lis_member_id` dead at once and recovered by the nightly re-check once loaded; an `lis_member_id` two
    members hold; the in-item assertion; v2 with a member removed and a forced positions-only reparse (`xmin`); a
    question change dropping the code until the link; nightly, Sunday and parser-bump re-checks; the savepoint
    isolation; the fetch deadline), `registry` (production wiring: `vote.senate`, its checks, source `senate.lis`).
    - **Red first:** the registry tests failed against the parent's `registry.ts` (3 failed) and passed with the
      wiring; the impeachment test failed until the map gained `Guilty or Not Guilty`; the U+0000 case first used
      `&#0;`, which fast-xml-parser leaves undecoded, and now uses a raw NUL as the House test does. The parser and
      source tests were written alongside the code, so they were proven by **30 scripted mutations**, each restored
      after its run and each caught: Guilty/Not Guilty unmapped; an empty count not 0; S.Amdt. not resolved; 12 AM
      as 12; duplicate member or menu vote allowed; the menu year not `congress_year`; the conviction mapping
      removed; the document congress ignored; `isArray` off (one-entry menu); votes joined by bioguide; a 301 dead;
      no prune; no ambiguity check; no in-item assertion; no menu-date recency; no Sunday re-check; Guilty not yea
      in party totals; a 304 read as no menu; no savepoint isolation; no fetch deadline; no URL/XML match; no
      empty-is-OK window; the code kept on a question change; no upstream version; majority not written; unknown
      `lis_member_id`s not pre-checked; forced items fetching; skip rule 2 off; a menu of another session accepted.
    - **Whole repo** with `CI=true` (install `--frozen-lockfile`, build, `pnpm -r exec tsc --noEmit`,
      `pnpm exec turbo run test --force`, superuser `DATABASE_URL`, `dw_app` Hyperdrive string): exit 0, 17/17
      tasks, 0 cached; shared 172. `wrangler types --check` and `--strict-vars=false --check`: up to date. No test rows
      left before the drop (Z9 members, congress 900+ roll calls, `it.%` items, runs, source files, lanes, fetch log,
      raw objects, map rows: all 0).
  - **Deviations and interpretations:**
    - **Amendment votes' `document_ref`** is the amended measure (above), not `<document>`, which names only
      `S.Amdt.`. `amendment_ref` stays unwritten, as for the House.
    - **An `lis_member_id` two members hold** dead-letters the vote naming it (`lis_member_ids held by more than one
      member …`), like an unknown one: `members.members.lis_member_id` has no unique constraint, and a join would
      write two rows for one senator. Not in the plan; no real case today.
    - **Recency comes from the menu's dates**, which cover never-written and dead votes, so a dead vote records no
      `result.vote_date` as the House's does. Otherwise the House's policy: `p{N}/recheck-{date}` for votes dated
      within 14 days, the whole session on Sundays in its year, a forced re-arm from R2 on a `PARSER_VERSION` bump.
    - **Party totals** count Guilty as yea and Not Guilty as nay (the XML's `<count>` does the same); the House's
      totals statement is unchanged. Positions other than the six known (none in the real data) are `Other`, kept in
      `position_raw`.
    - **Not written:** `vote_type` and `vote_desc` (the Senate has no equivalents in use); `vote_result` is
      `<vote_result>` (at most 42 characters seen; over 50 is a parse error).
    - **Map:** `Guilty or Not Guilty` → `conviction` added (the 117th fixture; no 118th–119th vote file asks it). The
      vote files' `<question>` never carries the menus' parenthetical forms (`On the Motion (Motion to Close the
      Doors)` is `On the Motion` in the file), so those 12 map entries are unused but harmless. Task 12's note that
      "each Senate menu question equals its vote file's `<question>`" holds only without those parentheticals.
    - `runCongresses` and `dataRefusal` are now exported from `sources/house.ts` and shared, as are `rollVersion`,
      `RECHECK_DAYS`, `ROLL_FETCH_MIN_MS` and `FETCH_DEADLINE_PASSED`.
    - Not tested here: that the production votes enqueue calls the Senate enqueue after the House's (it needs a
      Congress.gov key and a Clerk; Task 15's live run shows it) and that the handler calls `faultPoint` (Task 14).
- **2026-12-10 (about 06:10–06:40 UTC): Task 13 review fix pass, done locally, not pushed.** Commits da4ba8e
  (06:29 UTC; T13-1, T13-3, T13-4, T13-5, T13-6), 6c1a68c (06:32 UTC; T13-2), 4c47873 (06:37 UTC; T13-7) and this
  entry. Nothing deployed, no cloud resource touched, no migration. Verified on a new scratch database
  (`dw_t13_fix`, set up as CI does: `dw_admin` owner with CREATEROLE CREATEDB, extensions, migrations 001–018 as
  `dw_admin` (a second run all skips), seed, app-role with the CI `dw_app` password), dropped afterwards with the
  `dw_admin`/`dw_app` roles (absent before); `democracy_watch` not used. No test reached the network.
  - **T13-1. A session running into January.** `parseSenateMenu` dates its entries by walking them in vote-number
    order: a date earlier in the year than the vote before it is in the next year (once, and only from December into
    January; any other backward step, or a second one, is a `SenateParseError`, so the run fails rather than guess).
    The rule compares each vote with the one before it, not with the session's first month: 116/2's vote 1 was in
    January 2020, so "before the first entry's month" would not catch its January 1, 2021 veto override. Each date
    is still checked as a real day of `congress_year` first (`31-Feb` keeps its message). Tests: the real 119/2 menu
    with votes 298 and 299 re-dated `01-Jan`/`02-Jan` gives 2027-01-01 and 2027-01-02 (red before: 2026); a step
    back into November, and a second wrap, are refused; against Postgres, a 901/1 menu dated December 1–10 then
    January 1–2 planned on 3590-01-10 re-arms exactly votes 11 and 12 as `p1/recheck-3590-01-10` (red before: all
    `p1`, the January votes dated a year early and outside the 14 days).
  - **T13-2. A registered check with no manifest fails the run.** `registerCheck(group, check)` now takes the kind
    group whose runs the check judges (`checksForGroup`; the House, Senate and legislators checks register under
    their config's `group`), and `AssertCheck.optional` (a reason) exempts a check. At the assert phase,
    `enqueueAssertChunks` fails the run when a check registered for its group has no manifest of its source in the
    run: `run {id} recorded no manifest for registered check(s) {name} (source {source}), …; nothing would assert
    them` (not for a `noManifests` group). `validate()` refuses a check whose group nothing runs. Tests: a test
    registry whose votes phase drops the Senate call (a stand-in records the other chamber's manifest) fails naming
    both Senate checks (red before: the run `succeeded` with nothing asserting the Senate); a generic required check
    fails and an optional one may be absent (red before); the validate rule (red with it removed); and the
    production votes enqueue, run offline (synthetic congress 901, upstream injected, a recording fake database,
    `upsertWork` captured) arms `vote.house` 1–2 and `vote.senate` 1–2 and records the manifests
    `house.clerk.rolls house/901/1` and `senate.lis.votes senate/901/1` (it passes on the shipped wiring; removing
    either chamber's call from `registry.ts` fails it, both mutations run and restored).
  - **T13-3. Menu gaps.** A menu whose vote numbers aren't exactly 1..N fails the run: `vote_menu_{c}_{s}.xml: menu
    lists 297 votes numbered up to 299: missing 41, 200` (at most 20 listed, then the count). A body cut short
    loses the oldest votes (the menu lists the newest first), so it is refused the same way. Tests: the parser (two
    gaps, three, and a cut-off bottom) and `loadMenu` (red before: the gapped menu was accepted). The four real
    menus (118/1 352, 118/2 339, 119/1 659, 119/2 300) are gap-free 1..N and their dates never step backwards in
    vote order.
  - **T13-4. An index body is parsed before it becomes current.** `fetchIndex(deps, c, req, parse)` now takes the
    caller's parse: on a 200 the body is archived (content-addressed R2 object and `ops.raw_objects` row, kept for
    inspection), then parsed, and only then does `ops.source_files` point at it (so its validators are what the next
    conditional GET sends); a refused body leaves the last good one current. A 304 reads the stored body back and
    parses it the same way; the result carries `parsed`. `loadMenu` passes the menu parse and the session check
    (RunFailure). Test: after a good run, the menu answers a body cut at an entry boundary with no closing tags
    (fast-xml-parser reads it as a seven-vote menu; T13-3 refuses it): the run fails, `current_sha256` is still the
    good body's (red before: it was the cut body's), and the next run's conditional GET carries the good ETag and
    gets 304. Task 11's and Task 12's code doesn't call `fetchIndex` (the legislators files and the Clerk have their
    own paths); its only other caller is the `runs` 304 test, which now passes a parse.
  - **T13-5.** `text()` refuses any element that holds another element (`{what} holds an element, not text`)
    instead of returning its leading `#text`; the comment says so. Tests: a nested element in `<question>`,
    `<vote_result>` and a member's `<party>` (red before: all three parsed).
  - **T13-6.** A `<count>` field that is absent (not empty) is refused (`count has no present`), so the vote
    dead-letters as a parse error; `<present/>` is still 0. Tests: yeas, present and absent removed (red before:
    parsed as 0).
  - **T13-7. One roll pipeline.** `sources/roll-pipeline.ts` holds the item pipeline both chambers duplicated
    (load: fetch or forced read-back, archive, skip rule 2, parse, the URL/XML match; the member pre-check;
    savepoint isolation; the batch write with ids read back, votes, prune, party totals, the in-item assertion and
    `ops.source_files`; the dead-letter loop) plus `rollVersion`, the armed/applied lookup, `runCongresses`,
    `dataRefusal` and the shared constants, parameterized by a `RollChamber` (keys, URL, content check, parser and
    its error class, member matching and messages, SQL, whether a dead roll records its vote date, whether the ETag
    is kept). `house.ts` (493 lines, was 805) and `senate.ts` (406, was 637 before this pass) are thin users; the
    pipeline is 525 lines, most of it comments. `senate.ts` imports nothing from `house.ts`; `house.ts` re-exports
    the shared names its callers import. SQL texts, savepoint names, log events and error messages are unchanged.
    **No test changed in that commit**: all 263 ingest tests pass on it. The offline real-data checks, re-run after
    it: **House 1,949 rolls (724, 517, 362, 346), 845,837 rows, 0 problems, 0 unmapped questions; Senate 1,650
    votes, 164,984 rows, 0 problems** (positions Yea 90,072, Nay 68,493, Not Voting 6,401, Present 18; 15 votes not
    of 100), the same totals as Tasks 12 and 13, now with the stricter Senate parser (T13-1, -3, -5, -6). These
    checks run the parsers and the in-item invariants over every file; the pipeline's database path is covered by
    the unchanged house and senate DB tests.
  - **Tests:** ingest 263 (was 252): `senate-lis` 19 (+4), `senate` 19 (+4), `assert` 9 (+1), `registry` 12 (+2).
    Whole repo with `CI=true` (install `--frozen-lockfile`, build, `pnpm -r exec tsc --noEmit`,
    `pnpm exec turbo run test --force`, superuser `DATABASE_URL`, `dw_app` Hyperdrive string): exit 0, 17/17 tasks,
    0 cached; shared 172. `wrangler types --check` and `--strict-vars=false --check`: up to date. No test rows left
    before the drop (Z9 members, congress 900+ roll calls, `it.%` items, runs, source files, lanes, fetch log, map
    rows, raw objects: all 0).
  - **Not done here:** a well-formedness check on whole documents (fast-xml-parser accepts unclosed tags, so a vote
    file cut short after its `<members>` block would still parse; the in-item count assertion catches a cut inside
    it). *Done with Task 14 (follow-up B, below).* 116/2's real menu was not downloaded, so the January rule is tested on mechanically re-dated real menus.
- **2026-12-10 (about 06:40–07:15 UTC): Task 14 done locally, not pushed; with the Task 13 verifier's two follow-ups.**
  Commits a9960d3 (06:52 UTC; the follow-ups), 7a9c4e3 (07:04 UTC; `test/resume.integration.test.ts`) and this
  entry. Nothing deployed, no cloud resource touched, no migration. Verified on a new scratch database
  (`dw_t14_resume`, set up as CI does: `dw_admin` owner with CREATEROLE CREATEDB, extensions, migrations 001–018 as
  `dw_admin` (a second run all skips), seed, app-role with the CI `dw_app` password), dropped afterwards with the
  `dw_admin`/`dw_app` roles (absent before); `democracy_watch` not used, its ACL still `{=Tc/dw,dw=CTc/dw}`. No test
  reached the network.
  - **Follow-up A: a stored index body refused on a 304.** `fetchIndex`'s 304 branch parses the stored body; if the
    caller's parse now refuses it (a stricter parser, or a body cut short but stored under the whole body's ETag),
    it logs `ingest_index_stored_refused` (source, natural key, error class) and fetches once more without
    validators. A fresh body that parses becomes current as on any 200; one refused too throws `RunFailure: {source}
    {natural key}: the stored body (304) and a full GET were both refused: {reason}`, and the stored body stays
    current. Tests (`runs`, +2, red first: both threw the bare parse error): a cut menu stored under the old parse,
    then the strict parse with upstream whole again (one conditional GET answered 304, one GET without validators,
    the whole body current, the next call a single 304 that parses); and upstream still serving the cut body (the
    `RunFailure` naming the source, exactly two requests per call on two calls, the cut body still current).
  - **Follow-up B: well-formed documents only.** `parse/well-formed.ts` runs fast-xml-parser's
    `XMLValidator.validate` before `parseHouseRoll` and before every `senate-lis.ts` parse (votes and menus); a
    malformed document is a parse error (`not well-formed XML ({code}, line {n}): {validator message}`, at most 120
    characters, never document text), so the item dead-letters and a menu fails the run. Tests (red first: all three
    parsed or failed on another rule): roll 18 (432 rows) cut right after `</vote-data>` (`InvalidTag … Unclosed tag
    'rollcall-vote'`) and after its 200th recorded vote, a stray `&`; vote 119/2 1 cut after `</members>` and after
    its 50th member; the real menu cut at an entry boundary. **Behaviour change:** Task 13's cut-menu test
    (`senate.test.ts`) now fails the run on well-formedness, not on the 1..N rule (whose parser tests are unchanged).
    **Real data, offline, re-run with the check:** House 1,949 rolls (724, 517, 362, 346), 845,837 rows, 0 problems,
    0 unmapped questions; Senate 1,650 votes (and the four menus: 352, 339, 659, 300), 164,984 rows, 0 problems, the
    same totals as Tasks 12 and 13. **CPU of the check** (Node 25 on this Mac, best of 3, every file): House 1.31 ms per
    roll (worst 3.97 ms; 184 MB in 1,949 files), about a third of the whole parse (3.87 ms per roll with the check);
    Senate 0.27 ms per vote (worst 0.82 ms; 1,651 files with the 117/1 fixture's source, 48 MB), 28% of 0.98 ms. A
    batch of 10 House rolls costs about 13 ms more, against the 300 s CPU limit. No `PARSER_VERSION` bump: a
    well-formed document parses exactly as before, and nothing has been written in production yet (Task 15).
  - **Task 14** (`resume.integration.test.ts`, 7 tests, about 13 s): the House roll pipeline through real lane ticks
    as `dw_app`, R2 in Miniflare, an injected Clerk and Congress.gov that count full GETs per roll; private pools,
    `it.<uuid>` kinds, sources and groups; congress 901 (URL year 3589); the seven real 2025 House fixtures cycled
    into rolls 1..23 by the mechanical rewrite of Task 12 (congress, action-date year, roll number, bioguides →
    `Z97nnnn`).
    1. **Interrupted backfill**, once per batch (`it.each`: `INGEST_FAULT_AFTER` = 1, 2, 3 over batches 10 + 10 + 3).
       The planner probes, cross-checks and arms 23 rolls with a 23-key manifest. One lane tick runs with the fault
       set: `ingest_fault_injected` fires once, at batch n; inside the crashed transaction the roll-call upsert wrote
       n's rows (rowCount 10, 10 or 3) and no votes statement ran; right after the crash the database holds exactly
       the earlier batches' rolls, each with its votes (no half-written roll). Then the lane loop and the finalizer
       run without the fault until the run ends: it succeeded with both assertions at 23/23; every roll was handed to
       the handler once and the crashed batch's twice; attempts are 2 for the crashed batch and 1 for the rest; all
       23 succeeded, none dead; every other batch's URLs were fetched exactly once and the crashed batch's twice;
       each stored roll has exactly its document's rows.
    2. **Lease loss.** Three rolls; worker A (lane 1, the House handler with a 2 s lease) claims them and stalls in
       its first fetch; once the lease has passed, B (lane 2, the shipped 720 s lease) reaps, waits out the reaper's
       backoff and commits the real rolls (attempts 2). A then fetches rolls with two votes swapped, writes them in
       its transaction (2 rows per roll), and its fenced `succeedMany` updates 0 rows; the transaction ends in
       `ROLLBACK`, never `COMMIT`. Every vote row, every `ops.source_files` sha and every item's state is B's.
    3. **Replay.** 23 rolls drained, then re-armed by `IngestAdmin reparse` through the Workflow (23 re-armed, all
       `force`) and drained again: no upstream request; written, not skipped (three roll_calls statements with
       rowCount 0, 23 votes statements writing 0); `roll_calls` `xmin` and `updated_at` and every vote row's `xmin`
       unchanged; party totals hold the same values.
    4. **All or nothing.** Roll 18 (432 rows) alone: a client proxy lets the votes statement run (432 rows written in
       the transaction) and then fails the call, as a dropped connection would. No roll_calls row, no vote, no party
       total, no source file; the item `pending` at attempt 1; the retry writes the whole roll.
    5. **Pruning.** Roll 10 written, then v2 (its first Yea removed, the yea total one less) archived to R2 and forced
       through with no upstream request: exactly v2's rows, the removed member gone, party totals equal to v2's rows,
       `yea_total` v2's, the source file v2's sha.
    - **Each test fails against a deliberately broken variant** (6 scripted mutations of `roll-pipeline.ts` and
      `house.ts`, each restored from git after its run): `succeedMany` committed before the data transaction (tests
      1 ×3, 2 and 4 fail); its count ignored (test 2); the roll_calls upsert without `IS DISTINCT FROM` (test 3); the
      votes upsert without it (tests 2 and 3); roll calls committed before the votes (tests 1 ×3 and 4); no prune
      (test 5).
    - **Deterministic:** the suite passed 6 runs in a row, and again in the gate; it leaves no row behind (Z9
      members, congress 900+ roll calls, `it.%` items, runs, source files, lanes, fetch log, raw objects, map rows,
      manifests: all 0).
  - **Tests:** ingest 275 (was 263): `resume.integration` 7, `runs` +2, `house-clerk` +1, `senate-lis` +2; shared 172.
    Whole repo with `CI=true` (install `--frozen-lockfile`, build, `pnpm -r exec tsc --noEmit`,
    `pnpm exec turbo run test --force`, superuser `DATABASE_URL`, `dw_app` Hyperdrive string): exit 0, 17/17 tasks,
    0 cached, before each commit. `wrangler types --check` and `--strict-vars=false --check`: up to date.
  - **Deviations and interpretations:**
    - **The fault is set for the crash only.** With `INGEST_FAULT_AFTER` set throughout, the Nth batch of *every*
      invocation throws, so a later tick whose retried items the jitter splits across two batches crashes again and
      "attempts = 2" is not deterministic (seen in the first run). The test crashes one tick, then resumes without the
      variable, as a drill would (set, crash, unset).
    - **Batch membership comes from what the handler was given**, not from the roll numbers: items armed by one
      `upsertWork` tie on `run_after` and `created_at`, so which rolls form a batch depends on the plan (Task 10's
      note (g)). Retry backoff is waited out for real (under 2 s at attempt 1; the drain sleeps until the earliest
      `run_after`); nothing in the ledger is moved by hand.
    - Tests 2–5 arm items with `upsertWork` under a started run (no probe); only test 1 goes through the planner.
    - **Open for Daniel:** party totals are deleted and re-inserted on every roll write, so a replay rewrites those
      rows (new `xmin`) though their values don't change; roll_calls and votes are untouched as the plan requires.
      Making the totals an upsert with `IS DISTINCT FROM` plus a prune would make a replay touch nothing; not
      changed here. *Done in the final tidy-up (4bc6b87, below).*
    - Not tested: follow-up A's full GET answering "missing" (a 301), which returns `missing` to the caller as the
      first request would.
  - **Review fix pass (2026-12-10, about 07:08–07:20 UTC; commits fb26e5a at 07:18:13 UTC, the fix with this
    note, and 2bb5ac6 at 07:20:17 UTC, the leftover-check follow-up).** Same kind of
    scratch database (`dw_t14_fix`, set up as CI does; dropped afterwards with `dw_admin`/`dw_app`, absent before).
    - **Follow-up A wrapped more than the parse (fixed).** The second `acceptIndex` sat in a catch-all that turned
      *any* error into `RunFailure: … both refused: {message}`. That included an R2 put or `ops.raw_objects` insert
      while the fresh body was archived, or the `ops.source_files` update that makes it current. So a transient
      R2 5xx or dropped connection failed the congress run for good, with a misleading reason and the raw error
      text in `ops.ingest_runs.error`. Now `acceptIndex` takes a `refused` rewrite that applies only to the parse's
      own `RunFailure`. Archive and update errors (and a parse error that isn't a `RunFailure`) propagate as
      themselves, exactly as on a 200, so the planner logs `ingest_enqueue_failed` (class only) and retries the
      group. Test (`runs`, +2, `it.each`, red first: both runs ended `failed`, the pg one with `… both refused:
      Connection terminated unexpectedly`): a cut menu stored, then the strict parse with upstream whole, where
      the fresh body's R2 put, or the `INSERT INTO ops.source_files`, throws. `runPlanner` rejects with
      `PlannerError`, the enqueue saw the very error thrown, the run is still `running` with no error, there is
      no `ingest_run_failed` and one `ingest_enqueue_failed`, there were exactly two requests (304, then the full
      GET), and the cut body is still current. The two earlier follow-up A tests are unchanged and pass.
    - Results time corrected: a9960d3 was committed at 06:52 UTC, not 06:55.
    - `upstream()` in `resume.integration.test.ts` now says that the probes' Range GETs are left out of the
      per-roll count on purpose ("fetched exactly once" is about the items' full GETs). No behaviour change.
    - **Tests:** ingest 277 (was 275), shared 172. The whole repo with `CI=true` (the same gate as above) exited
      0: 17/17 tasks, 0 cached. `wrangler types --check` and `--strict-vars=false --check` report up to date.
      The ingest suite then passed twice more (277/277). On the first targeted run after the database was
      created, one `senate.test.ts` test (*v2 of a vote with one member removed …*) hit vitest's 5 s timeout
      (5024 ms; it normally takes about 230 ms). It passed in every one of the 6 later runs, and it is not on
      the changed path.
    - **Leftover check (2bb5ac6).** After those runs the scratch database still held 10
      `ops.raw_objects` rows. The new pg-case test archives the whole menu but did not register its sha for
      cleanup: one row per run, confirmed by removing the line once (1 row after a single `runs` run). The test
      now registers it. The 8 runs of `runs.test.ts` account for 8 rows. The other 2 most likely came from the
      senate test that timed out, which kept writing after `afterAll`; that is not reproduced. On a rebuilt
      scratch database, `runs`, `senate`, `house` and `resume.integration`, then the whole ingest suite
      (277/277), shared (172) and database (8), leave 0 raw objects, `it.%` items, runs, source files and
      lanes, and 0 Z9 members.
  - **Final tidy-up (2026-12-10, about 07:28–07:45 UTC; commits 4bc6b87, 2e03cf8 and d18fb15 at 07:41:38 UTC,
    and this note; not pushed).** Nothing deployed, no cloud resource touched, no migration. A new scratch database
    (`dw_t14_tidy`, set up as CI does: `dw_admin` owner with CREATEROLE CREATEDB, extensions, migrations 001–018 as
    `dw_admin` (a second run all skips), seed, app-role with the CI `dw_app` password), dropped afterwards with the
    `dw_admin`/`dw_app` roles (absent before); `democracy_watch` not used.
    - **Party totals on replay (4bc6b87).** `partyTotalsSql` (House and Senate, each with its own classification as
      before) is now an upsert from the stored vote rows, `ON CONFLICT (roll_call_id, party) DO UPDATE … WHERE …
      IS DISTINCT FROM …`, followed by one shared prune in `roll-pipeline.ts` (`DELETE` of the roll's totals rows
      whose party no stored vote row has), replacing the delete-all and re-insert. It stays an `INSERT … SELECT …
      GROUP BY` over `voting.votes` rather than an `UNNEST` of parameters: the totals are derived from the stored
      rows, as before, so they agree with the votes by construction and the Senate's Guilty/Not Guilty counting
      stays in SQL. Tests, red first: the Task 14 replay test now also asserts every party-totals row's `xmin` is
      unchanged (failed on the old SQL: 46 rows, new versions); a new `senate.test.ts` test removes both
      Independents (King, a Yea; Sanders, a Nay) from vote 1 and forces it through: no `I` row is left and the D
      and R rows keep their `xmin` (failed on the old SQL on the D/R `xmin`; with the upsert but no prune it failed
      on the stale `I` row, 3 rows against 2).
    - **`fetchIndex` 304 path (2e03cf8).** Only a `RunFailure` from `parse(bytes)` on the stored body counts as
      "stored body refused" (`ingest_index_stored_refused`, then the one full GET); any other error propagates
      unchanged, as on the fresh path. Test (`runs`, +1, red first: two requests were made, the conditional GET and
      a full GET): a parse that throws a `TypeError` on the stored body; the very error propagates, one request
      (the 304), no `ingest_index_stored_refused`, the stored body still current.
    - **Timeouts (d18fb15).** The ingest vitest config sets `testTimeout` and `hookTimeout` to 20 s (tests that
      set their own, 30 s, keep it). A throwaway 6 s test passed with the config and timed out at 5010 ms without
      it; it was not committed.
    - **Leftovers.** The first red run of the new `runs` test left 2 `ops.raw_objects` rows (the stored and the
      re-fetched menu): it failed before the line that registers their shas for cleanup. The test now registers
      both before anything can fail; the red run repeated left 0. (The same mechanism, a red run failing before
      its shas are registered, may also explain the 2 unexplained rows of the leftover check above.) After all the
      runs below: 0 Z9 members, congress 900+ roll calls, votes, party totals, work items, runs, source files,
      raw objects, manifests, fetch-log rows and non-`prod` lanes.
    - **Tests:** ingest 279 (was 277: `senate` +1, `runs` +1), shared 172, database 8. Whole repo with `CI=true`
      (install `--frozen-lockfile`, build, `pnpm -r exec tsc --noEmit`, `pnpm exec turbo run test --force`,
      superuser `DATABASE_URL`, `dw_app` Hyperdrive string): exit 0, 17/17 tasks, 0 cached, on the final tree
      before the commits. `wrangler types --check` and `--strict-vars=false --check`: up to date. The ingest suite
      then passed 3 more times (279/279 each, about 33–36 s; 3 earlier runs on the tree before the cleanup fix to
      the new test also passed).
- **2026-12-11 (about 15:11–15:20 UTC): Task 15 fix — House probe 404. Commit 1d7db1d (15:16:51 UTC) and this
  note; not pushed, not deployed** (the controller redeploys and re-plans). No cloud resource touched, no migration.
  - **The production failure.** The first deployed congress run (045af944…) failed at 15:10 UTC in its `votes`
    phase: `house probe 118/1: ResponseTooLargeError: response from https://clerk.house.gov/evs/2023/roll1023.xml is
    larger than 4096 B`. From an empty table `probeEnd` doubles 1, 3, 7 … 511, then asks 1023.
  - **The Clerk, measured 2026-12-11 with `Range: bytes=0-255`:** a roll that exists is `206`, 256 B,
    `<?xml … <rollcall-vote`; a missing roll numbered 1–999 (2023 roll725, 726, 800, 999; 2026 roll362, 700) is
    `206`, 65 B, `<xml>Error sanitizing file …</xml>`; a missing roll numbered 1000 or above (2023 roll1000, 1023,
    1024, 1500, 2000; 2026 roll1000) is **`404`, 91,945 B of `text/html`, the Range ignored**. So every probe from 0
    crossed 999 into the 404. Sessions can pass 999 rolls (the 110th's first had 1,186), and such a roll is an
    ordinary `206`. The 404 page is now a real fixture, `test/fixtures/clerk.house.gov/evs/2023/roll1023.xml`
    (captured 15:12 UTC with the plan's User-Agent: `404`, `text/html; charset=utf-8`, 91,945 B; over HTTP/2 it
    came with no Content-Length).
  - **Fix.** `readBody` (fetch.ts): for a non-2xx status the body is read to at most `maxBytes` and truncated
    there, the stream cancelled so the rest is never downloaded, and the Content-Length pre-check is skipped; such a
    body is only classified by the check and quoted (300 chars) in an `HttpError`. A 2xx past `maxBytes` still
    throws `ResponseTooLargeError` and a 200 to a Range request still throws `RangeNotHonouredError`, exactly as
    before. `logAttempt` logs the bytes actually read (4096 for the 404 probe). `checks.houseProbe`: `status ===
    404` → `'missing'`, any body; the stub stays `'missing'`, a roll `'ok'`, anything else `'retry'`. Doc comments
    on `maxBytes`, `fetchSource`, `readBody` and `houseProbe` updated; `probeSession`'s comment now says "a 2xx past
    maxBytes" (its handling unchanged). `probeEnd` unchanged.
  - **`checks.house` unchanged, on purpose:** items are armed only up to the probed end, so a 404 to an armed
    roll's full GET is a genuine error and stays an `HttpError` (the existing "doesn't retry a 404" test).
  - **A side effect, tested:** a retryable status (429/5xx) with a body past `maxBytes` used to be refused as final
    (`ResponseTooLargeError`); it is now truncated and retried like any other 503.
  - **Tests, each red first against the old `fetch.ts`** (6 failed, the house one with the production error
    `RunFailure: house probe 901/1: ResponseTooLargeError: … roll1023.xml is larger than 4096 B`):
    `fetch.test.ts` +4: the real 404 page to a Range probe under `checks.houseProbe` with `maxBytes` 4096, with and
    without `content-length: 91945` (→ `{status: 'missing', httpStatus: 404}`, at most 5 of the 1 KiB chunks
    pulled, stream cancelled, one request, `fetch_log` `[404, 4096]`); a 403 with that page under `checks.house` (→
    `HttpError` 403, not transient, quoting the page's first 300 chars; cancelled; `fetch_log` `[403, 4096]`); a 503
    with that page and then a roll (→ ok after 2 requests, `fetch_log` `[503, 4096], [200, 256]`). The `houseProbe`
    unit test gained the 404 page whole and truncated to 4096 B (→ missing) beside the 206 stub (missing), 206 roll
    (ok) and 206 HTML (retry). `house.test.ts` +1: the `clerk` fake now answers like the real Clerk (a missing roll
    ≥ 1000 is the 404 page with its Content-Length, Range ignored), and `probeSession` from 0 finds N = 724 (1023
    asked once) and N = 1186 (725 / 1187 asked twice; every 404 logged at 4096 B). The existing 2xx-too-large and
    Range tests pass unchanged. `countedBody` is now `chunkedBody` over 'A' bytes (no behaviour change).
  - **Verified** on a new scratch database (`dw_t15_fix`, set up as CI does: `dw_admin` owner with CREATEROLE
    CREATEDB, extensions, migrations 001–018 as `dw_admin` (a second run all skips), seed, app-role with the CI
    `dw_app` password), dropped afterwards with the `dw_admin`/`dw_app` roles (absent before); `democracy_watch`
    not used. Ingest suite 284/284 (was 279: `fetch` +4, `house` +1), 0 skipped; `tsc --noEmit` clean. Leftovers
    before the drop: 0 raw objects, `it.%` items, runs, fetch-log rows, Z9 members and congress 900+ roll calls.
- **2026-12-11 (about 15:33–15:45 UTC): Task 15 fix 2 — McEachin. Commit 7299a6f (15:40:05 UTC) and this note; not
  pushed, not deployed** (the controller deploys and recovers). No cloud resource touched, no migration.
  - **The production failure.** Run b617d2d0… (phase `votes`) dead-lettered `vote.house` `house/118/1/1` at 15:31
    UTC: `HouseDataError: house/118/1/1: unknown bioguides M001200`. https://clerk.house.gov/evs/2023/roll001.xml (3
    Jan 2023) lists `<legislator name-id="M001200" … party="D" state="VA">McEachin</legislator>`, `Not Voting`. A.
    Donald McEachin (VA-4) was re-elected in Nov 2022 and died 2022-11-28; his last term in
    legislators-historical.json is `rep 2021-01-03..2022-11-28 VA`, so Daniel's rule (a term ending after the
    cutoff 2023-01-03) drops him. The controller checked every configured roll available locally: he is the only
    voter outside the 640 kept (the Senate has none). Re-checked here: the 1,949 local House roll files of
    2023–2026 name 529 distinct bioguides, and the only one not in the 640 is M001200.
  - **Fix.** The rule is unchanged, plus an explicit exception list: `ALSO_KEEP` (bioguide → reason) in
    `legislators-parse.ts`, holding exactly M001200. The historical parse keeps a listed person whatever their
    terms. The item's write and the members manifest come from the same parse, so both include him. A listed
    bioguide the file doesn't have is **ignored**, not a parse error: the list only widens the rule, the manifest
    and the write stay consistent either way, and a vote naming someone missing still dead-letters. A parse error
    would instead fail every members run over an otherwise good file. `LegisConfig.alsoKeep` lets tests pass
    synthetic bioguides (default `ALSO_KEEP`). **`PARSER_VERSION` 1 → 2** (the version-token mechanism rather than a
    qualifier: a parser bump also defeats skip rule 2 through `ops.source_files.parser_version`, so no force logic
    is needed). The next members enqueue therefore re-arms all four `legis.file` items even on 304s, and they
    rewrite from R2. Documented in the module doc comments and above (Decided › Members; Task 11). The
    unknown-member dead-letter for votes is unchanged.
  - **On the real files (2026-12-11 copies):** 539 current + 102 historical = **641 kept** (101 historical by the
    rule alone, 640 in all). Compared with the 640 list, M001200 is added and nobody is removed. McEachin maps to
    house, VA, district `4`, Democrat, inactive, `fec_ids` `{H6VA04061}`, three terms (2017–2019, 2019–2021,
    2021-01-03..2022-11-28, all VA-4). He has no 118th term, which is expected, and the term and district handling
    takes him as it is. All 435 `name-id`s of the real 2023 roll 1 are in the 641.
  - **Tests, red first** (4 failed against the old code, each on the defect): `legislators.test.ts`
    - the historical keep test now expects M001200 (and keeps him under the 119th cutoff too);
    - manifest keys 24 → 25;
    - new, the exception-list test: `ALSO_KEEP` is exactly `['M001200']`. The rule alone (empty list) drops him. A
      list naming D000482 keeps Doyle and drops McEachin, and Shelby stays dropped. A listed bioguide absent from
      the file changes nothing. His mapped row and three district-4 terms are checked;
    - new integration test: a first run without him (24 members), then the list naming his synthetic bioguide plus
      a parser bump on unchanged upstream (4 requests, all 304). All four items re-arm under the new run. The
      historical item writes 5 people and 27 terms, his row and three terms are written, and the members assertion
      gives expected 25, actual 25, passed. On the old code it failed with `members: 4`.
    - The existing PARSER_VERSION-bump test (re-arm on 304s, rewrite from R2) stays green.
    - No House-harness test was added. Loading the legislators source inside the House harness isn't cheap, and the
      existing House test *a roll naming an unknown bioguide dead-letters at once …* already shows such a roll being
      written once the member exists. The real roll 1 was checked against the 641 instead (above).
  - **Verified** on a new scratch database (`dw_t15fix2`, set up as CI does: `dw_admin` owner with CREATEROLE
    CREATEDB, extensions, migrations 001–018 as `dw_admin` (a second run all skips), seed, app-role with the CI
    `dw_app` password), dropped afterwards with the `dw_admin`/`dw_app` roles (absent before); `democracy_watch`
    not used. Ingest suite **286/286** (was 284: `legislators` +2), 0 skipped; `pnpm -r exec tsc --noEmit` clean.
    Leftovers before the drop: 0 Z9 members, `it.%` items, runs, raw objects, source files, manifests, fetch-log
    rows, non-`prod` lanes and congress 900+ roll calls.
  - **Recovery sequence for production (read from the code; for the controller, not run here):**
    1. **b617d2d0 is (or soon will be) failed already.** It does not wait for the phase to drain. At each */10 tick
       `finalizeRun` checks dead items before open ones (`finalizer.ts` `phaseStatus`, scoped to the run's
       `run_id`), so the run is failed with `dead items in phase votes: vote.house house/118/1/1` at the first tick
       after 15:31. Its other `vote.house`/`vote.senate` items keep draining anyway: claims are by kind, and the
       roll pipeline never reads the run's status. Confirm with `stats` (`runs`: congress `failed`).
    2. **Deploy 7299a6f whenever you like.** The change acts only at the next members enqueue.
    3. **Before `replan congress`, wait until `stats` shows no `pending`/`claimed` `vote.house` or `vote.senate`.**
       The new run does not adopt b617d2d0's items. For a roll that isn't due (not voted in the last 14 days, and
       not the current session on a Sunday) and whose parser matches, `rollVersion` keeps the armed version, so
       `upsertWork` leaves the item, with run_id b617d2d0. The new run's `votes` phase then doesn't wait for those
       items. Its `link` step (one global statement, run once per run) would miss any roll stored after it, and the
       House/Senate key-set or `unmapped_vote_types` assertions would fail. If nobody replans, the 08:15 UTC
       planner (2026-12-12) starts the run itself, and the same timing applies.
    4. **`replan congress`.** `replan` skips a group only while it has a running run, so this starts a new run in
       `members`. The enqueue makes four conditional GETs (304 if upstream is unchanged). All four items re-arm at
       `p2…` under the new run, because the version token changed. They rewrite from R2: `ops.source_files` holds
       parser 1, so skip rule 2 doesn't apply. The historical item writes 102 people, M001200 among them, and the
       members manifest expects 641.
    5. **`redrive vote.house` as soon as `legislators-historical.json` has succeeded under the new run.** Ideally
       that is while the run is still in `members`: the membership file waits on the others, and the finalizer
       advances only at a */10 tick. In any case it must be before the new run's `link` step. `redrive` only sets
       dead → pending, with `max_attempts = attempts + 5`; it keeps `run_id` b617d2d0. So the new run does **not**
       adopt the item, and b617d2d0 stays failed (nothing reopens a run). Lane 1 or 2 claims the roll within about
       a minute, and it is written now that M001200 matches by bioguide. Redriven before he is loaded, it
       dead-letters again at once; redrive again.
    6. **The new run then** goes `members` → `votes` → `link` → `assert` → `done`:
       - `votes`: it probes each session and arms only new or due rolls, not 118/1/1, and records the full manifests;
       - `link`: it maps roll 1's vote type;
       - `assert`: members 641; the House and Senate key sets include 118/1/1.
       If the redrive or the old drain lands after `link`, that run fails on the House key set or
       `unmapped_vote_types`. A further `replan congress` then passes: the legislators items aren't re-armed (already
       at p2), and its link maps the late rolls.
- **2026-12-11 (about 17:20–17:45 UTC): Task 15 fix 3 — idle ticks starved lanes 3–4. Commit c3c38a7 (17:35:36
  UTC) and this note; not pushed, not deployed** (the controller deploys). No cloud resource touched, no migration.
  - **The production failure.** Congress run 641618e9… advanced `votes → link` at 16:50 UTC; the finalizer armed
    its `phase.step` item, which was still `pending` (p1/c0/s0, never claimed) at 17:30. `acquireLane` took the
    **lowest** free lane (`ORDER BY lane … LIMIT 1`). One minute-cron tick starts per minute and an idle one exits
    within a second, so on a quiet queue every tick took lane 1, whose kinds (`laneKinds(1)`, the light kinds)
    exclude `phase.step` and `assert.chunk`. Lanes 3 and 4, the only ones serving them, were never acquired. While
    the vote queues were full all four lanes were busy, which hid it; every run would stall at its first
    `phase.step` once the light queues drained. The ingest tests hid it too: they pass `handlersForLane: () => […]`,
    ignoring the lane.
  - **Fix.** `acquireLane` takes the **highest** free lane at or under `lanes` (`ORDER BY lane DESC`). The kind
    sets nest (4 ⊇ 3 ⊇ 1–2), so an idle tick gets lane 4 (`LANES`), which serves every kind; under load lanes fill
    4 → 3 → 2 → 1. FEC limits are unchanged (lanes 3–4 for `fec.part.load`, lane 4 for the exclusive kinds), and
    lane 4 re-picks by priority at every batch, so light work on it never shuts out a `phase.step`.
    **Deviation, chosen per the task's step 2: `MAX_LANES` 16 → 4** (`parseLanes` now refuses `LANES` 5–16,
    `ingest_bad_lanes`). `laneKinds(5..16)` are the light kinds, so with `LANES` > 4 the idle lane would again
    serve no `phase.step`; documenting that alone would leave the trap armed, and making lanes > 4 serve more would
    redesign lanes. Production has `LANES` 4 and four `prod` lanes (migration 015), so nothing changes there.
    `LANES` 1–3 stay accepted: below 4 the FEC member kinds, and below 3 `phase.step`/`assert.chunk`, are not served
    by any lane whatever the order (as before). Plan › Architecture › Lanes now says "the highest-numbered free
    lane" and why. Doc comments updated (`acquireLane`, `MAX_LANES`, `laneKinds`).
  - **Tests, each seen red first** (against the old `ORDER BY lane` and `MAX_LANES` 16): shared unit — the SQL
    has `ORDER BY lane DESC …` (was: lowest); shared integration — a new test: lanes 1..4 free with `lanes: 4`
    give 4, 3, 2, 1, then null, and `lanes: 2` on another 4-lane pool gives 2, 1, null with lanes 3–4 untouched
    (red: `expected 1 to be 4`); the fencing/expiry test rewritten highest-first (red: `expected 1 to be 3`); the
    SKIP LOCKED test now locks lane 2 (the one taken first) and expects lane 1, so it still exercises the skip.
    Ingest — `runs.test.ts` *an idle tick on a 4-lane pool takes lane 4, which claims and runs a pending
    phase.step*: a real planner run, the finalizer arms the step, then one `runLaneTick` with `lanes: 4` and
    `handlersForLane: (lane) => registry.handlersForLane(lane)` (red: `{ lane: 1, batches: 0, items: 0 }`; green:
    `{ lane: 4, batches: 1, items: 1 }`, step succeeded, its statement ran). `registry.test.ts` *lanes nest …*:
    `laneKinds(n)` ⊆ `laneKinds(n+1)` for n = 1..MAX_LANES−1, and `handlersForLane(MAX_LANES)` and
    `handlersForLane(env.LANES)` cover every registered kind (red at 4 → 5). `index.test.ts`: `LANES` 5 and 16
    refused (red: accepted), 1 and 4 accepted.
  - **Verified** on a new scratch database (`dw_t15fix3`, set up as CI does: `dw_admin` owner with CREATEROLE
    CREATEDB, extensions, migrations 001–018 as `dw_admin` (a second run all skips), seed, app-role with the CI
    `dw_app` password), dropped afterwards with the `dw_admin`/`dw_app` roles (absent before); `democracy_watch`
    not used. Shared suite **173/173** (was 172: +1), ingest **288/288** (was 286: +1 runs, +1 registry; index
    cases net 0), 0 skipped; `pnpm -r exec tsc --noEmit` clean. Leftovers before the drop: 0 `it.%` items, runs,
    non-`prod` lanes, held lanes, source files, manifests, raw objects, fetch-log rows, Z9 members, congress 900+
    roll calls.
  - **No data repair needed (read from the code).** The stuck item stays valid: nothing expires a pending item
    (`reapExpiredLeases` touches only expired `claimed` leases); the finalizer counts it as open in
    `phaseStatus` (`run_id` = the run, `kind = phase.step`, `natural_key = {run_id}/link`) and reports `waiting`;
    `abandonStaleRuns` acts only 7 days after the run's `started_at` (it started 2026-12-11). Once deployed, the
    next idle tick takes lane 4, whose handlers start with `phase.step`; the step handler finds the run `running`
    in `link` of `congress`, runs `linkVoteTypes` and `succeedMany` in one transaction, and the next */10
    finalizer advances the run to `assert`, whose `assert.chunk` items lane 4 (and 3) also serve.
- **2026-12-11 (14:45–18:10 UTC): Task 15 done — M2a deployed; the first congress run succeeded.** With Daniel's
  go-ahead (steps 1 and 3):
  - **Step 0, admin window for 018.** `cdk diff` showed only the "Operator" ingress rule on 5432; opened the /32;
    migrated as `dw_admin` over verify-full: `Running 018_roll_call_vote_desc.sql`, a second run 0 "Running" lines.
    As `dw_app` over verify-full: `SELECT vote_desc FROM voting.roll_calls LIMIT 0` succeeds; INSERT and UPDATE on
    the column true. Closed the /32: the security group holds exactly the 15 Cloudflare CIDRs, no IPv6, no operator
    rule.
  - **Step 1.** `wrangler.jsonc` → Hyperdrive `623c916bc05c4f71925e54bfaf665d29` (e0d857a; `wrangler types`
    unchanged). Deployed with `--var INGEST_PAUSE:1` (the committed default stays `""`). The first `wrangler deploy`
    uploaded the script (PUT 200) and then failed on a GET of the new Workers API (`10007`, the just-created Worker
    not yet visible there); an immediate redeploy completed (crons, `ingest-admin` workflow). `cf workers get`:
    `subdomain.enabled=false`, `previews_enabled=false` (no fetch handler either). A read-only `stats` through the
    deployed Worker → Hyperdrive → RDS returned an empty queue.
  - **Step 2.** Daniel entered `CONGRESS_API_KEY` and `FEC_API_KEY` (two separate api.data.gov keys, one per
    secret, for separate hourly quotas); `wrangler secret list` shows both; the secret-change version kept
    `INGEST_PAUSE=1`.
  - **Step 3.** `replan congress` → run 045af944 in `members` (4 `legis.file` items); deployed unpaused
    (`INGEST_PAUSE=""`). Crons fired within a minute (not 7–10: the Worker had existed since 14:51).
  - **Three production defects, each fixed through implement → spec review → quality review, CI green, redeployed:**
    1. *House probe 404* (run 045af944 failed 15:10 in `votes`): missing rolls ≥ 1000 are a 92 KB HTML 404 that
       ignores Range; the 4 KB cap refused it. Fix 1d7db1d (non-2xx bodies truncate; `houseProbe` 404 → missing).
    2. *McEachin* (run b617d2d0 failed 15:40, `house/118/1/1` dead): M001200 on 2023 roll 1, outside the 640.
       Fix 7299a6f (`ALSO_KEEP` exception list, `PARSER_VERSION` 2). Recovery as the fix's Results entry says:
       waited for the vote queues to drain (16:19), `replan congress` → run 641618e9, the four legislators items
       re-armed at p2 and wrote 641 people by 16:19:49, `redrive vote.house` at 16:29:43 (the run had already
       reached `votes`; the roll loaded at 16:30:45, before `link`).
    3. *Idle ticks starved lanes 3–4* (run 641618e9 stuck in `link` 16:50–17:53): fix c3c38a7 (`acquireLane`
       highest-first, `MAX_LANES` 4); the pending step ran at 17:53:45, the first tick after the deploy.
  - **Run 641618e9: `succeeded`, phase `done`, 16:19:25–18:10:19 UTC.** All 20 assertions passed, every one
    complete: `legis.members` 641; `legis.committees` 49; `legis.subcommittees` 181; `legis.assignments` 3,915;
    `house.clerk.rolls` 118/1 724, 118/2 517, 119/1 362, 119/2 355; `senate.lis.votes` 118/1 352, 118/2 339,
    119/1 659, 119/2 302; `unmapped_vote_types` equal to those counts in every House and Senate scope (all
    mapped). Queue at the end: `legis.file` 4, `vote.house` 1,958, `vote.senate` 1,652, `phase.step` 1 succeeded;
    dead 0. Per-roll vote rows are the in-item assertion (stored rows = member elements = document totals); every
    roll succeeded, so every roll passed it. The probe found 355 rolls for 119/2 at 16:40; Congress.gov counted
    354 (`house_count_api_behind`, a warning by design).
  - **Throughput.** House: 1,956 rolls in about 16 minutes (15:30–15:46), held to the Clerk bucket. Senate: started
    only when the House drained (every lane lists `vote.house` before `vote.senate`), 1,652 votes 15:46–16:18 at
    about 1/s. Transient Senate failures (`RateLimitTimeoutError` from four lanes sharing the 1/s bucket, and a few
    `HttpError`s) all succeeded on retry; one finalizer pass at 16:40 failed with an `HttpError` in the votes
    enqueue and the next pass (16:50) went through.
  - **RDS (CloudWatch, 14:30–18:15 UTC, 15-minute buckets).** `CPUCreditBalance` 288 throughout (the maximum,
    never drawn down); `CPUUtilization` max 10.3%; `DatabaseConnections` max 10 (the `dw-ingest` origin limit);
    `FreeStorageSpace` 18.30 → 18.10 GB (about 205 MB for members, votes and ops). No host trouble.
  - **Admin-op noise (not fixed yet).** Every `IngestAdmin` invocation is logged as `exception` ("code had hung")
    with an "RPC stub was not disposed" warning although the instance completes with the right output: the known
    Workflows bug for a `step.do` that returns an object (cloudflare/workers-sdk#14959, workerd#6925). Fix: return
    `JSON.stringify(result)` from the step and parse outside (`src/admin.ts`). One `stats` invocation ran 73 s and
    was cancelled at 16:39:56.
  - **Follow-ups.** The admin-op fix above; `vote.senate` could share lanes with `vote.house` instead of waiting
    for it (separate buckets); the plan's Ground truth table should gain the Clerk's 404 for missing rolls ≥ 1000.
    **M2a ships.**
