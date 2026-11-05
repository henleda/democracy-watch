# Phase 5 — Revenue

**Decided 2026-11-04 · Supersedes** the February plan (consumer tiers at $5/$25/$100, a ~$15K/mo month-one
target, foundation grants, "civic-only" advertising, Cognito, CloudWatch). That plan described a venture
business. This one describes the business actually chosen.

## The decision

democracy.watch is a **for-profit, self-sustaining, solo company**. "Self-sustaining" means revenue covers
infrastructure, insurance and Daniel's time. Venture funding and scale stay possible later, but **nothing
gets built for them now**. The mission is unchanged: non-biased, even-handed evaluation of what candidates
and members say, how they vote and who funds them, powered by AI classification of speech, video and
transcripts.

## The organizing rule

> **Only sell to buyers who want what the voter wants: accuracy, completeness and symmetry.**

AI labs, newsrooms and researchers pass that test. Campaigns, parties, PACs, advocacy groups and political
advertisers fail it, because their money bends neutrality, or looks as if it does, which costs the same.
Every proposed revenue idea is checked against this rule first.

A second rule follows from "solo": **few, large, zero-touch customers.** A $5 subscriber and a $2,000
licensee generate about the same support email. Every product is either self-serve with no human in the
loop, or a single negotiated contract. Nothing sits in between.

## Target

| Period | Revenue covers | Roughly |
|---|---|---|
| Year 1 after table stakes (M4) | Infrastructure + insurance | ~$300/mo |
| Year 2 | Plus Daniel's time at 12–15 hrs/wk | **$3–6K/mo** |

That is a dozen or so paying relationships, not thousands of subscribers.

## The streams

| Layer | What | Buyer | Price | Gate |
|---|---|---|---|---|
| **Free** | The voter site. No account needed to read anything. **Free forever.** | Voters | $0 | — |
| **Floor** | Self-serve API + bulk data, including the **industry-coded FEC dataset** that OpenSecrets no longer provides | Journalists, academics, analysts | Free key · **Pro $49/mo** (starting price) | M4 live |
| **Bridge** | Productized services: **paid prioritization of our own backlog** | State newsrooms, university labs | $2–5K per member · $10–25K per delegation | Audio pipeline proven (below) |
| **Anchor** | Non-exclusive licence of the statement corpus | AI labs, research data buyers | $10–50K/yr each, 1–3 buyers | Corpus coverage threshold |

The voter site is the neutrality proof, the SEO surface and the reason paying buyers trust the data. It is
not the product.

### Ruled out, and why

| Idea | Why not |
|---|---|
| Consumer subscription | Low-information voters have near-zero willingness to pay. Political subscriptions that work are driven by a personality, and a neutral metrics site has none. Also: EIGA (below) |
| Advertising | Political advertisers will show up, and "civic-only" can't be enforced at scale |
| Paid candidate responses or "verified profiles" | Paying to shape the record |
| Sales to one party's data operation | Fails the organizing rule on its face |
| Separate-brand oppo-research product | Highest willingness to pay in politics. Declined on purpose |
| Foundation grants | Mostly closed to for-profits, and grant reporting costs hours a solo operator doesn't have |

## What paid products may contain

Three source rules shape every paid product. Attorney confirmation is a Phase 0 item
(`docs/phase-0-correspondence.md` §3). Until then, the conservative positions below are binding.

| Source | Free site | Paid API / datasets / services / corpus |
|---|---|---|
| **FEC** (52 U.S.C. § 30111(a)(4)) | Everything, news-media practice | **No individual contributor names or addresses.** Aggregate to employer, industry or geography |
| **Personal financial disclosures** (EIGA § 13107) | Yes | **Never** |
| **Internet Archive captions** | Short attributed quotes with timecodes | **Pointer only** (item ID + timecode), never text |
| **Vote Smart PCT** | Per licence | Only if the licence says so; otherwise excluded |
| **Other source media** (C-SPAN-produced, campaign, social) | Per source terms | Per attorney §3.4 |

**This is enforced in code, not policy.** Every paid export goes through one allowlist of columns and
sources, and a test fails the build if a restricted field reaches a paid surface.

## Floor — the self-serve data product

**Gate:** M4 (table stakes live). **Tiers:** a free key (low daily limit, attribution required) and **Pro at
$49/mo** (higher limits, nightly bulk Parquet, the industry-coded contribution dataset). Revisit the price
after the first ten subscribers. Offer an annual plan at ten months' price.

All on Cloudflare:

- [ ] Accounts by passwordless magic link. Store an email and nothing else
- [ ] API keys: generated, stored as a SHA-256 hash in D1, shown once, revocable
- [ ] Per-key quotas through the rate-limiter Durable Object, with tier read from the entitlement
- [ ] **Stripe Checkout + Customer Portal.** No custom billing UI. A webhook Worker (signature-verified,
      idempotent) writes entitlements to D1
- [ ] Stripe Tax turned on. Ask an accountant about Texas sales tax on data and information services
- [ ] Per-key usage metering in Workers Analytics Engine
- [ ] Nightly Parquet exports to R2, served to Pro keys by signed URL
- [ ] The paid-surface allowlist and its build-failing test (above)
- [ ] OpenAPI spec, a docs page, a pricing page, API terms, dataset licence

## Bridge — the services product

**The product, in one sentence:**

