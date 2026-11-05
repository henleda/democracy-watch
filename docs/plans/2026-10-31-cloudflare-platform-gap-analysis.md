# Democracy Watch on Cloudflare — backend capability gap analysis

**Date:** 2026-10-31 · **Status:** proposal for decision · **Author:** Daniel Henley with Claude
**Revises:** the 2026-09-14 "Static Front, Single Forge" architecture (Fly.io container + Neon Postgres) in
favour of a Cloudflare-maximal platform. Everything in that report about data modelling, vote typing,
editorial safeguards and source acquisition still stands unless this document says otherwise.

## Summary

- **The new thesis enlarges the backend.** "Curated, non-biased metrics for every voter, as deep as they
  want" adds challenger coverage, depth layers down to primary sources, a versioned metric registry,
  symmetry tests, plain-language summaries, Spanish and comparisons. The full catalog is **74 backend
  capabilities** (§2).
- **Cloudflare can run essentially all of them.**

  | Fit | Count | Meaning |
  |---|---|---|
  | 🟢 Native | **17** | A Cloudflare product does it directly |
  | 🔵 Build | **41** | Cloudflare primitives plus our code |
  | 🟠 Constrained | **11** | A limit, beta status or policy shapes the design |
  | 🔴 Off-Cloudflare | **5** | Each has one off-platform piece |

  The five off-platform pieces are ballot-status data, speaker identity for audio, newsletter email, code
  hosting/CI, and an independent dead-man's switch. **None of the 74 is off-platform entirely.** The frontier
  LLM runs at Anthropic but is routed, logged and optionally billed through Cloudflare's AI Gateway (§3).
- **The price is Postgres.** Cloudflare has no Postgres and nothing first-party supports pgvector. Going
  native means D1 for serving, R2 + Basin (Parquet/Iceberg) for the ~35–60M-row-per-cycle contribution data,
  Vectorize for embeddings, and Durable Objects for the global rate limiter. That's a **30–50 hour SQL port**,
  and it supersedes most of the Phase 1 Postgres queue and limiter. PlanetScale Postgres billed through
  Cloudflare is the fallback (§4).
- **The rate-limit problem mostly disappears.** Free government bulk files (GovInfo BILLSTATUS, House Clerk
  and Senate LIS XML, `congress-legislators`, Voteview, FEC bulk ZIPs) need no key and were all verified live
  today. The 60-hour FEC backfill becomes one container pass; the APIs are needed only for daily deltas (§5).
- **D1 lets the database back onto the request path.** It bills per row, not per awake-hour. Combined with
  the new thesis outgrowing Static Assets' 100k-file cap, that makes **vinext ISR on Workers** the rendering
  recommendation over a fully static export. vinext is beta, so there are two fallbacks (§4.5).
- **The domain can move entirely.** Cloudflare Registrar supports `.watch`. Today's DNS has **broken DKIM, no
  SPF and no DMARC**; fix them during the cutover, and *before* any Cloudflare Email Sending onboarding writes
  a `p=reject` DMARC record (§6).
- **Cost is about the same as September's plan** (~$36–60/mo at table stakes with Pro, ~$5.50 mothballed),
  with **four vendors instead of nine** (§7).
- **One decision dominates** (Q1, §9): whether evaluative promise↔vote *verdicts* survive the new thesis, or
  give way to "statements beside votes, no verdict". The recommendation is the latter for launch.

---

## 1. The thesis, restated as backend requirements

> **The informed voter is society's last line of defense.** Many voters are low-information, and the political
> industry exploits that. Democracy Watch exists to give every voter **curated, non-biased metrics**, so each
> can be exactly as informed as they choose to be.

This shifts the product's centre of gravity. The September plan was an *accountability engine* for incumbents,
built around evaluative promise↔vote verdicts. The new thesis makes it a *voter-education instrument*: neutral,
descriptive measures of every candidate on the ballot, with depth on demand. Four requirements follow, and
each one creates backend work that did not exist before.

### 1.1 Depth on demand ("as educated as they want to be")

Every fact appears at four depths, and each depth must link to the one below it:

| Depth | Reader time | What it shows | Backend consequence |
|---|---|---|---|
| **L0 Glance** | 10 sec | Who represents me, who is running, 4–6 headline metrics, each against the chamber median | Address/ZIP → districts → candidates; precomputed metrics with peer context |
| **L1 Brief** | 2 min | Per-issue view: votes on bills in a policy area that passed a chamber; where the money came from | Metrics sliced by CRS policy area; plain-language bill summaries |
| **L2 Record** | 10+ min | Every vote, bill, filing and statement, filterable | Full relational corpus, search, pagination |
| **L3 Source** | open-ended | Primary documents, raw data downloads, methodology and code version for every number | Content-addressed raw archive; versioned metric registry; bulk exports |

The L3 layer is what makes "non-biased" checkable rather than merely claimed. Anyone who doubts a number can
walk it back to the government record it came from.

### 1.2 Neutrality by construction, not by intention

"Non-biased" has to be a property of the system, enforced in code and data, because a solo operator's good
intentions are not auditable. Design rules:

1. **Descriptive, never evaluative by default.** Metrics describe what happened (attendance, party-line
   share, funding mix). No grades, no composite "integrity scores", no leaderboards.
2. **Symmetric computation.** Every metric is computed for every member and candidate by the same code path.
   There are no party-specific rules. Any difference between parties comes from the data alone.
3. **Government taxonomies first.** Use CRS policy areas and legislative subjects (expert-maintained and
   politically neutral) wherever possible. Where we must classify (donor industries), publish the taxonomy and
   every row's classification.
4. **Context, not adjectives.** Show a number beside its chamber, party and state medians. Never call a
   number "high" or "concerning".
5. **Written curation rules.** "Key votes" are selected by a published, mechanical rule (for example: passed
   a chamber, became law, or was a cloture vote), never hand-picked. The full list is always one click away.
6. **AI never authors a fact.** Models may classify, summarise and translate, but every output is labelled,
   traceable to the source text, versioned, and either human-reviewed or sampled with a published error rate.
7. **Disclosed coverage.** A challenger has no voting record; the page says so in the same layout, rather
   than showing a blank that reads as bias.
8. **Same facts for everyone.** Personalisation may filter and order by a user's chosen issues. It never
   changes the numbers.
9. **Versioned methodology.** Every metric definition is versioned. A recomputation creates a new version and
   old values stay retrievable, which makes corrections mechanical.

### 1.3 Coverage symmetry: incumbents *and* challengers

Voters choose between candidates, not between incumbents. The September plan was explicitly
incumbent-centric. Under the new thesis, challenger coverage becomes a first-class requirement, at least for
the metrics that exist for both sides:

- **Funding:** fully symmetric. FEC covers every registered candidate (2,228 active House candidates in the
  September count).
- **Stated positions:** symmetric where sources exist (campaign-site issue pages, Vote Smart PCT if licensed).
- **Voting record:** incumbents only, by definition, and disclosed as such.
- **Ballot status** (who is actually on *my* ballot): **no free national source exists.** This is the largest
  data gap the new thesis creates, and it is a data problem, not an infrastructure one (see §5.3).

### 1.4 Built for low-information voters

- **Plain language.** Generated summaries target roughly a grade-8 reading level, with a lint for loaded
  terms.
- **Mobile-first and low-bandwidth.** Static HTML first; no client-side data fetching on canonical pages.
- **Discoverability.** Search engines and social sharing are how low-information voters arrive, so the site
  needs per-page Open Graph cards and fast static pages.
- **Spanish** as the first additional language: a real reach multiplier for this audience, and new
  translation work.
- **Optional "ask the record" Q&A**, answered only from our own corpus with citations, refusing opinion
  questions. High value for readers who will not navigate tables; also the highest bias risk, so it ships
  last (§2, E7).

### 1.5 Effect on the September "build AND edit" decision

The new thesis does not cancel the promise↔vote work, but it changes how it is framed. The neutral version of
that feature is **statements shown next to votes, without a verdict label** ("show, don't judge"). The
evaluative six-state verdict engine (ALIGNS / CONTRADICTS / …) is the most bias-exposed and legally exposed
component in the plan, and it drove the ~$208/mo media-liability line. **This is decision Q1 in §9.** Nothing
else in this document depends on how it is decided.

