# Phase 0 — Start every clock you don't control

**Revised 2026-11-04 for the for-profit decision.** democracy.watch is now a **for-profit, self-sustaining,
solo company**. A public benefit corporation is the leading entity option, and the attorney confirms it (§3).
Every draft below that said "non-commercial" has been rewritten. **Never describe the project as
non-commercial again.** A data licence, research access grant or insurance policy obtained on that
description stops being valid the day the first invoice goes out. The revenue model is in
`docs/phases/PHASE_5_MONETIZATION.md`.

Nothing here blocks code. Everything here gates a later phase or a revenue stream.

| # | Action | Gates | Lead time |
|---|--------|-------|-----------|
| 0 | Fix mail authentication on democracy.watch | Every email below sent from `@democracy.watch` | 15 min + propagation |
| 1 | ~~FEC rate-limit increase~~ | **Superseded.** Not granted; bulk files replace the backfill | — |
| 2 | Separate api.data.gov keys | Phase 2 throughput | **Done** |
| 3 | **Attorney intro + entity** | **Insurance, Stripe, and every paid stream** (now the critical path) | 1–3 weeks |
| 4 | Insurance quotes, two configurations | Phase 5; **informs decision Q1** | weeks |
| 5 | Internet Archive research access | Phase 6 broadcast coverage | weeks–months |
| 6 | Vote Smart PCT quote | Phase 4 challenger coverage | weeks |
| 7 | Market validation, five emails | The services revenue stream | 2–4 weeks for replies |

> **If any of #3–#6 already went out with the old "non-commercial" wording**, send a short correction before
> anything else: "I described the project as non-commercial; it is now a for-profit company, and I want your
> answer to be based on that." Getting caught later is worse.

---

## 0. Mail authentication — do this first

As verified on 2026-10-31, the **DKIM key sits at the apex instead of `google._domainkey`**, and there is **no
SPF and no DMARC**. Gmail and Yahoo now require authentication from every sender, so cold email from
`@democracy.watch` to people who don't know you will land in spam or bounce. That would sink #7 outright.

Fix it now in **Squarespace** (Domains → democracy.watch → DNS → custom records). The nameservers are named
`*.googledomains.com` because Squarespace inherited Google Domains' DNS, but the records are edited at
Squarespace. Don't wait for the Cloudflare cutover; that step copies the fixed records later. The records:

| Name | Type | Value |
|---|---|---|
| `google._domainkey.democracy.watch` | TXT | The `v=DKIM1; k=rsa; p=…` value now at the apex (or regenerate: Google Admin → Apps → Gmail → Authenticate email) |
| `democracy.watch` | TXT | `v=spf1 include:_spf.google.com ~all` |
| `_dmarc.democracy.watch` | TXT | `v=DMARC1; p=none; rua=mailto:hello@democracy.watch` |

Then **delete the DKIM value from the apex**. Start DMARC at `p=none` and tighten it to `quarantine` after two
weeks of clean reports. To verify, send a message to a Gmail address and choose *Show original*. You want
SPF, DKIM and DMARC all to say **PASS**.

---

## 1. FEC rate-limit increase — superseded

Elevated access was not granted (reported 2026-10-31). It no longer matters. FEC bulk ZIPs need no key, so
the 60-hour API backfill becomes one container pass, and the API is used only for daily deltas at the
default 1,000 req/hr. See `docs/plans/2026-10-31-cloudflare-platform-gap-analysis.md` §5.

---

## 2. Separate `api.data.gov` keys — done

- **FEC** → `dan@democracy.watch`
- **Congress.gov** → `dhenley@utexas.edu`

Two keys, two budgets: api.data.gov limits apply across every API that shares a key. Store them as Worker
secrets (`wrangler secret put CONGRESS_API_KEY`, `FEC_API_KEY`), never in `.env`.

> **For a company, consider re-registering the Congress.gov key under `dan@democracy.watch`** once §0 is
> done. The company's data access shouldn't depend on a university account that can lapse.

---

## 3. Attorney intro + entity — now the critical path

**Book a media-law attorney with startup and entity experience for a 60–90 minute intro call.** Three things
depend on it: insurance binds to an entity, Stripe and a business bank account need one, and two of the
data-source rules below decide what the paid products may legally contain.

Scope, in priority order:

1. **Entity.** A PBC (the README already says so) or an LLC that can convert later; Delaware or Texas. The
   constraints from the 2026-11-04 decision are solo, self-funded, and venture-optional. Keep the door open
   cheaply: no exclusive data deals, and a structure that can take investment later.
