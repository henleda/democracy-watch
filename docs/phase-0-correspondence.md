# Phase 0 — Start every clock you don't control

**Week 1. ~10 hours, all correspondence. Nothing here blocks any code; everything here gates a later phase.**

Send these five before writing Phase 1 code. The lead times are the point: the FEC answer changes a backfill
from 60 hours to 8.3, and the Internet Archive answer gates Phase 6 roughly thirteen months out.

| # | Action | Gates | Lead time |
|---|--------|-------|-----------|
| 1 | FEC rate-limit increase | Phase 2 backfill duration | days–weeks |
| 2 | Separate api.data.gov keys | Phase 2 throughput | minutes (self-service) |
| 3 | Internet Archive research access | **Phase 6 entirely** | weeks–months |
| 4 | Vote Smart PCT quote | Phase 4 challenger coverage | weeks |
| 5 | Insurance quotes + attorney intro | **Phase 5 entirely** | weeks |

---

## 1. FEC rate-limit increase — `APIinfo@fec.gov`

> **Highest time-value item in the entire plan.** Default is 1,000 req/hr; the documented ceiling on request is
> 7,200/hr. That turns a 60-hour FEC backfill into 8.3 hours — 51.7 hours saved for one email.

**Subject:** Rate limit increase request — OpenFEC API

> Hello,
>
> I'm building a non-commercial civic transparency project that correlates congressional voting records with
> campaign finance data, and I'd like to request an increase to my OpenFEC API rate limit.
>
> **Current usage plan:** a one-time historical backfill of committee and contribution data for members of the
> 118th and 119th Congresses, followed by a nightly incremental sync. At the default 1,000 requests/hour the
> initial backfill takes roughly 60 hours of continuous polling; at 7,200/hour it completes in about 8.
>
> **My api.data.gov key** is registered to `dhenley@utexas.edu`. I'm requesting the 7,200/hour tier.
>
> The client honors `Retry-After`, backs off exponentially on 429 and 5xx, and reads rate-limit headers to
> stay under budget — I'd rather finish the backfill in one window than hammer the API for days.
>
> Happy to answer any questions about the project or the access pattern.
>
> Thanks,
> Daniel Henley

---

## 2. Separate `api.data.gov` keys — self-service, 5 minutes

Register **two distinct keys** at <https://api.data.gov/signup/> — one for Congress.gov, one for FEC.

> **Why this matters:** api.data.gov documents that limits apply *across all api.data.gov API requests* for a
> given key. A single key shared between Congress.gov and FEC may silently halve your effective throughput
> with no error and no header indicating why. Two keys, two budgets.

Store as `CONGRESS_API_KEY` and `FEC_API_KEY` — Fly secrets, not `.env`.

---

## 3. Internet Archive research access — TV News Archive caption files

> Gates Phase 6 entirely. Caption files currently carry `access-restricted-item=true` and return HTTP 403.
> There is no published program and no SLA — this is a relationship, not an API signup, so it needs the
> longest lead time of anything here.

**To:** `info@archive.org` (and the TV News Archive contact form)
**Subject:** Research access request — TV News Archive caption files

> Hello,
>
> I'm seeking guidance on research access to caption/transcript files in the TV News Archive.
>
> **The project:** a non-commercial congressional accountability platform that extracts public policy
> commitments made by candidates and sitting members, and compares them against subsequent recorded votes.
> Everything published cites its source, links back to the original, and carries a timestamp.
>
> **What I'm asking about:** programmatic access to caption files for congressional debate and candidate
> coverage. Item metadata via `advancedsearch.php` and `/metadata/` is openly available and I'm using it
> already; the caption files themselves are access-restricted and return 403.
>
> **What I would and would not do:** extract, quote, cite and link back to the archive item for every claim.
> I would **not** train or fine-tune any model on archive content, and I'd commit to that in writing. Quotes
> would be short, attributed, and carry a timecode so any reader can verify them against your copy.
>
> If there's an established process for this, or if the answer is simply no, I'd be grateful to know either
> way — it determines whether a whole component of the project gets built.
>
> Thanks for the archive, and for your time.
> Daniel Henley

---

## 4. Vote Smart — Political Courage Test API quote