---

## 2. The totality of backend services

These are all the backend capabilities the new thesis needs, regardless of platform. **Repo status** is
verified against the code on `recover/phase2-2026-03`; trust it over `docs/ARCHITECTURE.md`.

Legend: ✅ exists and works · 🟡 partial or needs rework · ❌ broken · ⬜ not started · 🆕 new under the 2026-10 thesis

Decisions are numbered Q1–Q8 (§9) so they don't collide with storage IDs D1–D8 or the product named D1.

### A. Acquisition: getting the public record

| ID | Capability | Primary source | Repo status |
|---|---|---|---|
| A1 | Members, terms, ID crosswalk (bioguide↔FEC↔LIS↔ICPSR) | `unitedstates/congress-legislators` (bulk JSON) + Congress.gov deltas | 🟡 Congress.gov only (`ingestion/congress/members.ts`) |
| A2 | Bills, actions, cosponsors, CRS summaries, subjects | GovInfo **BILLSTATUS bulk XML** + Congress.gov deltas | 🟡 API only (`congress/bills.ts`) |
| A3 | Roll-call votes, both chambers | House Clerk XML, Senate LIS XML | ✅ (`house-clerk.ts`, `senate-clerk.ts`); the two data-loss bugs are fixed |
| A4 | Bill text | GovInfo BILLS collection | ⬜ 🆕 (needed for plain-language summaries) |
| A5 | Campaign finance: candidates, committees, linkages, itemized receipts, PAC→candidate, outside spending | **FEC bulk files** + OpenFEC deltas | 🟡 API client + contributions; schema mismatch in migration 005 |
| A6 | Candidates incl. challengers; election calendar; ballot status | FEC candidate master; FEC election dates; **ballot status: no free source** | ⬜ 🆕 |
| A7 | Lobbying registrations and reports | Senate LDA API (~1 req/s) | ⬜ |
| A8 | Personal financial disclosures and stock trades | House Clerk FD (ZIP index + PDFs), Senate eFD | ⬜ (designed in `domains/PERSONAL_FINANCE_PIPELINE.md`) |
| A9 | Geography: ZIP/address → districts | Census ZCTA↔CD relationship files, Census Geocoder; Cicero (paid fallback) | ✅ (`geo/zip-districts.ts`, Cicero + Google Civic clients) |
| A10 | Stated positions: campaign issue pages, floor statements, press releases | Campaign sites (often JS-rendered), GovInfo CREC bulk, member RSS; Vote Smart PCT (paid, pending) | ⬜ |
| A11 | Audio/video statements | Internet Archive (gated on research access) | ⬜ (Phase 6) |
| A12 | Academic reference measures | Voteview (DW-NOMINATE, all roll calls), Lugar Center Bipartisan Index, Center for Effective Lawmaking | ⬜ 🆕 |
| A13 | Party platforms | DNC/RNC platform documents (manual curation) | ⬜ (schema planned, never built) |

### B. Processing and enrichment

| ID | Capability | Repo status |
|---|---|---|
| B1 | Parse and normalise XML/CSV/JSON/PDF; validate with row-count assertions | 🟡 XML/JSON yes; no assertions; no PDF |
| B2 | Entity resolution: member IDs, committee↔candidate, employer-name normalisation | 🟡 `fec/crosswalk.ts`, `classifier/normalize.ts` |
| B3 | Vote typing: a lookup table for substantive vs procedural and polarity; unmapped values fail the build | ⬜ (designed in September) |
| B4 | Donor industry classification: rules → cache → LLM | 🟡 exists, on Bedrock Claude 3 Haiku (gone with AWS) |
| B5 | Plain-language bill summaries (from CRS summary and text; labelled; reviewed) | ⬜ 🆕 |
| B6 | Embeddings for bills and statements (1024-dim) | 🟡 Bedrock Titan client; `bill_embeddings` has **zero writers** |
| B7 | Statement extraction and CRS policy-area coding (structured LLM output) | ⬜ |
| B8 | Statement↔vote linking (retrieval); the verdict engine only if Q1 keeps it | 🟡 `match-promises.ts`, needs the September redesign |
| B9 | Translation (Spanish) of summaries and UI | ⬜ 🆕 |
| B10 | PDF text and OCR for disclosures | ⬜ |
| B11 | Speech-to-text and diarization (Phase 6) | ⬜ |

### C. Metrics: the product core under the new thesis

| ID | Capability | Repo status |
|---|---|---|
| C1 | Voting-record metrics: attendance, party-unity share, votes against party majority | 🟡 `rankings-service.ts` (partial) |
| C2 | Legislative activity: sponsored / advanced / passed / enacted; bipartisan cosponsorship | ⬜ 🆕 |
| C3 | Funding metrics: source mix, small-dollar share, in-state share, top industries and employers, outside spending for/against | 🟡 `aggregate-finance.ts` |
| C4 | Lobbying context: lobbying activity on bills a member voted on | ⬜ |
| C5 | Personal-finance metrics: asset ranges, trades, late filings | ⬜ |
| C6 | Ideology placement (imported DW-NOMINATE, presented neutrally) | ⬜ 🆕 |
| C7 | Every metric sliced by CRS policy area | ⬜ 🆕 |
| C8 | Peer context: percentile within chamber, party and state | 🟡 rankings |
| C9 | **Metric registry:** versioned definitions, recompute → new version, history kept | ⬜ 🆕 (critical for neutrality) |
| C10 | **Symmetry tests:** CI checks that every metric runs one code path for all members, plus vote-type table coverage | ⬜ 🆕 |
| C11 | Freshness: per-source last-updated time, shown on every page | 🟡 `public.sync_metadata` |

### D. Storage

| ID | Capability | Shape and scale |
|---|---|---|
| D1 | Serving store: members, bills, votes, metrics, aggregates | Relational, low GB. ~700k individual votes per Congress |
| D2 | Raw and provenance archive: every fetched file, content-addressed | Object storage, 10s–100s of GB over time |
| D3 | Analytical store: itemized contributions | **Columnar, ~35M rows for the 2026 cycle so far, ~60M for 2024** (measured below) |
| D4 | Vector index: bills and statements | ~100k–1M vectors, 1024-dim |
| D5 | Full-text index: bills, members, statements | Text search over D1-scale data |
| D6 | Operational state: work queue, rate-limit buckets, job ledger | Small; strongly consistent |
| D7 | User data: accounts, follows, alert rules | Small; PII, so minimise it |
| D8 | Backup, point-in-time recovery, export, tested restore | The project has already lost every row once |

### E. Serving

| ID | Capability | Repo status |
|---|---|---|
| E1 | Canonical pages: member, bill, vote, district, candidate | 🟡 Next 14 on Vercel, SSR, currently 500ing |
| E2 | ZIP/address → my representatives and my candidates | 🟡 representatives only |
| E3 | Search: full-text plus semantic | 🟡 Postgres FTS on summaries |
| E4 | Public read API and bulk downloads (open data) | 🟡 internal API; no downloads 🆕 |
| E5 | Side-by-side candidate comparison | ⬜ 🆕 |
| E6 | Share cards (Open Graph images) per member and metric | ⬜ 🆕 |
| E7 | "Ask the record": grounded Q&A with citations | ⬜ 🆕 (last; highest bias risk) |

### F. Users and engagement

| ID | Capability | Repo status |
|---|---|---|
| F1 | Optional accounts (passwordless) | ⬜ (`users` schema planned only) |
| F2 | Follow members and issues; alert rules | ⬜ |
| F3 | Notification fan-out: per-vote alerts, weekly digest by email | ⬜ |
| F4 | Bot protection on forms | ⬜ |
| F5 | Privacy-preserving usage analytics (no third-party trackers; that is itself a neutrality signal) | ⬜ |
| F6 | Public "report an error" intake feeding corrections | ⬜ |

### G. Editorial and trust operations

