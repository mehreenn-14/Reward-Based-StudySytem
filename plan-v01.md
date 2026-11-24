# plan.md — Version 01

**Date:** 2026-11-24 | **Deadline:** 27 November 2026 (check the exact time in the D4 brief) | **Status:** Stage 2 in progress, no slice started

plan.md is a living artefact. Every change creates a new saved version (`plan-v02.md`, `plan-v03.md`, …) or a retrievable Git commit, and the version history at the bottom is updated.

---

## 1. Product objective

A web-based study platform for Students (client: Palwasha Atif) who struggle with time management and low motivation. Students organise their studies in one system that connects work to rewards:

- Tasks, a study timer and streaks.
- **Points** (reset every UTC month) drive a live leaderboard and can be staked in challenges.
- **Coins** (never reset, no cap) are earned by completing Tasks and studying, and are spent on Rewards from the Student's own Reward Store.
- Email reminders and Long-Term Goals support consistency.

Source: Deliverable 1 summary and PRD Revision 3 (`validatedPRD.md`).

## 2. Project context

| Document | Status |
|---|---|
| `validatedPRD.md` (Revision 3) | Agreed by the team |
| `ADR-001` to `ADR-006` | Accepted (2026-11-24) |
| `architecture.md`, `agents.md` | Updated to match the PRD and ADRs (2026-11-24) |

Technology (ADR-006): TypeScript on Node.js, Express, React with Vite, PostgreSQL with the `pg` driver (no ORM), Vitest and supertest, Supabase Auth, Brevo (free plan) with a console/log adapter, local hosting.

## 3. Implementation assumptions and open issues

**Assumptions**
- One application instance, hosted locally (ADR-001, ADR-006).
- Internet access is available for Supabase Auth and Brevo (CON-002).
- The free plans suit development and the demonstration only (ADR-005).
- All PRD open questions are closed in Revision 3.

**Open issues**
| # | Issue | Handling |
|---|---|---|
| 1 | Stage 2 review of the context by the AI agent has not been done yet | Do it first; record findings and any context changes in `plan-v02.md` |
| 2 | The Economy interface contract and its stub are not written yet | Written in S0 and agreed by all three members before any slice starts |
| 3 | Library for verifying JWTs, library for sending through Brevo, lint and formatting tools are not decided | Raise through `agents.md` §10 when needed |
| 4 | Local PostgreSQL install or Docker Compose is not chosen | Decide in S0 and record in the README |
| 5 | Brevo sender verification and Supabase project setup must be done before S1 and S13 | Mehreen, on 24 Nov |
| 6 | Supabase free projects pause after a week of inactivity | Keep the project active before the demo |
| 7 | Exact deadline time | Check the D4 brief |

## 4. Team and ownership

| | Mehreen (A) | Tehreem (B) | Fatima (C) |
|---|---|---|---|
| Services | User, Task, Reward, Reminder | Economy | Study, Challenge |
| Slices | S1, S2, S3, S8, S9, S10, S13, S15 | S4, S11, S12, Economy side of S14a/S14b | S5, S6, S7, S14a, S14b |
| Extra | plan.md and versions, README, run instructions, Supabase and Brevo setup | Testing-evidence table, quality-gate checklist, instruction manual (NFR-001) | Final report with CCP analysis, Group Contribution Log |