2. **FEC sale-or-use rule** (52 U.S.C. § 30111(a)(4), 11 C.F.R. § 104.15) as applied to the paid API, the
   datasets and the services deliverables. *Position to test:* paid products carry **no individual
   contributor names or addresses**; contributions are aggregated to employer, industry or geography. Is
   that sufficient? Is AI industry coding of individual contributions inside a paid dataset a problem?
3. **EIGA § 13107** (personal financial disclosures). *Position to test:* disclosure-derived data appears
   **only on the free public site, never in any paid product.** Confirm that, and confirm that a for-profit
   still qualifies for the news-and-communications-media exception.
4. **Rights in source media for a commercially licensed corpus.** Floor video is produced by the House and
   Senate. Committee video is mixed. Some coverage is C-SPAN-produced. Then there are Internet Archive
   broadcast captions, campaign sites and social video. Which of these can go into a licensed dataset as
   text, and which only as a pointer (source ID + timecode)?
5. **Services contract template.** Scope by a client-approved manifest. Deliverables are AI-assisted,
   source-linked and not warranted complete. The client verifies before publication. We retain the derived
   data; the client gets a licence plus an optional 30–90-day embargo. Include a limitation of liability.
6. **Corpus licence template** for AI-lab and research buyers: non-exclusive, provenance per record, and
   source terms passed through, including no-training clauses where a source requires them.
7. *Carried over:* claim taxonomy, corrections and right-of-reply policy. These only matter if Q1 keeps
   verdicts.

---

## 4. Insurance — two configurations, AI pipeline fully disclosed

> Insurance is the largest recurring line in the product, roughly 6× infrastructure, and the policy is
> claims-made, so a pause costs coverage. **Ask for two quotes.** The price gap between (A) and (B) is direct
> input to decision Q1. A decline on (B) settles Q1. A decline on (A) means the records-only ledger is the
> permanent product.

**Brokers to approach:** specialty media and tech E&O brokers (Hiscox, Chubb, Axis), plus any broker who
places media liability for small digital publishers. Ask each the same questions. Get quotes now; bind once
the entity exists.

**Disclose fully and don't soften anything. A policy obtained on an incomplete description is not a policy.**
Don't send until the bracketed line is true of what you will actually build.

> I'm seeking quotes for media liability / publishers' E&O and, if you place it, technology / professional
> E&O, for a small company that is being formed now. Single operator.
>
> **The business has three activities:**
>
> 1. **A free public website** (democracy.watch) publishing (a) public records verbatim: congressional
>    roll-call votes, bill metadata and FEC campaign-finance aggregates; and (b) verbatim quotes of public
>    statements by candidates and members of Congress, each with a source link, an archived snapshot and a
>    timecode.
> 2. **Data products:** paid API access and licensed datasets built from the same material.
> 3. **Research services:** fixed-price runs of our extraction pipeline over a client-approved list of a
>    member's public speeches, delivered as timestamped, source-linked statements. Clients are newsrooms and
>    universities, who may publish their own work based on the deliverable.
>
> **How statements are produced — please read this carefully, it is central to the risk.** Statements are
> extracted from public text, and from transcribed audio and video, using large language models and
> automated speech recognition. Every published or delivered statement carries its evidentiary basis: the
> verbatim quote, a link to an archived source, a timecode and a stated extraction confidence.
> [CONFIRM BEFORE SENDING: every quote is checked mechanically against the source transcript, and statements
> below a confidence threshold are not published.] Client contracts describe deliverables as AI-assisted,
> source-linked and not warranted complete, with the client responsible for verification before
> publication.
>
> **Please quote two configurations. The difference will decide a product question.**
>
> - **(A) Descriptive only.** Statements are shown beside the related votes with **no label** saying whether
>   the member acted consistently. No evaluative claims, no rankings, no scores.
> - **(B) With evaluative findings.** Everything in (A), plus roughly 30–60 published findings a month that a
>   named member did or did not vote consistently with a stated commitment. A human reviews every finding
>   before publication. The member's office gets a pre-publication notice with a 7-business-day response
>   window, and its response is published verbatim. There is a public corrections index that keeps prior
>   versions, and the methodology is public and versioned.
>
> **Questions:**
> (a) Is AI-assisted analysis or speech-recognition output excluded or sub-limited under your form?
> (b) What are the retroactive-date and tail terms? If I pause the project but leave the archive published,
>     what coverage lapses?
> (c) Does the pre-publication notice process in (B) affect pricing?
> (d) Does the media policy respond to claims arising from a client's publication of our deliverable, or is
>     that a separate tech E&O policy?
> (e) Do you require particular terms in client contracts (limitation of liability, indemnity) as a
>     condition of coverage?

---

