# Phase 0 · Market validation — five emails

**Purpose:** test the riskiest assumption in the revenue model (`docs/phases/PHASE_5_MONETIZATION.md`):
**that a state newsroom or a research lab will pay $10–25K for a delegation run.** This was reasoned out,
never tested. These emails cost no build hours and answer it.

## Before sending — three prerequisites

1. **Mail authentication passes** (`phase-0-correspondence.md` §0). Without it, cold email from
   `@democracy.watch` goes to spam.
2. **democracy.watch no longer 500s.** Every recipient will click the link. The live site still serves the
   pre-pause app, with `/members` and `/bills` erroring. A clean holding page (migration step M0) is
   enough. A broken site is not.
3. *(Optional, ~2 hours, recommended)* **A one-page sample deliverable.** Build it by hand from the
   Congressional Record (text, no audio) for **one Republican and one Democratic member, side by side**, in
   the exact deliverable format: statement, timestamp/page, source link, policy area, related roll calls.
   It makes the email concrete and shows the symmetry rather than claiming it.

## Who gets them

Five recipients, one person per organization: the data editor, politics or Washington editor, or lab
director. Not a general inbox.

| # | Type | Pick for | Examples (verify the right contact) |
|---|---|---|---|
| 1 | State newsroom | A **mostly Republican** mid-size delegation (5–10 members) | Oklahoma Watch · Mississippi Today · The Salt Lake Tribune |
| 2 | State newsroom | A **mostly Democratic** mid-size delegation | The Connecticut Mirror · Oregon Capital Chronicle · The Baltimore Banner |
| 3 | University lab | Nonpartisan by position, uses congressional data | Stanford **Big Local News** (also a possible distribution partner) · MIT Election Data + Science Lab |
| 4 | University lab | A warm intro | A UT Austin unit: Center for Media Engagement, or the Annette Strauss Institute |
| 5 | Research / documentary | Needs one member's full spoken record | A documentary research team, or a political scientist whose published work uses congressional floor speech (find via Google Scholar) |

**Why the newsroom pair is split by delegation:** the first customer shapes how the company is seen. One
red-delegation buyer and one blue-delegation buyer test the market *and* the neutrality story at the same
time. **Why mid-size:** the $10–25K band holds for 5–10 members. Texas, California, Florida and New York
are priced per member.

## The drafts

Under 150 words each. One personalized line at the top, nothing attached except the optional sample, no
deck.

### A — State newsroom

**Subject:** Every on-the-record statement by [State]'s delegation, beside their votes

> Hi [Name],
>
> [One line: a specific story of theirs this would have helped.]
>
> I'm building democracy.watch, a nonpartisan company that shows what members of Congress have said beside
> how they voted. The voter site is free. Before I build a paid research service, I'd value two minutes of
> your judgment.
>
> The service: for a fixed price, we run our pipeline over every public speech by [State]'s delegation in a
> given Congress (floor, committee and archived broadcast), working from a source list you approve first.
> You get timestamped, source-linked statements, each mapped to a policy area and to the related roll-call
> votes. No verdicts and no scores: the receipts, not a judgment.
>
> For a delegation [State]'s size I expect roughly $[10–25K]. The first runs would happen in 2027.
>
> 1. Would [Outlet] pay that, say for an election year or a beat?
> 2. If not, what makes it a no: price, timing, trust in AI extraction, something else?
> 3. Who else should I ask?
>
> A one-line reply is plenty.
>
> Daniel Henley · democracy.watch

### B — University lab

**Subject:** A source-linked corpus of congressional speech, linked to votes — would your lab pay for one?

> Hi [Name],
>
> [One line: a paper or project of theirs this connects to.]
>
> I'm building democracy.watch, a nonpartisan company that shows what members of Congress have said beside
> how they voted. Before I build a paid research service, I'd value your judgment.
>
> The service: for a fixed price, we run our pipeline over every public speech by a set of members you
> choose, for the Congresses you choose (floor, committee and archived broadcast), working from a source
> list you approve first. You get timestamped, source-linked statements with speaker attribution,
> confidence scores, policy-area codes, related roll calls and a versioned methodology. No verdicts.
>
> I expect roughly $2–5K per member-Congress. The first runs would happen in 2027.
>
> 1. Would your lab pay that from a grant or project budget?
> 2. Would you need the right to publish the data for replication?
> 3. What would make it a no, and who else should I ask?
>
> Daniel Henley · democracy.watch

### C — Research / documentary

**Subject:** [Member]'s full spoken record, searchable by topic and linked to votes

> Hi [Name],
>
> [One line: their project.]
>
> I'm building democracy.watch, a nonpartisan company that shows what members of Congress have said beside
> how they voted. Before I build a paid research service, I'd value your judgment.
>
> The service: for a fixed price, we process every public speech by one member over a period you choose
> (floor, committee and archived broadcast), from a source list you approve first. You get every statement
> timestamped and linked to its source clip, mapped to a policy area and to the related votes. No verdicts.
>
> I expect roughly $2–5K per member for one Congress. The first runs would happen in 2027.
>
> 1. Would that be worth paying for on a project like yours?
> 2. If not, what makes it a no?
> 3. Who else should I ask?
>
> Daniel Henley · democracy.watch

## Don't

- **Don't offer a free pilot.** It's services hours given away, and it tests nothing about willingness to
  pay.
- Don't mention AI-lab licensing. It's a different buyer and a distracting question for this one.
- Don't send to two people at the same organization.
- Don't call it non-commercial (`phase-0-correspondence.md` explains why).

## Scoring

| Signal | Counts as | Examples |
|---|---|---|
| **Strong** | Evidence of willingness to pay | Names a budget or a price they'd pay · asks for a sample · proposes a specific member or delegation · asks about timing to fit a real project |
| **Weak** | Politeness | "Interesting, keep me posted" |
| **Negative** | Still valuable | Explains why not. **Record the reason verbatim**, because it's the most useful answer you'll get |
| **No reply** | — | One follow-up after 10 days, then count it as no reply |

## Decision rule

Send five. If none is strong, send five more to new names. That matches the Phase 5 kill criterion of ten
sends.

| Strong signals out of 10 | Means | Do |
|---|---|---|
| **2 or more** | The bridge exists | Keep a short waitlist; ask the strongest for a letter of intent; build the sample deliverable properly |
| **1** | Ambiguous | Ask that one for a letter of intent or a deposit. Money is the only unambiguous signal |
| **0** | No bridge | Self-fund the corpus; Floor + Anchor only. Check whether the negatives share one reason, which may be fixable |

## Tracker

| # | Org | Contact | Sent | Follow-up | Signal | What they said |
|---|---|---|---|---|---|---|
| 1 | | | | | | |
| 2 | | | | | | |
| 3 | | | | | | |
| 4 | | | | | | |
| 5 | | | | | | |