Cross-review (who gives the Accept / Revise / Reject decision on the others' slices): Mehreen reviews Fatima's, Fatima reviews Tehreem's, Tehreem reviews Mehreen's.

## 5. Vertical slices

| ID | Slice (what the Student can do) | Requirements | Lead | Depends on | Mode | Priority | Status |
|---|---|---|---|---|---|---|---|
| S0 | Walking skeleton: scaffold, migrations, clock, transaction helper, test setup, UI shell, Economy interface and stub | ADR-006 | All | none | HITL | 1 | Not started |
| S1 | Sign up, sign in, display name, timezone | CON-001, BR-017 | A | S0 | HITL | 1 | Not started |
| S2 | Create Tasks (date only), set and change priority | FR-002, FR-003 | A | S1 | AFK | 1 | Not started |
| S3 | Complete a Task; see Pending, Completed or Overdue | FR-001, FR-012 | A | S2 | HITL | 1 | Not started |
| S4 | Wallet, ledger, Task award; see Points and Coins (`createWallet`, `award`, `spendCoins`) | FR-006 (Tasks), BR-013, BR-014 | B | S0 | HITL | 1 | Not started |
| S5 | Study timer: start, pause, stop, confirmation, interruption, midnight split | FR-004, NFR-003, BR-019 | C | S1 | HITL | 1 | Not started |
| S6 | Studying earns Coins and Points at each pause or stop | FR-006 (study), BR-015 | C (B reviews) | S4, S5 | HITL | 1 | Not started |
| S8 | Reward Store: create, edit, delete | FR-013, BR-016 | A | S1 | AFK | 1 | Not started |
| S9 | Buy a Reward with confirmation, repeat-safe | FR-008, BR-012 | A (B reviews) | S4, S8 | HITL | 1 | Not started |
| S11 | Live leaderboard: top 10 plus own row | FR-007, NFR-004 | B | S4, S1 | HITL | 1 | Not started |
| S7 | Streaks | FR-005, BR-005 | C | S5 | AFK | 2 | Not started |
| S12 | Monthly reset (UTC) | FR-009, BR-007 | B | S4 (hook in S14b) | HITL | 2 | Not started |
| S13 | Email reminders: one-off, daily, retries | FR-011, BR-020 | A | S1 | HITL | 2 | Not started |
| S14a | Challenges: send, accept with escrow, reject, cancel, restrictions | FR-010, BR-008 to BR-010, BR-018 | C (B: Economy side) | S1, S4 | HITL | 2 | Not started |
| S14b | Challenge settlement: winner, tie | BR-010, BR-011 | C (B: Economy side) | S14a | HITL | 2 | Not started |
| S10 | Long-Term Goals | FR-014 | A | S1 | AFK | 2 | Not started |
| S15 | Account deletion (integration slice) | Open Question 7 decision, BR-010 | A | S1, S2, S5, S8, S10, S13, S14a/b | HITL | 3 | Not started |
| S16 | Final validation, manual, report | NFR-001, CCP, Gate 5 | All | all | n/a | 3 | Not started |

Priority 1 is the core earn, spend and rank loop. If time runs short, record the cut in the next plan version and update the PRD so the documents do not drift from the product.

### Acceptance criteria and key checks

Each slice is accepted against the PRD criteria listed. "Key checks" are the negative, EP and BVA cases to run where they are meaningful.

| Slice | PRD criteria | Key checks |
|---|---|---|
| S1 | AC-015, AC-019 | Visitor without an account is blocked; display name of 2, 3, 20 and 21 characters; duplicate name in a different case rejected |
| S2 | AC-002, AC-003 | Title of 0, 1, 100 and 101 characters; past, present and future dates; priority change on a Pending Task saved |
| S3 | AC-001, AC-012 | A completed Task cannot be un-completed or edited; Pending at 23:59 on the target day and Overdue after local midnight; moving an Overdue Task to a later day makes it Pending |
| S4 | AC-006 | High, Medium, Low give 30, 20, 10 Coins and 5 Points exactly once; repeated request changes nothing; each balance equals the sum of its ledger rows |
| S5 | AC-004, AC-014, AC-022 | A second active session is rejected; confirmation at 180 minutes and stop after the 5-minute timeout; 30 minutes before and 20 after midnight count toward their own Days; interrupted session counted to the last heartbeat |
| S6 | AC-006, AC-022 | 45 minutes in a Day gives 15 Coins and 7 Points in total; a later pause pays only the difference; a repeated request pays nothing |
| S7 | AC-005 | Streak threshold evaluated over the local Day |
| S8 | AC-016 | Title of 1 and 100 characters; cost of 9 rejected and 10 accepted; a cost change affects only later purchases |
| S9 | AC-008 | Cancelling the confirmation changes no balance; enough Coins deducts the cost and keeps the Reward; too few Coins is rejected; a repeated request charges once; two simultaneous purchases with Coins for only one |
| S10 | AC-017 | Goal saved and shown; no Points or Coins earned |
| S11 | AC-007, NFR-004 | Update within 5 seconds; top 10 plus own row; ties share a rank; only rank, display name and Total Points shown |
| S12 | AC-009 | Reset runs exactly once; Coins unchanged; no challenge still holds staked Points |
| S13 | AC-011, AC-021 | Message of 1 and 100 characters; the 11th schedule rejected; failed send retried, then an in-app notice |
| S14a | AC-010, AC-020 | Self-challenge rejected; second open challenge between the same two rejected; accept needs enough Points for both; two simultaneous accepts; wager of 0 and 1 |
| S14b | AC-010 | Winner receives 2×wager; tie returns each wager; only Points earned between acceptance and deadline count |
| S15 | PRD Open Question 7 resolution | Open challenges cancelled and wagers returned; personal data cleared; ledger kept without personal data; Student leaves the leaderboard |
| S16 | Gate 5 | Main flows end to end; important edge cases; NFR-004 measured |

## 6. Order and schedule

| Day | Plan |
|---|---|
| Tue 24 Nov | Stage 2 review with the agent → `plan-v02.md`; README; Supabase and Brevo setup; S0; start S1, S4, S5 |
| Wed 25 Nov | S2, S3, S6, S8, S11, S12 |
| Thu 26 Nov | S9, S13, S14a, S14b, S7, S10, S15; integration; Gates 4 and 5 |
| Fri 27 Nov | Buffer, final validation, report, demo preparation |

## 7. Dependencies and contract rules

- **S4 comes first.** It delivers `createWallet`, `award` and `spendCoins`. Until it is merged, A and C build against the stub written in S0.
- **Replacing a stub is part of the slice.** When S4 merges, A switches S1 and S3 over and C switches S6 over. Each switch is recorded as integration evidence.
- **Economy contract:** agreed by all three in S0 and changed only after telling the others.
- B reads `user_profiles` directly for display names in the leaderboard, as ADR-004 allows, so S11 needs A's table only.
- The scheduler (settle challenges, then reset) is built by B in S12; it starts by resetting only and adds `settleDue` when C finishes S14b.
- Each member writes migrations only for their own tables, with timestamped names.

## 8. Implementation loop and quality gates (for every slice)

Loop: select slice → load context → refine criteria and tests → choose HITL or AFK → AI implements → run checks → human review (Accept / Revise / Reject) → integrate → update plan.

| Gate | When | Pass condition |
|---|---|---|
| 1 Slice readiness | Before implementation | Scope, requirements and acceptance criteria are clear |
| 2 Functional verification | After implementation | Core behaviour and important negative, EP and BVA cases pass |
| 3 Architecture check | Before integration | No violation of the ADRs, `agents.md` or constraints |
| 4 Regression and integration | Before acceptance | Earlier accepted slices still work |
| 5 Final product check | After all slices | Main flows, edge cases and selected NFRs work |

## 9. Evidence

- **Workflow Evidence Log:** each member records their own slices: requirement, lead, acceptance criteria, mode, chat reference, iterations, test result, decision, major issue, plan version, integration status.
- **Testing evidence:** table of slice, test type, input, expected, actual, pass or fail (Tehreem keeps the shared table).
- **Group Contribution Log** (Fatima), plus at least one clearly recorded rejected or revised AI output.

## 10. Version history

| Version | Date | Change |
|---|---|---|
| v01 | 2026-11-24 | First plan, drafted from PRD Revision 3, ADR-001 to ADR-006 and the agreed division of work. The Stage 2 agent review of the context is still to be done and will be recorded in v02. |