## 5. Internet Archive — TV News Archive caption files

> This gates Phase 6 broadcast coverage. Caption files carry `access-restricted-item=true` and return HTTP 403.
> There is no published program and no SLA. It's a relationship, not an API signup, so it needs the longest
> lead time of anything here. **The commitment below has a cost:** archive-derived text never appears in
> anything licensed to a third party, client deliverables included, so broadcast statements reach clients
> and corpus buyers as pointers only. That is the price of a credible yes.

**To:** `info@archive.org` (and the TV News Archive contact form)
**Subject:** Research access request — TV News Archive caption files

> Hello,
>
> I'm seeking guidance on research access to caption and transcript files in the TV News Archive.
>
> **The project:** democracy.watch, a nonpartisan site that shows what members of Congress and candidates have
> said about public policy beside how they later voted. I want to be clear up front that it's a for-profit
> company. The voter-facing site is free, and what I'd use archive material for there is citation, not
> resale.
>
> **What I'm asking about:** programmatic access to caption files for congressional debate and candidate
> coverage. Item metadata via `advancedsearch.php` and `/metadata/` is openly available and I already use
> it; the caption files themselves are access-restricted and return 403.
>
> **What I would and would not do**, and would commit to in writing:
>
> - quote briefly, with attribution, a timecode and a link back to the archive item, so any reader can check
>   the quote against your copy;
> - **not** train or fine-tune any model on archive content;
> - **not** include archive caption text in any dataset or deliverable I provide to anyone else. Where a
>   statement comes from the archive, those carry only a pointer (the item identifier and timecode), never
>   the text.
>
> If there's an established process for this, or a commercial arrangement you would prefer, I'd be glad to
> hear it. If the answer is simply no, I'd be grateful to know that too, because it decides whether a whole
> component of the project gets built.
>
> Thanks for the archive, and for your time.
> Daniel Henley · democracy.watch

---

## 6. Vote Smart — Political Courage Test API quote

> This is the only structured, candidate-authored position data that covers **challengers**. Access is now
> sales-gated with undisclosed fees. A $500/yr answer and a $25,000/yr answer imply different products.
> Ask for both uses separately, because "site only" is a perfectly good outcome.

**Subject:** API access and pricing — Political Courage Test data

> Hello,
>
> I'd like a quote for programmatic access to Political Courage Test responses.
>
> I'm building democracy.watch, a nonpartisan site that shows candidates' stated policy positions beside
> their voting records. It's a for-profit company: the voter-facing site is free, and revenue comes from data
> licensing and research services. As far as I know, PCT responses are the only structured,
> candidate-authored position data that covers challengers as well as incumbents, which makes them uniquely
> valuable for this comparison.
>
> **What I'd need:** current-cycle federal candidate responses, ideally with historical cycles for
> longitudinal comparison. Every derived page would attribute Vote Smart and link back to the source record.
>
> **Pricing, in two parts:** (1) display on the free public site only; and (2) whether PCT-derived data may
> appear in paid products, such as an API or research datasets, and on what terms. If (2) is off the table
> or priced separately, that's useful to know; I'd keep PCT data on the free site.
>
> Thanks,
> Daniel Henley · democracy.watch

---

## 7. Market validation — five emails

These test the riskiest assumption in the revenue model: that a state newsroom or a research lab will pay
$10–25K for a delegation run. The drafts, the recipient mix and the scoring rule are in
**`docs/phase-0-validation-emails.md`**. Send them only after §0 passes.

---

## Exit criteria

Record answers here as they arrive:

- [ ] **Mail auth** — SPF / DKIM / DMARC all PASS on a test message: `____`
- [x] **api.data.gov** — two keys: FEC → `dan@democracy.watch`; Congress.gov → `dhenley@utexas.edu`
- [x] **FEC** — elevated tier not granted (2026-10-31); superseded by bulk files
- [ ] **Attorney** — call booked: `____` · entity decision: `____` · formed: `____`
- [ ] **Insurance** — (A) `$____` / `$____` / `$____` · (B) `$____` / `$____` / `$____` · AI exclusion? `____`
      · *(decline on B ⇒ Q1 is "no verdicts" permanently; decline on A ⇒ the records-only ledger is the permanent product)*
- [ ] **Internet Archive** — response: `____` · *(no ⇒ Phase 6 uses floor and committee video only; the services product drops archived broadcast)*
- [ ] **Vote Smart** — site only: `$____/yr` · paid products: `$____/yr` or excluded · *(sets Phase 4 challenger coverage)*
- [ ] **Validation** — sent: `__/5` · strong signals: `__/5` · *(see the scoring rule in that doc)*