> A fixed-price run of the pipeline on a client-approved manifest of a Congress member's or delegation's
> public speech (floor, committee and archived broadcast) for a stated Congress, delivered as timestamped,
> source-linked statements mapped to policy areas and related roll calls. **No verdicts.**

**Why it can't turn into a consultancy:** a Congress engagement *is* product work. The client pays to move
part of our own backlog forward, and the derived data stays in the corpus. As coverage fills in, the
services revenue naturally falls and licensing takes over.

**How it runs:**

1. **Manifest (Phase A).** Discover the sources and deliver a list: each source, its hours and its tier
   (official / archived broadcast / identified campaign channels), plus what's excluded and why. The client
   approves it. "All discoverable" becomes a checkpoint instead of an open-ended promise.
2. **Price locks** on the approved manifest's audio-hours: a base fee for discovery and delivery, plus a
   tier (≤25 / ≤100 / ≤300 hours). Large delegations (TX, CA, FL, NY) are priced per member.
3. **Run (Phase B).** The deliverable has exactly the shape published on the site:
   - the approved manifest and a **coverage statement** (what was processed, what wasn't, why)
   - timestamped transcripts with speaker attribution and confidence
   - statements JSON: quote, timestamp, source URL + clip offset, policy-area code, confidence
   - links to related roll calls by topic, with **no verdict**
   - the versioned methodology document and a known-limitations page
4. **Contract terms** (template from the attorney): AI-assisted, source-linked, no warranty of completeness;
   the client verifies before publication; we keep the derived data; the client gets a licence plus an
   optional 30–90-day embargo. **There is no "verified" tier.** Confidence scores and source links are how
   the client verifies, so Daniel's editorial hours aren't for sale.

**Scope rules:**

- **v1 is Congress only.** State legislatures are v2 and carry a separate per-legislature onboarding fee.
- **Challengers are sold last.** They have no official video, which makes them the hardest discovery and
  the weakest speaker ID.
- **The unit for newsrooms is the delegation**: a state's congressional delegation for one Congress.
- **Pick the first client for neutrality optics, not the fee.** A university lab is close to ideal. The
  wrong first client becomes "democracy.watch built its tool for X."

**Gate:** the audio pipeline runs end-to-end on floor and committee video for at least one full
member-Congress whose output Daniel would publish under his own name. Selling earlier stakes the reputation
on an immature pipeline, against a client's deadline.

**Then:** one engagement, chosen for its reference value and the corpus rights it brings. Reassess before
taking a second. Log hours per engagement; that log is how the price gets corrected.

- [ ] Manifest generator: member + Congress → sources, hours, tiers, exclusions
- [ ] Deliverable packager reusing the site's statement schema, stamped with the methodology version
- [ ] Price calculator driven by manifest hours
- [ ] One-page product sheet, contract template
- [ ] Per-engagement hours log

## Anchor — corpus licensing

**What's licensed:** the statement corpus. Every extracted statement with speaker, timecode, source
pointer, policy-area code, confidence, linked roll calls and provenance. **Non-exclusive, always.**
Restricted sources go out as pointers only (see the table above).

**Gate:** coverage a buyer would call complete for at least one Congress. Define the threshold in writing
before any outreach.

**Funding:** self-funded. Deepgram at about $0.31 per audio-hour puts 10,000 hours near $3K before
extraction; budget $5–15K cash to reach a licensable corpus. Bridge engagements reduce that number.

- [ ] Dataset card: schema, provenance, coverage, known limitations, licence
- [ ] Source-rights filter (the same allowlist as above)
- [ ] An evaluation slice buyers can test
- [ ] Outreach list: AI-lab data-partnership teams and research data buyers

## Kill criteria

Every stream has a written stopping rule. Without one, money and hours disappear quietly.

| Stream | Stop or rethink when |
|---|---|
| Floor | Fewer than 10 paying subscribers six months after launch → stop marketing it; keep the free keys |
| Bridge | No strong signal from 10 validation sends → no bridge; self-fund the corpus. An engagement running over 2× its estimated hours → reprice before selling another |
| Anchor | No signed licence within six months of hitting the coverage threshold, or $15K spent on the corpus before a first licence → stop expanding the corpus beyond what the site needs |
| Services hours | More than one engagement in six months, or more than 25% of a year's hours → the business is becoming a consultancy. Stop |

## Prerequisites (from Phase 0)

- [ ] Entity formed (PBC or convertible LLC), EIN, business bank account
- [ ] Stripe account in the entity's name
- [ ] Attorney sign-off on the FEC and EIGA positions above, and on source-media rights
- [ ] Insurance bound (media liability; tech E&O if services need it)
- [ ] Terms of service, privacy policy, API terms, dataset licence, services contract

## Keeping the venture door open, cheaply

Three things and nothing more: **no exclusive data deals**, an **entity that can take investment**, and the
extraction pipeline built as a **separable package** whose core interfaces assume nothing about Congress.
That last one keeps the horizontal play (earnings calls, city councils, regulatory hearings) possible
without building it.

## Moved out of this phase

| Item | Now |
|---|---|
| Personal-finance premium features (holdings, conflict alerts behind a paywall) | Dropped as paid features (EIGA, and there's no consumer tier). Any personal-finance features go on the free site |
| Historical financial-disclosure backfill | Product backlog |
| Methodology page | M4, launch requirement |
| Security audit, load test, monitoring | M4 launch checklist, on Cloudflare |
| Blog | Optional; not a revenue item |
| Grants, advertising | Ruled out (above) |