| ID | Capability | Repo status |
|---|---|---|
| G1 | Curation console: approve summaries, review AI output, manage key-vote rules | ⬜ |
| G2 | Review queue: nothing evaluative or AI-authored publishes without its gate | ⬜ |
| G3 | Corrections log; prior versions kept at stable URLs | ⬜ |
| G4 | Methodology pages generated from the metric registry (C9) | ⬜ |
| G5 | Pre-publication notice workflow (**only if Q1 keeps verdicts**) | ⬜ |
| G6 | Audit trail of editorial actions | ⬜ |

### H. Platform operations

| ID | Capability | Repo status |
|---|---|---|
| H1 | Registrar, DNS, TLS | Squarespace registrar and DNS, Vercel (see §6) |
| H2 | CDN, WAF, DDoS, bot control | Vercel defaults |
| H3 | Orchestration: schedules, queues, durable multi-step jobs, retries | ✅ `ops.work_items` (Postgres; hardened by adversarial review) |
| H4 | Global rate limiting per API key | ✅ `ops.rate_limit_buckets` (Postgres token bucket) |
| H5 | Heavy batch compute: multi-GB files, columnar aggregation, OCR, later ffmpeg | ⬜ (was "the forge" on Fly) |
| H6 | Secrets | `.env.local` only |
| H7 | CI/CD and preview environments | ⬜ **no CI has ever run** |
| H8 | Observability: logs, traces, one dead-man check per job kind, alerting | ⬜ |
| H9 | Cost guardrails: budget alerts, usage caps | ⬜ |
| H10 | Backup, restore and teardown drills | ⬜ |
| H11 | Email deliverability (SPF/DKIM/DMARC) | ❌ broken today (§6) |
| H12 | LLM gateway: logging, caching, spend caps, provider fallback | ⬜ |

---

## 3. What Cloudflare can deliver: the mapping and the diff

Facts below were verified against live Cloudflare docs and the changelog on 2026-10-31. Limits change often,
so re-check any number before building against it.

**Fit legend**
- 🟢 **Native.** A Cloudflare product does this directly.
- 🔵 **Build.** Runs on Cloudflare primitives with our code. This is the normal case.
- 🟠 **Constrained.** Runs on Cloudflare, but a limit, beta status or policy shapes the design (§3.2).
- 🔴 **Off-Cloudflare.** Cannot or should not run on Cloudflare, each with a named remedy (§3.3).

Government and third-party *data sources* are external by definition. The rows below rate where the
*work* runs, not where the data originates.

### 3.1 Capability-by-capability

#### A. Acquisition

| ID | Cloudflare product(s) | Fit | Notes |
|---|---|---|---|
| A1 | Queue-consumer Worker → D1; raw file → R2 | 🔵 Build | One JSON file plus daily deltas |
| A2 | Queue-consumer Workers (fan-out per BILLSTATUS file) → D1 + R2 | 🔵 Build | ~15k files per Congress; the politeness budget is held by the rate-limiter DO |
| A3 | Queue-consumer Workers → D1 + R2 | 🔵 Build | Existing parsers port as-is: plain `fetch` plus an XML parser |
| A4 | Queue-consumer Workers → R2 | 🔵 Build | Text stays in R2; D1 keeps a pointer and hash |
| A5 | **Container** (standard-2/3) + DuckDB for bulk ZIPs; Workers for API deltas | 🟠 Constrained | 6.45 GB of text can't pass through a 128 MB isolate; containers restart irregularly, so checkpoint per `by_date/` file |
| A6 | Workers on FEC bulk (`cn`, `ccl`) | 🔴 Off-CF *(ballot status only)* | Candidate lists are 🔵. **Ballot qualification has no free national source** (§5.3) |
| A7 | Queue-consumer Workers + rate-limiter DO (1 req/s bucket) | 🔵 Build | Slow by design; runs continuously in the background |
| A8 | Workers for the House FD ZIP index; **Container** for PDF/OCR | 🟠 Constrained | Senate eFD requires accepting terms in a browser session (Browser Run), so check its terms of use first |
| A9 | D1 table (Census ZCTA↔CD) + Worker | 🔵 Build | ZIP-level entirely on Cloudflare. *Address*-level needs the Census Geocoder (external, free) |
| A10 | **Browser Run `/crawl`** for campaign sites; Workers for GovInfo CREC bulk | 🟠 Constrained | `/crawl` is **open beta**; obeys robots.txt and does not bypass CAPTCHAs; up to 100k pages per job; $0.09/browser-hour after 10 free hours |
| A11 | **Container** (ffmpeg) → Workers AI **Deepgram nova-3** | 🟠 Constrained | Phase 6, gated on the Internet Archive answer. Speaker *identity* is off-Cloudflare (B11) |
| A12 | Worker → D1 (Voteview CSV and similar) | 🔵 Build | Check each dataset's licence before republishing |
| A13 | Editorial console (G1) → D1 | 🔵 Build | Manual curation |

#### B. Processing and enrichment

| ID | Cloudflare product(s) | Fit | Notes |
|---|---|---|---|
| B1 | Workers (XML/JSON/CSV); Container (PDF) | 🔵 Build | Row-count assertions run as Workflow steps that fail the run |
| B2 | Workers + D1 | 🔵 Build | |
| B3 | D1 lookup table + CI check | 🔵 Build | An unmapped `vote_question` fails the build, as September specified |
| B4 | Rules and cache in D1 → **AI Gateway** → Claude Haiku 5.5 (or Workers AI **Clef**) | 🔵 Build | The current code calls `claude-3-haiku-20240307` on Bedrock, **retired 2026-04-20**, so this swap is needed regardless. Clef returns a probability per allowed label, a natural fit for confidence-gated taxonomy classification, but it launched 2026-10-01: evaluate it before trusting it |
| B5 | Workflow → AI Gateway → Claude; review in G1/G2 | 🔵 Build | Grade-8 target, loaded-term lint, "AI-generated from the CRS summary" label |
| B6 | **Workers AI `qwen3-embedding-0.6b`** → Vectorize | 🟢 Native | 1,024 dims (matches the existing `VECTOR(1024)` schema), 8,192-token input, $0.012/M tokens. Replaces both Bedrock Titan and September's voyage-4 |
| B7 | Workers AI **Clairic** (typed extraction with source spans), or Claude structured outputs via AI Gateway | 🔵 Build | Clairic's source spans map directly onto L3 provenance. It launched 2026-10-19, so run it against the gold set |
| B8 | Vectorize (metadata-filtered) → D1 → LLM adjudication via AI Gateway | 🔵 Build | Two-step retrieval (§4.2) |
| B9 | AI Gateway → Claude | 🔵 Build | Human review on a sample; publish the sampled error rate |
| B10 | **Container** (ocrmypdf/tesseract), or Claude PDF input via AI Gateway | 🟠 Constrained | Native binaries need the container tier |
| B11 | Workers AI **Deepgram nova-3** ($0.0052/audio-min, diarization) | 🔴 Off-CF *(speaker identity)* | Transcription and diarization are 🟢. Naming the speaker (voiceprints) isn't available on Cloudflare: the container instance types are CPU-only and Workers AI has no speaker-ID model. **Whisper stays banned** from published paths |

#### C. Metrics

| ID | Cloudflare product(s) | Fit | Notes |
|---|---|---|---|
| C1 | D1 SQL in Workflow steps | 🔵 Build | One query per Congress per metric, each under the 30 s cap |
| C2 | D1 SQL | 🔵 Build | |
| C3 | DuckDB in the FEC Container run → aggregates in D1 | 🔵 Build | Raw rows never enter D1 |
| C4 | D1 join of LDA filings to bills | 🔵 Build | |
| C5 | D1 | 🔵 Build | |
| C6 | D1 (imported) | 🔵 Build | Presented as a position on an axis, never as good or bad |
| C7 | D1 (`policy_area` on every fact) | 🔵 Build | |
| C8 | D1 window functions | 🔵 Build | |
| C9 | D1 `metric_definitions` + `metric_values(version)` | 🔵 Build | |
| C10 | Tests in CI | 🔵 Build | CI runs on GitHub Actions (H7) |
| C11 | D1 `source_freshness`, rendered on every page | 🔵 Build | |

#### D. Storage