> The only structured, candidate-authored, **challenger-inclusive** promise artifact that exists. Now
> sales-gated with undisclosed fees. A $500/yr answer and a $25,000/yr answer imply completely different
> products — and the answer directly shapes Phase 4 scope.

**Subject:** API access and pricing — Political Courage Test data

> Hello,
>
> I'd like a quote for programmatic access to Political Courage Test responses.
>
> I'm building a non-commercial congressional accountability platform comparing candidates' stated policy
> positions against subsequent voting records. PCT responses are the only structured, candidate-authored
> position data I'm aware of that covers challengers as well as incumbents, which makes them uniquely
> valuable for the comparison I'm trying to make.
>
> **What I'd need:** current-cycle federal candidate responses, ideally with historical cycles for
> longitudinal comparison. Attribution to Vote Smart on every derived page, with links back to the source
> record.
>
> Could you share pricing tiers and any restrictions on redistribution or derived analysis? If there's a
> non-commercial or academic tier, I'd like to know about that too.
>
> Thanks,
> Daniel Henley

---

## 5. Media liability insurance — three quotes, AI pipeline fully disclosed

> **~$208/mo is the single largest recurring line in the product — roughly 6× infrastructure.** It is
> claims-made, therefore pause-hostile. A carrier declining *with the AI pipeline disclosed* caps this product
> at the Phase 3 ledger permanently — and that is decisive product information worth having in week 1 rather
> than month 10, when ~400 hours would already be sunk.

**Brokers to approach:** specialty media/tech E&O brokers — Hiscox, Chubb, Axis, and any broker placing
media liability for small digital publishers. Ask each the same questions.

**Disclose fully. Do not soften this — a policy obtained on an incomplete description is not a policy.**

> I'm seeking a media liability / publishers E&O quote for a civic transparency website.
>
> **What it publishes:** (1) verbatim public records — congressional roll-call votes, bill metadata, FEC
> committee aggregates; (2) verbatim quoted public statements by candidates and members of Congress, with
> source links and archived snapshots; and (3) evaluative findings comparing (2) against (1) — i.e. that a
> named member of Congress did or did not vote consistently with a stated commitment.
>
> **How findings are produced — please read this carefully, it is central to the risk:** candidate statements
> are extracted from public text and (later) from audio transcription, and matched to votes using large
> language models. **Every evaluative finding is reviewed by a human before publication** and no model output
> publishes automatically. Each published finding carries its full evidentiary basis: the verbatim quote with
> a link to an archived source, the specific roll call with a link to the official record, and a stated
> confidence. Records and evaluative claims are separated structurally, not just visually.
>
> **Editorial controls:** a versioned public methodology page; a pre-publication notice to the subject's
> office with a 7-business-day response window, published verbatim alongside the finding; a public
> corrections index with prior versions retained at stable URLs; and no rankings, leaderboards or aggregate
> "percent of promises kept" scores.
>
> **Questions:** (a) Is AI-assisted analysis excluded or sub-limited under your form? (b) What are the
> retroactive-date and tail terms — specifically, if I pause the project but leave the archive published,
> what coverage lapses? (c) Does the pre-publication notice process affect pricing?
>
> Volume: roughly 30–60 published evaluative findings per month at steady state. Single operator.

**Also book:** a media-law attorney intro call. Scope for later review — the claim taxonomy, the corrections
and right-of-reply policy, the FEC commercial-use question (52 U.S.C. § 30111(a)(4) / 11 C.F.R. § 104.15) if
the project ever monetises, and entity structure.

---

## Exit criteria

Five clocks running. Nothing depends on the answers yet — Phase 1 proceeds in parallel.

Record answers here as they arrive:

- [ ] **FEC** — tier granted: `____` · date: `____`
- [ ] **api.data.gov** — two keys registered: `____`
- [ ] **Internet Archive** — response: `____` · *(no ⇒ Phase 6 scopes down to independently obtainable audio)*
- [ ] **Vote Smart** — quote: `$____/yr` · *(sets Phase 4 challenger coverage)*
- [ ] **Insurance** — quotes: `$____` / `$____` / `$____` · AI exclusion? `____` · *(decline ⇒ ledger is the permanent product)*
- [ ] **Attorney** — intro call booked: `____`