| ID | Cloudflare product(s) | Fit | Notes |
|---|---|---|---|
| D1 | **D1** | 🟠 Constrained | 10 GB hard cap per database; single-threaded; 30 s per query; 50 MB per result (§4.2) |
| D2 | **R2** | 🟢 Native | $0.015/GB-month, zero egress |
| D3 | **R2 + Basin Catalog / Basin SQL** (Iceberg/Parquet) | 🟢 Native | Basin went GA 2026-10-01. Basin SQL supports JOINs and window functions at $2.50/TB scanned |
| D4 | **Vectorize** | 🟢 Native | 20M vectors/index, 1,536 max dims, metadata filters |
| D5 | **D1 FTS5** (trigram tokenizer for fuzzy names) | 🟢 Native | |
| D6 | **Queues + Workflows + Durable Objects**; D1 `ops_job_ledger` for queryable status | 🔵 Build | Keeps the "table is the checkpoint" property of `work_items` |
| D7 | **D1**, separate database | 🟢 Native | |
| D8 | **D1 Time Travel** (30 days) + nightly export to R2 | 🟢 Native | Plus a quarterly restore drill (H10) |

#### E. Serving

| ID | Cloudflare product(s) | Fit | Notes |
|---|---|---|---|
| E1 | **Workers + vinext (ISR) + D1**, small static hot set | 🟠 Constrained | vinext is **beta** and Next-16-only. A full static export hits the 100k-file cap (§4.5) |
| E2 | Worker + D1 (ZCTA) | 🔵 Build | Address-level uses the external Census Geocoder (see A9) |
| E3 | D1 FTS5 + Vectorize hybrid, or **AI Search** over the R2 corpus | 🔵 Build | |
| E4 | Workers (read API) + **R2 public bucket** at `data.democracy.watch` | 🟢 Native | Zero egress makes open data free to offer |
| E5 | Worker + D1 | 🔵 Build | |
| E6 | Worker-generated images (Satori/resvg WASM) cached at the edge, or **Browser Run** `/screenshot` | 🔵 Build | |
| E7 | **AI Search** (R2 source) or Vectorize + AI Gateway | 🟠 Constrained | AI Search went GA 2026-10-01, **billing starts 2026-11-01**. It can crawl only domains on our own account, which suits a corpus that must be ours alone |

#### F. Users and engagement

| ID | Cloudflare product(s) | Fit | Notes |
|---|---|---|---|
| F1 | Magic-link login: Email Service + signed session cookie + D1 | 🟠 Constrained | **No first-party consumer auth product exists** (Access is for staff). Cloudflare's docs show a magic-link example. Own ~200 lines, or use a library on D1 |
| F2 | D1 | 🔵 Build | |
| F3 | Per-vote alerts: **Email Service** (Queue fan-out) · weekly digest: **external** | 🔴 Off-CF *(digest only)* | Email Service is **public beta**, transactional only, 3,000/month included then $0.35/1,000, with an unpublished starting daily quota. Its FAQ answers "No" to marketing email, so a digest needs an external ESP |
| F4 | **Turnstile** | 🟢 Native | Free |
| F5 | **Web Analytics** (no cookies or localStorage) + **Workers Analytics Engine** for product events | 🟢 Native | Cookieless analytics is itself a neutrality and trust signal |
| F6 | Worker + Turnstile + D1 → G2 queue | 🔵 Build | |

#### G. Editorial and trust operations

| ID | Cloudflare product(s) | Fit | Notes |
|---|---|---|---|
| G1 | Worker app behind **Cloudflare Access** (Google Workspace as IdP) | 🟢 Native | Free under 50 users. Also closes the 38 unauthenticated API methods September found |
| G2 | D1 + **Workflows `waitForEvent`** | 🔵 Build | Human-in-the-loop is a first-class Workflows pattern |
| G3 | D1 versions + R2 page snapshots | 🔵 Build | |
| G4 | Generated from C9 | 🔵 Build | |
| G5 | **Workflows** (`step.sleep` for the 7-business-day window, `waitForEvent` for replies) + Email Service | 🔵 Build | A durable timer that survives deploys is exactly what this workflow needs. **Only if Q1 keeps verdicts** |
| G6 | D1 append-only + the Access identity header | 🔵 Build | |

#### H. Platform operations

| ID | Cloudflare product(s) | Fit | Notes |
|---|---|---|---|
| H1 | **Registrar + DNS + Universal SSL** | 🟢 Native | `.watch` **is supported** by Cloudflare Registrar (§6.2) |
| H2 | **CDN, WAF, DDoS, Bot Fight Mode** | 🟢 Native | Free plan, then Pro ($25/mo monthly) at launch for the managed WAF ruleset |
| H3 | **Cron Triggers + Workflows + Queues** | 🟢 Native | 250 crons on Paid; Workflows 10k–25k steps and 1 GB state per instance |
| H4 | **Durable Object** token bucket | 🔵 Build | Not the Rate Limiting binding, which is per-location and approximate |
| H5 | **Containers** | 🟠 Constrained | GA 2026-04-13. Up to 4 vCPU / 12 GiB / 20 GB disk per instance; CPU-only; irregular host restarts (SIGTERM, 15 min grace); 1–3 s cold start |
| H6 | **Workers secrets**; Secrets Store (beta) for shared keys | 🟢 Native | Replaces `.env.local` and September's "Fly secrets" |
| H7 | Deploys: **Workers Builds / Previews**; tests: GitHub Actions + Miniflare | 🔴 Off-CF *(code and CI)* | Code hosting and the CI runner stay on GitHub. Workers Builds caps builds at 20 minutes |
| H8 | **Workers Logs + Traces, Tail Workers, Analytics Engine**; dead-man checks **external** | 🔴 Off-CF *(dead-man only)* | A monitor on the same platform it monitors goes silent in the same outage. Keep healthchecks.io (free), one check per job kind |
| H9 | Billing notifications; AI Gateway rate limits as a spend brake; Containers `max_instances` | 🟠 Constrained | No single hard account-wide spend cap found; verify which products support usage alerts |
| H10 | D1 Time Travel + export + a written drill | 🔵 Build | |
| H11 | DNS records (SPF, DKIM, DMARC) | 🟢 Native | Currently broken (§6) |
| H12 | **AI Gateway** (logs, cache, rate limits, BYOK or unified billing) | 🟢 Native | Also reachable as `env.AI.run("anthropic/…")` since 2026-08-07 |

### 3.2 The constrained rows, and the design response to each

| Constraint | Affects | Response |
|---|---|---|
| D1: 10 GB per DB (permanent), single writer, 30 s query, 50 MB result | D1, C* | Keep raw itemized rows out of D1 (R2 + Parquet); separate the users DB; batch writes; one query per Congress per metric |
| Container hosts restart irregularly | A5, A8, B10, H5 | Every container job is resumable from a checkpoint in R2 or D1; Workflows owns the retry |
| vinext is beta; Static Assets caps at 100k files | E1 | Spike first; fall back to OpenNext (supports Next ≥16.4.1); static export as the last resort (§4.5) |
| Browser Run `/crawl` is open beta | A10 | Campaign crawling is Phase 4+. Re-check status then; robots.txt compliance is a feature, not a bug |
| Email Service is beta, transactional only, quota unpublished | F1, F3 | Alerts and magic links only; send from `notify.democracy.watch` to isolate reputation from Workspace mail |
| No consumer auth product | F1 | Passwordless magic links; store an email and nothing else |
| AI Search billing starts 2026-11-01 | E7 | Last feature anyway; price it when building |
| AI Gateway unified billing: 200 req/min per gateway; Anthropic Message Batches pass-through undocumented | B4, B5, B7, B9 | Use **BYOK** (exempt from the cap). Batches would halve a ~$8 job, which isn't worth a second code path, so test pass-through once and move on |
| No account-wide hard spend cap found | H9 | Per-product brakes: AI Gateway rate limits, Containers `max_instances`, Queues consumer concurrency |

### 3.3 The diff: what Cloudflare cannot deliver

1. **Ballot-qualification data (A6).** A data gap, not an infrastructure one. Options: license Ballotpedia,
   build per-state Secretary of State scrapers (about 50 formats), or launch with "FEC-registered candidates"
   plus an explicit disclosure. **Decision Q6.**
2. **Speaker identity for audio (B11).** Phase 6 only. Use external pyannoteAI (September's choice) or skip
   speaker naming and rely on chyron OCR plus human confirmation.
3. **Weekly digest / newsletter email (F3).** Cloudflare's own policy forbids it. Use a small external ESP,
   or drop the digest and keep alerts only. **Decision Q7.**
4. **Code hosting and the CI runner (H7).** GitHub stays. Cloudflare's "Artifacts" (Git-compatible storage) is
   closed beta and isn't a GitHub replacement.
5. **The dead-man's switch (H8).** Off-platform *by design*. healthchecks.io, free.
6. **Address-level geocoding (A9/E2).** The Census Geocoder (free, government). ZIP-level lookups stay
   entirely on Cloudflare.
7. **The frontier LLM itself.** Claude runs on Anthropic's infrastructure but is **routed, logged, cached and
   optionally billed through Cloudflare** (AI Gateway). Cloudflare's own models (Clef, Clairic, Qwen, Gemma)
   are the fully on-platform alternative and should compete on the gold set (**Decision Q4**).
8. **Mailbox hosting.** Google Workspace stays. Not backend; listed for completeness (**Q5**).

Everything else, including storage, compute, orchestration, AI routing, search, auth gating, DNS, registrar,
CDN and security, **runs on Cloudflare.**

---

## 4. The data tier: the hard part of going Cloudflare-native

### 4.1 The fact that drives everything

**Cloudflare has no first-party PostgreSQL, and nothing first-party supports pgvector** (product index and the
full 2024–2026 changelog checked 2026-10-31). The nearest option is **PlanetScale Postgres**, which you can
create from the Cloudflare dashboard and which is billed on the Cloudflare invoice (since 2026-06-18) and
reached through Hyperdrive. It supports pgvector, but PlanetScale runs it on its own infrastructure, with
PlanetScale support.

So "as much as possible on Cloudflare" means **replacing Postgres with Cloudflare's split storage
primitives**: relational in D1, vectors in Vectorize, bulk analytics on R2 and Basin, and coordination in
Durable Objects. This is the largest single cost of the migration, and it's an honest trade-off, not a
free win.

### 4.2 Option A, Cloudflare-native (recommended)

| Store | Product | Holds | Size / limit check |
|---|---|---|---|
| `dw-core` | **D1** | Members, bills, actions, cosponsors, votes, roll calls, metric values (versioned), finance *aggregates*, curation state, job ledger | Est. 1–3 GB at 113th+ Congress depth, against **a hard 10 GB cap per database** (Cloudflare says it "cannot be further increased"). Single-threaded per DB; 30 s per query; 50 MB per result from 2026-11-04 |
| `dw-users` | **D1** (separate) | Accounts, follows, alert rules | Tiny. Kept separate from day one for PII isolation, its own retention policy and a smaller blast radius |
| `dw-raw` | **R2** | Every fetched source file, content-addressed by sha256: the provenance archive (L3) | $0.015/GB-mo, **zero egress**, so re-parsing the whole corpus when a rubric changes costs nothing |
| `dw-lake` | **R2 + Basin Catalog** (Iceberg/Parquet) | Itemized contributions (~35–60M rows/cycle), vote-history snapshots, public bulk downloads | Queried by DuckDB inside a Container (batch) and by **Basin SQL** ($2.50/TB scanned; JOINs and window functions; read-only) for ad hoc and researcher queries |
| `dw-bills`, `dw-statements` | **Vectorize** | 1024-dim embeddings, with metadata `congress`, `chamber`, `policy_area`, `member_id` for filtering | 20M vectors/index and 1,536 max dims. Fits easily |
| Search | **D1 FTS5** | Full-text over bills, members, statements; FTS5 trigram tokenizer replaces `pg_trgm` | Same DB as the rows it indexes |
| Rate limiter | **Durable Object** (one per API key or host) | Token buckets: Congress.gov, FEC, LDA, plus politeness budgets for bulk hosts | Single-threaded per object, so it is a **strongly consistent global** bucket. The Workers Rate Limiting binding is per-location and approximate, so it does *not* work for this |
| Backups | **D1 Time Travel** (30-day point-in-time restore) + nightly `d1 export` → R2 | Covers D8, the requirement the project failed once already | Restore drill each quarter, recorded in the runbook |

**Why A over B:**

1. **It's what was asked for:** compute, data and bill on Cloudflare.
2. **It removes September's central constraint.** "The database is never on the request path" existed
   because Neon bills awake-hours, so crawlers set the bill. D1 bills per row read, with 25B rows/month
   included in the $5 plan and no idle compute. A crawler walking 35,000 pages at ~1,000 rows each reads
   35M rows, about 0.14% of the allowance. **The database can sit on the request path again**, which reopens
   on-demand rendering (§4.5).
3. **Bindings replace connection strings.** No pooling, no TLS configuration, no credentials in env vars.
   That removes a whole bug class, including the TLS-verification-disabled defect found in September.
4. **Point-in-time restore is built in**, rather than depending on a vendor plan tier.

**What A costs (be clear-eyed):**

- **A SQL dialect port.** The current SQL uses these Postgres-isms, counted across `packages/`:

  | Construct | Count | SQLite/D1 equivalent |
  |---|---|---|
  | `ON CONFLICT … DO UPDATE` | 30 | Same syntax ✔ |
  | `RETURNING` | 25 | Same ✔ |
  | `INTERVAL` arithmetic | 18 | `datetime(x, '+N days')` |
  | `::numeric` / `::text` / `::int` casts | ~37 | `CAST()` or drop; store money as integer cents |
  | `gen_random_uuid()` | 12 | `crypto.randomUUID()` in the Worker |
  | `FILTER (WHERE …)` | 7 | Same ✔ (SQLite ≥ 3.30) |
  | `FOR UPDATE SKIP LOCKED` | 6 | **Gone.** The queue moves to Queues/Workflows |
  | `ILIKE` | 6 | `LIKE` (ASCII case-insensitive) or `COLLATE NOCASE` |
  | `JSONB`, `TEXT[]`, `UNNEST`, `ANY($n)` | ~10 | JSON text + `json_each()` |
  | `VECTOR(1024)` + HNSW | 3 | Vectorize (a separate call, not a column) |
  | `to_tsvector` + GIN, `pg_trgm` | 3 | FTS5 virtual tables |
  | Schemas (`members.`, `voting.`, …) | 8 schemas | One DB with prefixed table names (`voting_votes`). D1 has no `ATTACH`, so cross-database joins aren't possible |

  This lands on top of work already planned: September kept 8 migrations verbatim, redesigned 5, and
  rewrote `005_finance` from scratch. **Estimate: 30–50 hours**, mostly mechanical, and CI-testable locally
  because Miniflare runs real SQLite.
- **The Phase 1 foundation commit (`398f90f`) is mostly superseded.** The Postgres `work_items` queue and
  the Postgres token bucket become Queues/Workflows and a Durable Object. The *design* carries over
  (natural-key idempotence, max attempts, dead state, one budget per key). `fetchWithRetry` survives
  unchanged. That's a sunk cost of roughly 1,200 lines, and it should be named, not hidden.
- **No vector+SQL join in one query.** Retrieval becomes two steps: Vectorize with metadata filters, then
  D1 by ID. The September three-gate retrieval design (policy-area pre-filter → hybrid → rerank) maps onto
  this naturally, since the policy-area gate becomes a Vectorize metadata filter.
- **Single writer per D1 database.** Ingestion must batch writes (`db.batch()`, ≤100 bound params per
  statement) and avoid parallel writers to the same DB. Fine at this volume; fatal if ignored.
- **More primitives to hold in your head.** September rejected "seven Cloudflare primitives with seven limit
  tables" on solo-operability grounds. That concern is real and doesn't vanish. It's mitigated by
  `wrangler dev`/Miniflare running D1, R2, Queues, Durable Objects and Workflows locally (much closer to
  `docker compose up` than it was), and by keeping the primitive count to what §3 actually needs.

### 4.3 Option B, PlanetScale Postgres via Hyperdrive (the fallback)

Keeps the existing SQL, pgvector and the `work_items` queue almost unchanged: a connection-string swap plus
Hyperdrive. It sits on the Cloudflare invoice. **But it isn't Cloudflare infrastructure:** PlanetScale bills
daily from creation whether used or not, Hyperdrive caps queries at 60 s and pools in transaction mode (no
advisory locks or session state; `work_items` doesn't need them), and you take on a second vendor's support
path. The entry price is about $5/mo single-node, $15 HA, plus storage (pricing from a summary, not
primary docs; verify).

**Use B if** the D1 port stalls past ~50 hours, or if a metric needs Postgres-only analytics that DuckDB on
R2 can't cover. Either way, the data model (natural keys, versioned metrics, the vote-type table) is the
checkpoint, not the engine.

### 4.4 Where each kind of computation runs

| Work | Runs in | Why there |
|---|---|---|
| Fetch + parse XML/JSON (bills, votes, members) | **Queue consumer Workers**, gated by the rate-limiter DO | Small files, I/O-bound; 30 s–5 min CPU and 10,000+ subrequests per invocation are plenty |
| Nightly pipeline: ingest → derive → metrics → export → deploy | **Workflows** (one instance per night; 10k–25k steps, 1 GB state, per-step retries) | A durable, resumable sequence is exactly what Workflows is for |
| FEC bulk ZIPs (multi-GB) → filter → Parquet → aggregates | **Container** (standard-2/3) + DuckDB, triggered by a Workflow step | 128 MB isolates can't hold this. Container hosts restart "on an irregular cadence" (SIGTERM, 15 min grace), so **checkpoint per `by_date/` file**. The ZIP ships those splits, which make natural resume units |
| Vote- and bill-derived metrics (C1, C2, C7, C8) | **D1 SQL**, one query per Congress per metric, from a Workflow step | Low millions of rows; each query stays well under the 30 s limit |
| Finance metrics (C3) | **DuckDB in the same Container run** | Raw rows never enter D1 |
| PDF/OCR for disclosures (B10), later ffmpeg (B11) | **Container** | Native binaries |
| LLM classification, extraction, summaries, translation | Workflow steps calling **AI Gateway** (§3) | Batch-friendly; spend caps and logs in one place |
| Embeddings | Workflow step → Workers AI → Vectorize upsert (1,000/batch) | All bindings, no egress |

### 4.5 Rendering: why "fully static" stops being the right answer

September chose a fully static export of ~35,000 pages because Neon made the database expensive to wake.
With D1 that reason is gone, and two new facts argue against a pure static export:

- **Static Assets is capped at 100,000 files per version on Workers Paid** (20,000 on Free). App Router export
  writes roughly two files per page (`.html` plus an RSC `.txt`), so today's ~35k pages is already ~70–80k
  files. **Adding ~2,500 challenger pages, 435 district pages and a Spanish edition takes it past 100k.** The
  new thesis outgrows the static ceiling.
- **Workers Builds times out at 20 minutes.** A 35k-page nightly build would have to run on GitHub Actions
  and pull a data snapshot out of D1 through the REST API, adding moving parts for no benefit.

**Recommended: vinext with ISR on Workers, reading D1 through a binding.**

- Canonical pages render on first request, are cached, and revalidate stale-while-revalidate.
- The nightly Workflow ends by **purging and re-warming the sitemap**, so readers and crawlers hit the cache.
- A small hot set (home, ~540 member pages, states) is prerendered with `generateStaticParams`.
- **Budget check:** Workers Paid includes 10M requests and 30M CPU-ms per month. Even 5M page views at a 90%
  cache-hit rate means about 500k renders. The **pause property survives**: with nothing running, the site
  still serves from cache plus D1 for the $5/month plan minimum.

**Risks and fallbacks:**

- **vinext is beta** (1.4.0, released 2026-10-28) and targets **Next 16 only**, covering about 94% of the API.
  Gaps include Cache Components/PPR and native modules such as `sharp`.
- **Fallback 1:** OpenNext (`@opennextjs/cloudflare`, supports Next ≥16.4.1). Cloudflare now positions it for
  maintaining existing apps, but it is mature.
- **Fallback 2:** a static export. The current page count still fits under the 100k cap.
- **The Next 14 → 16 upgrade is a prerequisite on every path.**
- **Skip September's "upgrade on Vercel first" step.** vinext reimplements Next.js, so Vercel's behaviour
  doesn't predict it. Isolate the variable on a scratch `workers.dev` deploy instead, which is also where
  September's cold-start measurement now happens.

---

## 5. Ingestion without the bulk API service

Elevated government API access was not granted, so the APIs stay at their defaults: **Congress.gov 5,000 req/hr,
OpenFEC 1,000 req/hr, Senate LDA about 1 req/s.** That's acceptable, and less limiting than it looks: almost
everything the backfill needs is published as **free bulk files that need no API key and have no published
rate limit.**

### 5.1 The free bulk sources

All of the following were verified live on 2026-10-31:

| Data | Bulk source (no key) | Verified | API used only for |
|---|---|---|---|
| Members and ID crosswalk | `unitedstates.github.io/congress-legislators/legislators-current.json` (+ historical) | 200, 1.47 MB | Daily deltas (new members, vacancies) |
| Bills, actions, cosponsors, CRS summaries, subjects | `govinfo.gov/bulkdata/BILLSTATUS/{congress}/{type}` (XML; JSON listings) | 200; files modified Jul 2026 | Same-day status changes |
| House roll calls | `clerk.house.gov/evs/{year}/roll{NNN}.xml` | 200 (GET; HEAD returns 405) | none |
| Senate roll calls | `senate.gov/legislative/LIS/roll_call_votes/vote{congress}{session}/vote_{c}_{s}_{NNNNN}.xml` | 200 | none |
| All roll calls plus DW-NOMINATE | `voteview.com/static/data/out/{votes,members}/HS119_*.csv` | 200, 10.4 MB | Cross-check only |
| FEC candidates, committees, linkages | `fec.gov/files/bulk-downloads/2026/{cn,cm,ccl}26.zip` | 200; **refreshed daily** (2026-10-31) | none |
| FEC candidate and PAC summaries | `weball26.zip`, `webl26.zip`, `webk26.zip` | 200; refreshed daily | none |
| FEC itemized individual receipts | `indiv26.zip`: 2.38 GB compressed, **6.45 GB uncompressed, ~35M rows** | 200; **refreshed weekly** (2026-10-25) | Receipts filed in the last week |
| FEC committee→candidate and other receipts | `pas226.zip` (8.7 MB), `oth26.zip` (215 MB) | 200; weekly | Same |
| FEC independent expenditures (outside spending) | `independent_expenditure_2026.csv` (12.7 MB) | 200; refreshed daily | none |
| FEC operating expenditures | `oppexp26.zip` (51 MB) | 200; weekly | none |

**Consequences:**

- **The 60-hour FEC backfill disappears.** It becomes a download of a few GB plus a streaming filter. The
  1,000/hr API budget is spent only on the last week of filings, which is roughly a few hundred requests a
  day.
- **Congress.gov drops from the backfill entirely.** At 5,000/hr it comfortably covers daily deltas.
- **Bulk hosts still get a self-imposed politeness budget** (for example 2–4 concurrent fetches per host)
  through the same rate limiter, because an unpublished limit is still a limit.
- **The itemized file cannot pass through a Worker:** 6.45 GB of text against a 128 MB isolate. It needs a
  container that streams the ZIP, filters it to the committees we cover, and writes columnar files. This is
  the single strongest reason the platform needs a container tier at all (§3, H5).
- **Size measurement method:** the ZIP's central directory gave exact uncompressed sizes (range request on
  the last 64 KB), and inflating the first 30 MB gave an average of 185 bytes per row over 929,638 sampled
  rows. The 2024 file is 4.24 GB compressed, so roughly 60M rows. The archive also ships a `by_date/` copy of
  the same rows; ingest only `itcont.txt` or the counts double.
- **Still unknown, and worth one query:** how many of those rows belong to committees we cover. ActBlue
  itemizes every contribution, so conduit rows dominate the file. A single DuckDB `COUNT(*) ... WHERE
  cmte_id IN (...)` over the file answers it. This was September's open question 8 and it is now cheap to
  settle.

### 5.2 How the backfill runs on Cloudflare

```
Cron (nightly) ──► Workflow "nightly"
                     ├─ step: list sources → enqueue one message per file/page ──► Queue "fetch"
                     │                                                              │
                     │      Queue consumer Worker (max_concurrency capped) ◄────────┘
                     │        1. take token from RateLimiter DO (per host / per key)
                     │        2. fetchWithRetry → sha256 → put to R2 dw-raw (skip if hash unchanged)
                     │        3. parse → db.batch() upserts to D1 (natural keys, idempotent)
                     │        4. write ops_job_ledger row (succeeded / failed / dead)
                     │      Failed after N retries → dead-letter queue → ledger "dead"
                     ├─ step: wait until the fetch queue drains (poll the ledger)
                     ├─ step: FEC bulk → Container job (stream ZIP → filter → Parquet in R2 → aggregates to D1)
                     ├─ step: row-count assertions (fail the run, don't publish)
                     ├─ step: compute metrics (versioned) in D1
                     ├─ step: embeddings for new/changed bills → Vectorize
                     ├─ step: export D1 → R2 backup; refresh public bulk downloads
                     └─ step: purge + warm the site cache; ping the healthcheck for this job kind
```

- **The first run is the backfill.** Same pipeline, larger fan-out. Because every fetch is idempotent and
  keyed, an interrupted backfill resumes by rerunning; already-fetched files are skipped by hash.
- **API-only sources run continuously under their buckets.** LDA at ~1 req/s is about 86k requests a day,
  and FEC deltas get 1,000/hr. A slow drip is fine because nothing in the read path waits on it.
- **Expected backfill wall-clock:** Congress-side bulk sources are bounded by our own politeness budget, not
  by an API quota: hours, not days. The FEC bulk pass is one container run per cycle. The September estimate
  of "6.5–26 hrs Congress.gov + 60 hrs FEC" no longer applies.

### 5.3 Data that no infrastructure can supply

| Gap | Why it matters under the new thesis | Options |
|---|---|---|
| **Ballot qualification** (who is actually on *my* ballot) | Voters choose among ballot-qualified candidates; FEC registration ≠ ballot access | Ballotpedia licence · per-state SOS scrapers · launch as "FEC-registered candidates" with a disclosure (Q6) |
| **Challenger positions** | The only symmetric position source for challengers is their campaign site | Browser Run crawl of issue pages (A10) · Vote Smart PCT if the quote is affordable (Phase 0 item 4) |
| **Internet Archive captions** | Gates audio (Phase 6) | Unchanged from September: wait for the research-access answer |
| **Legislative effectiveness / bipartisanship indices** | Neutral, academic, widely cited context | Center for Effective Lawmaking and the Lugar Center publish them; check licences before republishing |

---

## 6. Domain, DNS and email migration

### 6.1 Current state (verified 2026-10-31 via RDAP and `dig`)

| Item | Value | Implication |
|---|---|---|
| Registrar | **Squarespace Domains II LLC** (IANA 895; the Google Domains successor) | Transfer is initiated at Squarespace |
| Registered / expires | 2026-01-26 / **2027-01-26** | Past the 60-day new-registration lock. A transfer adds one year (to 2028-01-26) |
| Registry status | `clientTransferProhibited`, `clientDeleteProhibited` | Unlock at Squarespace and get the auth code before transferring |
| Nameservers | `ns-cloud-b{1-4}.googledomains.com` | **Corrected 2026-11-04:** records are managed in the **Squarespace Domains DNS UI**. Squarespace inherited Google Domains' nameserver hostnames, which look identical to a self-managed Cloud DNS zone; the original "GCP project" reading was an inference, not a check |
| DNSSEC | **Off** (`delegationSigned: false`) | Simplifies the move: no DS record to pull first |
| Web | apex `A 76.76.21.21`, `www CNAME cname.vercel-dns.com` (Vercel) | The site that is live and broken |
| Mail | `MX 1 aspmx.l.google.com` + `alt1`/`alt2` (Google Workspace) | Must be recreated exactly before the nameserver switch |
| **DKIM** | **Published at the apex** as a TXT record, *not* at `google._domainkey` | **DKIM is not working today.** Receivers look up `<selector>._domainkey.democracy.watch` |
| SPF | **None** | Needs `v=spf1 include:_spf.google.com ~all` (plus the sender for alert email) |
| DMARC | **None** | Google and Yahoo's bulk-sender rules require DMARC for alert email to land |

The mail problems exist today, independent of the migration. They're worth fixing *during* the zone
recreation because Cloudflare's import will faithfully copy the broken DKIM record.

### 6.2 Registrar: `.watch` can move to Cloudflare

Cloudflare Registrar **supports `.watch`** (registry: Identity Digital), at cost with no markup. Its rules:

- The zone must be **active on Cloudflare DNS first** (full setup), and Cloudflare must stay authoritative
  afterwards.
- ICANN's 60-day locks apply. Registration was 2026-01-26, so that window has passed. Confirm that the
  2026-08-12 "last changed" event wasn't a registrant-contact change, which would restart a 60-day lock. If
  it was, that lock ended 2026-10-11 anyway.
- A transfer adds one year, so the domain would run to 2028-01-26.
- **Do it before the 2027-01-26 renewal**, so you pay Cloudflare's at-cost price rather than Squarespace's
  renewal price.

**Two traps:**

- **Email Service onboarding writes a `_dmarc` record**; its documented example uses `p=reject`. If that lands
  before Workspace mail is authenticated (DKIM fixed, SPF added), **your own Workspace mail starts failing
  DMARC.** Fix Workspace authentication first, and send alerts from a subdomain (`notify.democracy.watch`)
  with its own records.
- **Don't turn on Email Routing for the apex.** It replaces the MX records with Cloudflare's, which would
  disconnect Workspace.

### 6.3 Cutover runbook

Stage the DNS move separately from the hosting move, as September recommended. A botched MX record is an
outage on your professional email.

1. **Add the zone to Cloudflare (Free plan).** Let the scan import records, then **check every record against
   the full record list** in Squarespace → Domains → democracy.watch → DNS (Squarespace has no zone-file
   export, so copy the list, presets included), since scans miss records. Set the MX, TXT, DKIM and any mail CNAMEs to **DNS only (grey cloud)**; proxying them breaks mail.
2. **Fix mail while recreating it.** Copy the DKIM key from the Workspace Admin console (Apps → Gmail →
   Authenticate email) to `google._domainkey`. Add SPF. Add `_dmarc` at `p=none` with a reporting address,
   then tighten it after two clean weeks. Delete the stray apex `v=DKIM1` record.
3. **Lower TTLs in Squarespace DNS** to 300 s at least 48 hours ahead, where the UI allows it. (The SOA minimum is already 300.)
4. **Switch nameservers at Squarespace** to the two Cloudflare nameservers assigned to the zone. Leave the
   Squarespace DNS records untouched for a week: switching the nameservers back is the rollback path.
5. **Verify mail end to end:** send and receive from `dan@` and `hello@` to an outside Gmail account, and
   check `dkim=pass spf=pass dmarc=pass` in the received headers.
6. **Only then move the web records.** Attach `democracy.watch` and `www` as Workers Custom Domains. The
   first deploy can be a static holding page, which also fixes the live, broken site in the same step (it
   has been serving 500s since the AWS teardown).
7. **Transfer the registration** to Cloudflare Registrar (§6.2) once the zone is active on
   Cloudflare, then **enable DNSSEC** from the Cloudflare dashboard.
8. **Decommission:** remove the Vercel project's domain binding, and after the rollback week and the
   registrar transfer, nothing remains at Squarespace.

**Google Workspace stays.** Cloudflare has email *routing* (forwarding) and email *sending*, but no mailbox
hosting. Replacing Workspace with Email Routing to a personal inbox is possible, but it's a separate decision
(Q5) with no architectural benefit.

---

## 7. Cost sketch

Estimates use 2026-10-31 list prices and the included allowances of the **$5/month Workers Paid** plan. The
volumes are assumptions, not measurements, so measure after the first full month.

| Line | Mothballed | Table stakes (steady month) | One-time backfill |
|---|---|---|---|
| Workers Paid base (includes Workers, D1, DO, Queues, Workflows, Vectorize, Containers allowances) | $5.00 | $5.00 | — |
| D1 storage (1–3 GB; 5 GB included) | $0 | $0 | — |
| R2 (`dw-raw` + `dw-lake`, ~30–60 GB; 10 GB free) | ~$0.50 | ~$0.75 | — |
| Containers (FEC weekly job, ~1 hr/week on standard-2; mostly within the allowance) | $0 | ~$0–2 | ~$1–3 |
| Workers AI embeddings (`qwen3-embedding-0.6b`, $0.012/M tokens) | $0 | <$0.10 | ~$1–2 (bills corpus) |
| Claude via AI Gateway: classification, summaries, translation (Haiku 5.5 $0.10/$0.50 per M; Sonnet 5.5 $2/$10) | $0 | ~$5–15 | ~$10–60, depending on summary depth and model |
| Browser Run (10 hrs/month free, then $0.09/hr) | $0 | $0 | ~$2–5 per campaign-site crawl cycle |
| Email Service (3k/month free, then $0.35/1k) | $0 | $0–2 | — |
| Zone plan | $0 (Free) | **$25** (Pro, monthly) | — |
| Registrar (`.watch`, at cost; verify the price) | annual | annual | transfer adds a year |
| External: healthchecks.io, GitHub | $0 | $0 | — |
| External: digest ESP (only if Q7 = yes) | $0 | ~$0–15 | — |
| **Total** | **~$5.50** | **~$36–60** | **~$15–70** |

**Read it honestly:**

- **Steady-state cost is roughly the same as September's** ($34.56 at table stakes, $2.85 mothballed).
  Mothballing gets slightly *more* expensive, because the $5 Workers Paid floor replaces Neon's
  scale-to-zero.
- **The real changes are elsewhere:**
  - the vendor count drops from nine (Cloudflare, Fly, Neon, Anthropic, Voyage, AssemblyAI, pyannoteAI,
    healthchecks.io, GitHub) to **four** (Cloudflare, Anthropic, GitHub, healthchecks.io);
  - the read path no longer has a cost cliff;
  - the 60-hour FEC backfill is gone.
- **The editorial and legal lines are untouched.** The ~$208/mo media-liability insurance is driven by
  *evaluative findings*, not infrastructure, and stands or falls with decision Q1.

---

## 8. What changes from the September plan, and what doesn't

| Layer | 2026-09-14 "Static Front, Single Forge" | 2026-10-31 Cloudflare-maximal | Why it changed |
|---|---|---|---|
| Compute | One always-on Fly.io container | Workers (Queues consumers, Workflows); **Containers only** for multi-GB files and native binaries | Containers went GA (Apr 2026), and the ask is maximal Cloudflare |
| Database | Neon Postgres 17 + pgvector | D1 (serving) + R2/Basin (analytical) + Vectorize (vectors) | No Cloudflare Postgres exists; D1 bills per row |
| Read path | Fully static, "database never on the request path" | vinext ISR from D1 + cache; small static hot set | D1 removes the awake-hours cliff; the new thesis outgrows 100k files |
| Work queue | Postgres `work_items` (`SKIP LOCKED`) | Queues + Workflows + D1 job ledger | Platform primitives; the design carries over |
| Rate limiting | Postgres token-bucket row | Durable Object per key or host | A single-threaded object *is* a global lock |
| Embeddings | voyage-4 (1024) | Workers AI `qwen3-embedding-0.6b` (1024) | On-platform, same dimension, no schema change |
| LLM | Anthropic direct + Message Batches | Anthropic via **AI Gateway** (BYOK); Cloudflare's Clef/Clairic evaluated alongside | One control point for logs, cache, spend |
| ASR (Phase 6) | AssemblyAI | Workers AI Deepgram nova-3 (evaluate) | On-platform with diarization; Whisper still banned |
| FEC backfill | 60 h via API (8.3 h if the rate was raised) | Bulk files, one container pass | Bulk files need no permission |
| CI database | GitHub Actions + ephemeral Postgres container | GitHub Actions + Miniflare (real SQLite, D1/R2/Queues/DO emulated) | Nothing to stand up |
| Phase 1 foundation (`398f90f`) | Built and adversarially reviewed | **Mostly superseded**; `fetchWithRetry` and the design survive | The cost of changing platforms, stated plainly |

**Unchanged and still binding:**

- Vote typing as a lookup table where unmapped values fail the build.
- Deterministic exclusions before any model runs.
- The six-state ontology, if verdicts are kept.
- "No recorded vote" proven by a deterministic query, never by empty retrieval.
- The 200-pair feasibility test before building any verdict engine.
- The random-sample gold set.
- The Whisper ban.
- The staged DNS cutover.
- The Phase 0 clocks (Internet Archive, Vote Smart, insurance, attorney).
- **Abandonment as the modal risk**, so ship small public increments early.

---

## 9. Decisions for Daniel

| # | Decision | Options | Recommendation |
|---|---|---|---|
| **Q1** | **Does the evaluative verdict engine survive the new thesis?** | (a) Keep six-state verdicts with full editorial apparatus · (b) **Statements shown beside votes, no verdict label** ("show, don't judge"), with verdicts revisited after the feasibility test | **(b) for launch.** It fits "non-biased metrics" far better, removes the most bias- and defamation-exposed component, and likely changes the insurance picture. Still get the attorney call |
| Q2 | Data tier | (A) D1 + R2/Basin + Vectorize · (B) PlanetScale Postgres via Hyperdrive, billed by Cloudflare | **(A).** Fall back to (B) if the port passes ~50 hours |
| Q3 | Rendering | vinext ISR · OpenNext · static export | **vinext**, after a `workers.dev` spike |
| Q4 | LLM route | Claude Haiku 5.5 / Sonnet 5.5 via AI Gateway · Cloudflare's Clef, Clairic and open models | **Claude by default; let Clef/Clairic compete on the gold set.** Choose by measured accuracy, not by vendor |
| Q5 | Mailbox | Keep Google Workspace · Email Routing to a personal inbox | **Keep Workspace** |
| Q6 | Ballot status | Ballotpedia licence · state SOS scrapers · "FEC-registered" with disclosure | **Disclosure first**, then price Ballotpedia |
| Q7 | Weekly digest email | External ESP · alerts only | **Alerts only at launch** |
| Q8 | Itemized-contribution depth | Principal committees only · + authorized · + leadership PACs; which cycles | Settle with one DuckDB count over `indiv26` (§5.1) |

---

## 10. Sequenced migration

| Step | What | Rough effort | Exit criterion |
|---|---|---|---|
| **M0** | Cloudflare zone; fix DKIM/SPF/DMARC; nameserver cutover; **Workers holding page replaces the live, broken Vercel site**; registrar transfer once the zone is active | ~3–5 hrs | Mail passes DKIM, SPF and DMARC; the site no longer 500s; the domain is on Cloudflare Registrar |
| **M1** | CI (GitHub Actions + Miniflare); D1 schema port including the reconciled `005_finance`; vote-type table | ~35–55 hrs | Migrations apply in CI; ported tests green |
| **M2** | Ingestion on Workers: rate-limiter DO, Queues, R2 raw archive, nightly Workflow; bulk backfill; FEC container job | ~40–60 hrs | Full corpus loaded with row-count assertions passing; one interrupted-backfill resume tested |
| **M3** | Next 14 → 16; vinext spike on `workers.dev` (cold start, render CPU); fallback decision | ~25–35 hrs | Upgraded app reachable on Cloudflare |
| **M4** | **Table stakes live:** members, bills, votes, funding metrics at L0–L2; metric registry v1; methodology pages; Pro plan | ~40–60 hrs | democracy.watch serves correct data; restore drill done |
| **M5** | New-thesis features: challenger pages, comparison, plain-language summaries (reviewed), alerts, Spanish | ~60–90 hrs | A voter can go from ZIP to a side-by-side comparison of everyone running |
| **M6** | Positions: campaign-site crawl, statements beside votes; verdicts only if Q1 says so | per September Phases 3–4 | Per Q1 |

These efforts are first-pass guesses at a coarse grain. September's lesson was that estimates run 1.7–2.2×
optimistic. Plan against the top of each range.
