# plan.md — Version 14

**Date:** 2026-11-29 | **Deadline:** 29 November 2026 (check the exact time in the D4 brief) | **Status:** S0, S1, S2, S3, S4, S5, S6, S7, S8, S9, S10, S11, S12, S13, S14a/S14b, S15, S17 done.

plan.md is a living artefact. Every change creates a new saved version (`plans/plan-v14.md`, …) or a retrievable Git commit, and the version history at the bottom is updated.

---

## 1. Product objective

A web-based study platform for Students (client: Palwasha Atif) who struggle with time management and low motivation. Students organise their studies in one system that connects work to rewards:

- Tasks, a study timer and streaks.
- **Points** (reset every UTC month) drive a live leaderboard and can be staked in challenges.
- **Coins** (never reset, no cap) are earned by completing Tasks and studying, and are spent on Rewards from the Student's own Reward Store.
- Email reminders, Long-Term Goals and private Personal Wall Notes support consistency.

Source: Deliverable 1 summary and PRD Revision 5 (`validatedPRD.md`).

## 2. Project context

| Document | Status |
|---|---|
| `validatedPRD.md` (Revision 5) | Updated 2026-11-29: FR-015, BR-023 and AC-025 Personal Wall Notes; AC-024 includes notes |
| `ADR-001` (revision 5), `ADR-002` to `ADR-005` (revision 4), `ADR-006` (revision 2), `ADR-007` | Accepted (2026-11-29) |
| `architecture.md`, `AGENTS.md` | Regenerated to match PRD Revision 5 and ADR-007 (2026-11-29) |

Technology (ADR-006): TypeScript on Node.js, Express, React with Vite, PostgreSQL with the `pg` driver (no ORM, timestamp-prefixed migrations), Vitest and supertest, Supabase Auth through `@supabase/supabase-js`, JWT verification with `jose`, Brevo (free plan) with a console/log adapter, local hosting.

## 3. Implementation assumptions and open issues

**Assumptions**
- One application instance, hosted locally (ADR-001, ADR-006).
- Internet access is available for Supabase Auth and Brevo (CON-002).
- The free plans suit development and the demonstration only (ADR-005).
- All PRD open questions are closed (Revision 4); Revision 5 records the approved Personal Wall Notes feature.
- Technical abuse-prevention safeguard (not in PRD): Long-Term Goal text is limited to 1–500 trimmed characters (`GOAL_TEXT_MIN_LENGTH = 1`, `GOAL_TEXT_MAX_LENGTH = 500`); PRD FR-014 states "free text" with no upper bound.
- Personal Wall Notes (PRD Revision 5, ADR-007): a dedicated `WallNoteService` owns `wall_notes`; up to 10 private, trimmed 1–500-character notes per Student; an advisory lock makes the create limit safe under concurrency; account deletion removes notes in its transaction.
- S13 approved implementation assumptions and recorded ADR-005 deviation: `reminder_schedules.recipient_email` and `RequestContext.userEmail` (populated by auth middleware alongside `userId` and `userTimezone`) are used so `ReminderService` sends to the registered email without violating `ADR-001` (no `ReminderService → UserService` call and no undocumented read of `user_profiles`); one-off reminders already in the past (`<= clock.now()`) are rejected; non-existent DST spring-forward local times map to the first valid instant after the gap and ambiguous fall-back times use the first occurrence; failure notices use `POST /api/reminders/notices` (honouring `ADR-005`'s "No GET route changes data" rule); Brevo uses Node's built-in `fetch` with a 15-second `AbortSignal` timeout (`BREVO_TIMEOUT_MS = 15_000`) and no extra library.
- S15 approved implementation decisions: provisioning runs idempotently inside `UserService.signUp` and `UserService.signIn` (strictly after the external auth-provider call, outside any DB transaction) and `auth.middleware.ts` resolves active profiles via `UserService.getActiveByAuthSubject`, so clearing `auth_subject = NULL` on account deletion immediately rejects old unexpired JWT cookies with `401 UNAUTHORIZED` without re-provisioning a deleted account; `DELETE /api/profile` returns `200 { deleted: true }` and clears both HttpOnly auth cookies on DB commit even if `AuthGateway.deleteUser` fails afterwards (recording a non-PII `ACCOUNT_DELETION_PROVIDER_FAILED` alert via `ReminderService.recordAlert`); incomplete profiles remain restricted to `/api/me` and `/api/profile/setup` (`409 PROFILE_INCOMPLETE` on `DELETE /api/profile` until setup finishes).
- S6 approved implementation decisions and recorded deviations (`evidence/S6.md`): forward-only migration `202611281200_add_study_payments_day_minutes_total.sql` adds `day_minutes_total INTEGER NOT NULL DEFAULT 0 CHECK (day_minutes_total >= 0)` while keeping the merged S5 migration's `coins_paid` and `points_paid` column names (storing cumulative Day totals, differing from ADR-003's `coins_total_paid`/`points_total_paid`) so merged migrations and S15 tests stay untouched; interrupted and timed-out sessions are finalised and paid inside `GET /api/study/sessions/current` (inherited from S5, deviating from ADR-005's "No GET route changes data" rule); `StudyService.finalizeTimedOut()` pays timed-out sessions atomically but has no periodic scheduler caller until S12 lands.

**Open issues**

| # | Issue | Handling |
|---|---|---|
| 1 | Stage 2 review of the context by the AI agent | **Done 2026-11-24.** Findings and resolutions are in §11 |
| 2 | The Economy interface contract and its stub | **Done in S0** (signatures are in ADR-002) and agreed by all three members before any slice starts |
| 3 | Library for sending through Brevo, lint and formatting tools | **Brevo resolved in S13:** uses Node's built-in `fetch` against Brevo's REST API (no extra library added). Lint/formatting tools remain undecided — raise through `AGENTS.md` §10 only if needed. (`jose` and `@supabase/supabase-js` are decided, ADR-006, and added in S1) |
| 4 | Local PostgreSQL install or Docker Compose | **Done in S0:** local PostgreSQL installation recorded in the README |
| 5 | Brevo sender verification and Supabase project setup must be done before S1 and S13 | **Supabase done in S1** (asymmetric `ES256` JWKS verified, redirect URLs configured); S13 implemented with `EMAIL_ADAPTER=console` default and mocked-fetch Brevo adapter tests — Brevo sender verification needed only for Mehreen's manual live smoke test |
| 6 | Supabase email: Brevo as custom SMTP, or email confirmation turned off for the demonstration (ADR-005) | **Decided in S1:** email confirmation turned off in Supabase. Brevo SMTP is needed only if non-team Students must receive recovery emails |
| 7 | Supabase free projects pause after a week of inactivity | Keep the project active before the demo |
| 8 | Exact deadline time | Check the D4 brief |

## 4. Team and ownership

| | Mehreen (A) | Tehreem (B) | Fatima (C) |
|---|---|---|---|
| Services | User, Task, Reward, Reminder, WallNote (shared with team) | Economy | Study, Challenge |
| Slices | S1, S2, S3, S8, S9, S10, S13, S15, S17 (All) | S4, S11, S12, Economy side of S14a/S14b, S17 | S5, S6, S7, S14a, S14b |
| Extra | plan.md and versions, README, run instructions, Supabase and Brevo setup | Testing-evidence table, quality-gate checklist, instruction manual (NFR-001) | Final report with CCP analysis, Group Contribution Log |

**Cross-review.** The decision (Accept / Revise / Reject) is given by one reviewer per member: Mehreen reviews Fatima's slices, Fatima reviews Tehreem's, Tehreem reviews Mehreen's. Where a slice uses the Economy service (S6, S9, S14a, S14b), Tehreem also gives a written check of the Economy interaction. It is recorded in the Workflow Evidence Log but is not the decision.

## 5. Vertical slices

| ID | Slice (what the Student can do) | Requirements | Lead | Depends on | Mode | Priority | Status |
|---|---|---|---|---|---|---|---|
| S0 | Walking skeleton: scaffold; migration runner and baseline migration (`user_profiles`, `wallets`, `economy_transactions`); clock; transaction helper with `tx.afterCommit`; test setup; UI shell; Economy interface and stub; dev auth stub (injects `user_id` and timezone); README choices | ADR-001, ADR-002, ADR-006 | All | none | HITL | 1 | Done |
| S1 | Sign up, sign in, sign out, password recovery, profile setup (unique display name, timezone), timezone change limited to once per 24 hours | CON-001, BR-017, AC-023 | A | S0 | HITL | 1 | Done |
| S2 | Create Tasks (date only); change priority of a Pending Task; change the target date of a not-completed Task | FR-002, FR-003, BR-006, BR-022 | A | S1 | AFK | 1 | Done |
| S3 | Complete a Task; see Pending, Completed or Overdue; completed Task cannot be edited | FR-001, FR-012 | A | S2 | HITL | 1 | Done |
| S4 | Wallet, ledger, Task award; see Points and Coins (`createWallet`, `award`, `spendCoins`, `isProcessed`, guarded reset inside awards) | FR-006 (Tasks), BR-013, BR-014 | B | S0 | HITL | 1 | Done |
| S5 | Study timer: start, pause, resume, stop, confirmation and timeout, interruption, midnight split into segments | FR-004, NFR-003, BR-019 | C | S0 (dev auth stub), then S1 | HITL | 1 | Done |
| S6 | Studying earns Coins and Points at each pause or stop (per Day, `study_payments`) | FR-006 (study), BR-015 | C | S4, S5 | HITL | 1 | Done |
| S8 | Reward Store: create, edit, delete | FR-013, BR-016 | A | S1 | AFK | 1 | Done |
| S9 | Buy a Reward with confirmation, repeat-safe | FR-008, BR-012 | A (Economy check by B) | S4, S8 | HITL | 1 | Done |
| S11 | Live leaderboard: top 10 plus own row | FR-007, NFR-004 | B | S4, S1 | HITL | 1 | Done |
| S7 | Streaks: set minimum, derived streak | FR-005, BR-005, BR-021 | C | S5 | AFK | 2 | Done |
| S12 | Scheduler (settle, reset, finalise timed-out sessions) and monthly reset (UTC) | FR-009, BR-007 | B | S4 (settle hook in S14b, finalise hook in S5) | HITL | 2 | Done |
| S13 | Email reminders: one-off, daily, rolling queue, retries, expiry, notice, timezone change | FR-011, BR-020 | A | S1 | HITL | 2 | Done |
| S14a | Challenges: send (lookup by display name), accept with escrow, reject, cancel, restrictions | FR-010, BR-008 to BR-010, BR-018 | C (Economy check by B) | S1, S4 | HITL | 2 | Done |
| S14b | Challenge settlement: winner, tie | BR-010, BR-011 | C (Economy check by B) | S14a | HITL | 2 | Done |
| S10 | Long-Term Goals | FR-014 | A | S1 | AFK | 2 | Done |
| S15 | Account deletion (integration slice) | AC-024, BR-010 | A | S1, S2, S5, S8, S10, S13, S14a/b | HITL | 3 | Done |
| S17 | Personal Wall Notes: private dashboard CRUD, concurrent-safe 10-note limit, account-deletion cleanup | FR-015, BR-023, AC-025, AC-024, ADR-007 | B | S1, S15 | HITL | 2 | Done |
| S16 | Final validation| NFR-001, Gate 5 | All | all, S17 | n/a | 3 | Done |

After the slices are complete, member B (Tehreem) will finalize testing evidence and member C (Fatima) will complete final report with CCP.Priority 1 is the core earn, spend and rank loop. If time runs short, cuts are made in this order: S17 first, then S15, then S10, then S7. Each cut is recorded in the next plan version and in the PRD so the documents do not drift from the product.

### Acceptance criteria and key checks

Each slice is accepted against the PRD criteria listed. "Key checks" are the negative, EP and BVA cases to run where they are meaningful.

| Slice | PRD criteria | Key checks |
|---|---|---|
| S0 | none (infrastructure) | Migrations apply on an empty database; a rolled-back transaction runs no `afterCommit` callback and a committed one runs it once; the stub and the real Economy service share one contract |
| S1 | AC-015, AC-019, AC-023 | Visitor without an account is blocked; display name of 2, 3, 20 and 21 characters; duplicate name in a different case rejected, also when two sign-ups arrive at once; before setup only `/me` and `/profile/setup` work (409 `PROFILE_INCOMPLETE` elsewhere); a second timezone change within 24 hours is rejected; recovery link works once and an expired or used link is rejected; sign-out clears the cookies |
| S2 | AC-002, AC-003 | Title of 0, 1, 100 and 101 characters; past, present and future dates; priority change on a Pending Task saved; priority change on an Overdue Task rejected; target date of a not-completed Task changed; no other field editable |
| S3 | AC-001, AC-003, AC-012 | A completed Task cannot be un-completed or edited; Pending at 23:59 on the target day and Overdue after local midnight; moving an Overdue Task to a later day makes it Pending |
| S4 | AC-006 | High, Medium, Low give 30, 20, 10 Coins and 5 Points exactly once; repeated request returns `applied:false` and changes nothing; each balance equals the sum of its ledger rows; a stale wallet is reset before an award; the same key arriving from two simultaneous transactions credits once; a wallet with staked Points is not reset inside `award`; `spendCoins` charges once for a repeated key and throws `InsufficientCoins` with no ledger row; negative balances are refused by the `CHECK` constraints; a rolled-back transaction publishes no `PointsChanged`; a missing wallet throws `WalletNotFound` |
| S5 | AC-004, AC-014, AC-022 | A second session is rejected while one is `ACTIVE` or `PAUSED`; confirmation at 180 minutes, and a stop after the 5-minute timeout counting 180 minutes, paid by the scheduler; 30 minutes before and 20 after midnight go to their own Days; no heartbeat for 3 minutes counts to the last heartbeat and is paid when the Student next opens the product; a paused session does not resume on a later Day |
| S6 | AC-006, AC-022 | 45 minutes in a Day gives 15 Coins and 7 Points in total; a later pause pays only the difference; a repeated request pays nothing; a stop across local midnight makes two awards with two keys; a timezone change does not move recorded minutes |
| S7 | AC-005 | Minimum of 0, 1, 1440 and 1441; a change today does not alter earlier Days; today not yet met keeps yesterday's run; no Points or Coins earned |
| S8 | AC-016 | Title of 1 and 100 characters; cost of 9 rejected and 10 accepted; a cost change affects only later purchases |
| S9 | AC-008 | Cancelling the confirmation changes no balance; enough Coins deducts the cost and keeps the Reward; too few Coins is rejected; a repeated request charges once, also after the Reward is deleted; two simultaneous purchases with Coins for only one |
| S10 | AC-017 | Goal saved and shown; no Points or Coins earned |
| S11 | AC-007, NFR-004 | Update within 5 seconds; top 10 plus own row; own rank is the true rank; ties share a rank; a tie group crossing row 10 is cut in the agreed order; Students with no display name or deleted are excluded; only rank, display name and Total Points shown |
| S12 | AC-009 | Reset runs exactly once; Coins unchanged; a wallet skipped for staked Points is reset on a later tick; no challenge still holds staked Points; a timed-out session is stopped and paid within a tick |
| S13 | AC-011, AC-021 | Message of 1 and 100 characters; the 11th schedule rejected; only the next occurrence is queued and the next daily row is inserted when one finishes; a row more than an hour late is `EXPIRED`; failed send retried, then an in-app notice shown once; a timezone change reschedules |
| S14a | AC-010, AC-020 | Self-challenge rejected; second open challenge between the same two rejected, also under simultaneous requests; deadline outside the current month rejected; accept after the deadline rejected; accept needs enough Points for both; two simultaneous accepts; wager of 0 and 1 |
| S14b | AC-010 | Winner receives 2×wager; tie returns each wager; only Points earned between acceptance and deadline count; study paid after the deadline does not count |
| S15 | AC-024 | Open challenges cancelled and wagers returned; personal data cleared; ledger kept without personal data; Student leaves the leaderboard and cannot sign in |
| S17 | AC-025, AC-024 | Notes are private and newest-first; trimmed text of 1 and 500 characters accepted, empty and 501 rejected; other Students cannot read/edit/delete them; 11th note rejected; concurrent creates never exceed 10; account deletion removes all notes |
| S16 | Gate 5, AC-013 | Main flows end to end; important edge cases; NFR-004 measured; manual opens |

## 6. Order and schedule

Friday 27 Nov is the deadline day, not a buffer. **Feature freeze is Thursday evening.**

| Day | Mehreen | Tehreem | Fatima |
|---|---|---|---|
| Tue 24 Nov | S0 together; plan-v02; README; Supabase and Brevo setup; then S1 | S0 together; then S4 | S0 together; then S5 against the dev auth stub |
| Wed 25 Nov | S2, S3, S8 | S11, S12 | S6, S7, start S14a |
| Thu 26 Nov | S9 first, then S13, S10; S15 only if time remains | Economy side of S14a/S14b; add `settleDue` to the scheduler; Gates 4 and 5 for the Economy slices | S14a, S14b |
| Fri 27 Nov | Final validation, demonstration preparation; check the deadline time in the D4 brief |Complete S17 and validate, verify testing evidence | CCP and final report|

## 7. Dependencies and contract rules

- **S4 comes first.** It delivers `createWallet`, `award`, `spendCoins` and `isProcessed`. **S4 is done (v09).** A and C build against the real `PgEconomyService`; the stub is kept only for tests that need it. The stub follows the contract in ADR-002 (duplicate returns `applied:false`).
- **Dev auth stub.** Until S1 is merged, C builds S5 against a stub that injects `user_id` and timezone into the request context. Replacing it is part of S1's integration.
- **Replacing a stub is part of the slice.** When S4 merges, A switches S1 and S3 over (the `InMemoryEconomyService` and its `TODO(S4)` markers in `src/index.ts` and provisioning) and C switches S6 over. Each switch is recorded as integration evidence. **Status at v14: S4, S6, S9, S11, S12, S14a and S14b are all wired against `PgEconomyService` in `src/index.ts` with all `TODO(S4)` and `TODO(S6)` markers removed (`evidence/S4.md`, `evidence/S6.md`, `evidence/S9.md`, `evidence/S11.md`, `evidence/S14a.md`, `evidence/S14b.md`).**
- **Economy contract:** agreed by all three in S0 and changed only after telling the others.
- **Leaderboard read.** B reads `user_profiles` for display names in `EconomyService`'s repository, which is the read-only exception recorded in ADR-001 (not a general permission).
- **Scheduler.** B built it in S12 with three idempotent steps: `settleDue()`, `resetDue()`, `finalizeTimedOut()`. **Status at v14:** all three steps (`challengeService.settleDue()`, `economyService.resetDue()`, and `studyService.finalizeTimedOut()`) are wired in `src/index.ts`.
- **Alerts.** Code writes operator alerts only through `ReminderService.recordAlert`. **Done in S13:** `PgReminderService.recordAlert` persists to `system_alerts` (`NoopReminderService.recordAlert` logs for non-S13 test stubs).
- **Account deletion seams (S15, updated v14):** `UserService.deleteAccount` is wired in `src/index.ts` to real `TaskService`, `StudyService` (`study_payments`, `study_segments`, `study_sessions`, `streak_settings`), `RewardService` (`rewards`, `long_term_goals`), `PgReminderService` (`scheduled_reminders`, `reminder_schedules`), and `WallNoteService` (`wall_notes`, ADR-007). `PendingChallengeAccountDeletion` remains the `ChallengeAccountDeletion` seam in `src/index.ts` (`TODO(S14b/S15)`) until challenge cancellation on deletion is wired into `ChallengeService`.
- **Migrations.** Timestamp-prefixed (`YYYYMMDDHHmm_name.sql`). Each member writes migrations only for their own tables. The baseline tables are created in S0.

## 8. Implementation loop and quality gates (for every slice)

Loop: select slice → load context → refine criteria and tests → choose HITL or AFK → AI implements → run checks → human review (Accept / Revise / Reject) → integrate → update plan.

| Gate | When | Pass condition |
|---|---|---|
| 1 Slice readiness | Before implementation | Scope, requirements and acceptance criteria are clear |
| 2 Functional verification | After implementation | Core behaviour and important negative, EP and BVA cases pass |
| 3 Architecture check | Before integration | No violation of the ADRs, `AGENTS.md` or constraints |
| 4 Regression and integration | Before acceptance | Earlier accepted slices still work |
| 5 Final product check | After all slices | Main flows, edge cases and selected NFRs work |

## 9. Evidence

- **Workflow Evidence Log:** each member records their own slices: requirement, lead, acceptance criteria, mode, chat reference, iterations, test result, decision, major issue, plan version, integration status.
- **Testing evidence:** table of slice, test type, input, expected, actual, pass or fail (Tehreem keeps the shared table).
- **Group Contribution Log** (Fatima), plus at least one clearly recorded rejected or revised AI output. The Stage 2 review (§11) is a candidate: it is AI output that the team revised and approved.

## 10. Version history

| Version | Date | Change |
|---|---|---|
| v01 | 2026-11-24 | First plan, drafted from PRD Revision 3, ADR-001 to ADR-006 and the agreed division of work. |
| v02 | 2026-11-24 | Stage 2 review recorded (§11). PRD Revision 4, ADR-001 to ADR-005 revision 4, ADR-006 revision 2, `architecture.md` and `AGENTS.md` updated. S0, S1, S2, S3, S5, S6, S7, S12, S13, S14a, S15 scopes and key checks changed; schedule re-ordered with a Thursday feature freeze; cut order set; cross-review rule clarified. |
| v03 | 2026-11-25 | S0 done: migration runner and baseline, transaction helper with afterCommit, clock, Economy interface and stub (contract confirmed by all three members), dev auth stub, UI shell, tests (25 passing), architecture test. |
| v04 | 2026-11-25 | S1 done: server-mediated Supabase Auth (`/api/auth/*`) with `@supabase/supabase-js` and `jose` JWKS verification (`ES256` verified), HttpOnly cookies, JSON-only CSRF guard, provisioning + `InMemoryEconomyService` stub wallet creation (`TODO(S4)`), profile setup (unique display name, IANA timezone), 24-hour timezone change (`PATCH /api/profile/timezone`, `timezone_changed_at` migration, `ReminderService` no-op hook), minimal React pages, tests (35 passing) and architecture check updated; recorded in `evidence/S1.md`. |
| v05 | 2026-11-26 | S2 done (AFK): `tasks` migration (7 columns, `DATE` `target_date`, no `status` column, partial open-tasks index per ADR-003), `TaskService`, `TaskRepository`, typed domain errors, pure derived-status helper (`Completed`/`Pending`/`Overdue` via injected `Clock` and request-context `userTimezone`, no `UserService` or `EconomyService` calls), `/api/tasks` routes (`POST`, `GET` newest target date first, `PATCH` priority/target-date with strict field validation and `404`/`409` rules), minimal React Tasks page, S2 key-check tests and architecture test update (9 test files, 43 passing); recorded in `evidence/S2.md`. |
| v06 | 2026-11-26 | S3 done (HITL): `POST /api/tasks/:id/complete` (JSON-only, protected, strict empty-body validation), `TaskService.completeTask` opening one transaction (`FOR UPDATE` row lock, ownership and `is_completed` guard, `markCompleted`, atomic `EconomyService.award` with key `task:{user_id}:{task_id}`, `5` Points and `30`/`20`/`10` Coins from `DOMAIN_CONFIG`, full rollback on award failure), `EconomyService` interface wiring keeping `InMemoryEconomyService` stub + `TODO(S4)` in `src/index.ts`, React Tasks page updated with `Pending`/`Overdue`/`Completed` status badges, `Complete` button on not-completed Tasks, and no edit controls on completed Tasks, S3 key-check tests (`tests/s3-complete-task.test.ts`) and `TaskService` architecture checks (10 test files, 52 passing); recorded in `evidence/S3.md`. |
| v07 | 2026-11-26 | S8 done (AFK): `rewards` migration (`202611261000_create_rewards.sql`, 5 columns: `id`, `user_id`, `title`, `cost INTEGER CHECK (cost >= 10)`, `created_at`; no Task column, no redeemed flag, no purchase history), `src/reward` module (`RewardRepository` private, `RewardService`, `RewardNotFoundError`, public `index.ts`; zero Economy or cross-service calls; technical PostgreSQL `INTEGER` upper bound `2,147,483,647` rejected with `400 VALIDATION_ERROR`), `/api/rewards` routes (`POST`, `GET`, `PATCH /:id`, `DELETE /:id`, protected, JSON-only, unknown fields rejected, `404` for other Students), minimal React Reward Store page (`RewardsPage.tsx` with create, inline edit, confirm-before-delete, linked from signed-in navigation), S8 key-check tests (`tests/s8-rewards.test.ts`), migration tests, and `RewardService` architecture checks (11 test files, 61 passing); recorded in `evidence/S8.md`. |
| v08 | 2026-11-26 | S10 done (AFK, integrated with S8): `long_term_goals` migration (`202611261100_create_long_term_goals.sql`, 4 columns: `id`, `user_id`, `text` with trimmed 1–500 `CHECK`, `created_at`; no completion, Points, Coins, Task, or Reward columns), technical 500-character upper bound assumption recorded in §3 and `DOMAIN_CONFIG`, `src/reward` goals module (`GoalRepository` private, `RewardService` goal CRUD alongside S8 Reward Store methods, `GoalNotFoundError`, public `index.ts`; zero Economy or cross-service imports), `/api/goals` routes (`POST`, `GET` newest first, `PATCH /:id`, `DELETE /:id`, protected, JSON-only, unknown fields rejected, `404` for other Students), minimal React Long-Term Goals page (`GoalsPage.tsx` with create, inline edit, confirm-before-delete, linked from signed-in navigation), S10 key-check tests (`tests/s10-goals.test.ts`, asserting wallet and `economy_transactions` invariance), migration tests, and `RewardService` / `long_term_goals` architecture checks; recorded in `evidence/S10.md`. |
| v09 | 2026-11-27 | S4 done (HITL): `PgEconomyService` in `src/economy` (SQL only in `economy.repository.ts`, no calls to other services) implementing the ADR-002 contract: `createWallet` (idempotent, `last_reset_month` from the injected clock), `award` (`INSERT … ON CONFLICT (award_key) DO NOTHING`, wallet updated only if a row was inserted, `{ applied }` result), `spendCoins` (conditional deduction, `InsufficientCoins`, repeated key charges once), `isProcessed`, the guarded stale-wallet reset inside `award` (`MONTHLY_RESET` ledger row, skipped when `reserved_points > 0`), `PointsChanged` published through `tx.afterCommit`, `taskAwardFor` helper reading 5 Points and 30/20/10 Coins from `DOMAIN_CONFIG`, typed `WalletNotFound`; `escrow`, `settleEscrow`, `earnedPoints`, `resetDue` and the leaderboard query remain for later slices. S4 key-check tests in `tests/economy-contract.test.ts` (34 tests) run against the real `studyplatform_test` database. **[Fill in from the real run before submitting: number of test files and tests passing from `npm test`; whether `InMemoryEconomyService` was replaced in S1 and S3; whether a `getWallet` read or any UI was added.]** Recorded in `evidence/S4.md`. |
| v10 | 2026-11-27 | S13 done (HITL): forward-only migration `202611270000_create_reminders.sql` (`reminder_schedules`, `scheduled_reminders` with unique `idempotency_key`, `system_alerts`), `EmailService` interface with `ConsoleEmailService` (default, masks emails) and `BrevoEmailService` (Node built-in `fetch`, 15 s `AbortSignal` timeout, no new library), pure `Intl.DateTimeFormat` local-time/DST helper (`reminder.time.ts`), `PgReminderService` + private `ReminderRepository` (one-off/daily schedule CRUD with 1–100 char message and 10-schedule cap, rolling one-row-ahead expansion, startup sweep, claim-and-lease worker flow with `FOR UPDATE OF sr SKIP LOCKED`, 2-min lease + reaper, 1-hour expiry, 1/5/30-min retries + permanent-error skip, external send outside any transaction, public `recordAlert`, one-time `POST /api/reminders/notices`, real `rescheduleForTimezoneChange(tx, ...)` hook replacing S1 no-op, and operator `requeueReminder` + `scripts/requeue-reminder.mjs`), recorded ADR-005 deviation (`reminder_schedules.recipient_email` + `RequestContext.userEmail` via auth middleware), `/api/reminders` routes, presentation-layer reminder worker started only in `src/index.ts`, minimal React `RemindersPage.tsx` + one-time failure-notice banner, S13 key-check & mocked-fetch Brevo tests (`tests/s13-reminders.test.ts`), migration tests, and `EmailService`/reminder-table architecture checks (13 test files, 113 tests passing); recorded in `evidence/S13.md`. |
| v11 | 2026-11-28 | S9 done (HITL) and S4/S11 integration reflected: `POST /api/rewards/:id/buy` (protected, JSON-only, strict `{ requestId }` UUID body rejecting unknown/client-cost fields with `400`, minimal `200 { status: 'PURCHASED', requestId }` response, no purchase history route), `RewardService.buyReward` orchestrating one transaction in ADR-002 ASR 3 order (`EconomyService.isProcessed` for `purchase:{user_id}:{request_id}` → `RewardRepository.findByIdForUser` reading stored cost from Student's own Reward → `EconomyService.spendCoins` writing `REDEEM` with `ref_type = 'REWARD'`, `ref_id = reward.id` and no FK to `rewards`; `409 INSUFFICIENT_COINS` rolls back cleanly), wired against real `PgEconomyService` in `src/index.ts`, React Reward Store `Buy` button + confirmation dialog (title, cost, Confirm, Cancel, retry-safe `requestId` reuse and in-flight guard via `client/src/rewardPurchaseFlow.ts`, clear insufficient-Coins/success feedback, header wallet refresh via `GET /api/wallet`), S9 real-DB/concurrency/client key-check tests (`tests/s9-buy-reward.test.ts`, 12 tests) and `src/reward` → `src/economy/index.js` architecture checks (`tests/architecture.test.ts`, 11 tests) with 16 test files and 155 tests passing; recorded in `evidence/S9.md`. Also marked S11 `Done` (merged to `main` in PR #9; S4 completion and S11 integration recorded in `evidence/S4.md` and `evidence/S11.md`). |
| v12 | 2026-11-28 | S15 done (HITL) and S5 integration reflected: repaired PR #12 S5 merge-conflict regressions across wiring, client views/API, migrations test, and `tests/s5-study.test.ts` (14/14 passing) and marked S5 `Done`; added owning-service `deleteAllForUser(tx, userId)` to `StudyService` (`study_payments`, `study_segments`, `study_sessions` in child-before-parent order with `TODO(S7)` for `streak_settings`), `TaskService`, `RewardService` (`rewards`, `long_term_goals`), and `ReminderService` (`scheduled_reminders`, `reminder_schedules`, clearing `recipient_email` copies while keeping `system_alerts`), plus pending `ChallengeAccountDeletion` interface/`PendingChallengeAccountDeletion` stub (`TODO(S14a)`) in `src/challenge/index.ts`; added `AuthGateway.deleteUser` (`SupabaseAuthGateway` server-side `auth.admin.deleteUser` with `service_role` key + `FakeAuthGateway`), `UserService.deleteAccount` (single transaction: lock `FOR UPDATE` → Challenge cancel → owning-service deletes → anonymise `user_profiles` keeping reconciled `wallets` and `economy_transactions` → `tx.afterCommit` leaderboard notify → COMMIT → `AuthGateway.deleteUser` outside any transaction → non-PII `ACCOUNT_DELETION_PROVIDER_FAILED` alert via `ReminderService.recordAlert` on failure), `UserService.getActiveByAuthSubject` with provisioning in `signUp`/`signIn` so old session cookies get `401`, `DELETE /api/profile` (JSON-only, strict empty body, clears both auth cookies), React Profile "Delete my account" danger section with confirmation dialog and `client/src/accountDeletionFlow.ts`, S15 real-DB/study/leaderboard/client tests (`tests/s15-account-deletion.test.ts`, 7 tests) and S15 architecture boundary assertions (`tests/architecture.test.ts`, 12 tests) with 18 test files and 178 tests passing, `npm run typecheck` and `npm run build` green; recorded in `evidence/S15.md`. |
| v13 | 2026-11-28 | S6 done (HITL): forward-only migration `202611281200_add_study_payments_day_minutes_total.sql` adding `day_minutes_total INTEGER NOT NULL DEFAULT 0 CHECK (day_minutes_total >= 0)` to `study_payments` (keeping merged `coins_paid`/`points_paid` column names and S15 tests untouched); fixed `StudyRepository.getPaidSoFarForDay` to query cumulative Day totals by `(user_id, local_date)` across all sessions, added `countClosedSegmentsForSession` for session-state-derived `event_no`, and updated `insertPaymentRow` (`ON CONFLICT (session_id, event_no, local_date) DO NOTHING`); implemented atomic per-Day differential payment (`payTouchedDays`) in `StudyService` inside `pause`, `stop`, `lazyFinalizeOpenSession` (interrupted/timed-out), and `finalizeTimedOut()` using `DOMAIN_CONFIG.STUDY_MINUTES_PER_COIN` (3), `DOMAIN_CONFIG.STUDY_MINUTES_PER_POINT` (6), `EconomyService.award` with `study:{user_id}:{session_id}:{event_no}:{local_date}` (`refType: 'STUDY'`, `refId: sessionId`), skipping zero-diff awards and zero-segment stops, and rolling back completely on award failure; required `economyService` on `createStudyService` (all `TODO(S6)` markers removed); added minimal React wallet refresh (`onStudyPaid={refreshWallet}`) and earned Coins/Points notice in `StudyPage.tsx`/`App.tsx`/`api.ts`; added 12 real-DB + real `PgEconomyService` tests (`tests/s6-study-earnings.test.ts`), `study_payments` migration checks (`tests/migrations.test.ts`), and S6 `StudyService` boundary assertions (`tests/architecture.test.ts`) with 19 test files and 192/192 tests passing, `npm run typecheck` and `npm run build` green; recorded in `evidence/S6.md`. |
| v14 | 2026-11-29 | S17 Personal Wall Notes done (PRD Revision 5, ADR-007) and integration/test stabilisation: added dedicated `WallNoteService`/`wall_notes` boundary (`202611291100_create_wall_notes.sql`, `/api/wall-notes`, named limits 10 notes / 1–500 trimmed chars, serialized create advisory lock, active-profile `FOR SHARE` lock, `UserService` account-deletion cleanup); added collapsible left-side dashboard wall panel (`client/src/WallNotesPanel.tsx`) with scrollable dashboard content, sticky desktop wall, and fixed bottom navigation bar; wired `studyService.finalizeTimedOut()` alongside `challengeService.settleDue()` in the S12 scheduler (`src/index.ts`); fixed merge/clock regressions in `StudyService` payments and S7/S14a/S14b tests (24 test files, 242/242 tests passing, `npm run typecheck` and `npm run build` green); synced `README.md`, `plan.md`, and saved `plans/plan-v14.md`. |

## 11. Stage 2 review: findings and resolutions

All resolutions were approved by the team on 2026-11-24 and recorded in the documents listed.

| # | Finding | Resolution | Recorded in |
|---|---|---|---|
| 1 | `system_alerts` written by three services | One owner, public `recordAlert`; `EconomyService` returns skipped wallets | ADR-001, ADR-003, ADR-005 |
| 2 | `PointsChanged` could not be published after the orchestrator commits | `tx.afterCommit` in the transaction helper | ADR-001, ADR-004 |
| 3 | Study key collided on a midnight split | Key includes `local_date`; `study_payments` table | ADR-002, ADR-003 |
| 4 | Timezone change vs derived data | Days stored at write time; Task status follows the current timezone; 24-hour limit kept as an ADR decision | ADR-003 |
| 5 | Migrations numbered vs timestamped | Timestamp-prefixed, runner and baseline in S0 | ADR-006, plan §7 |
| 6 | Scheduler ambiguity; skipped wallets never retried | Three idempotent steps every minute | ADR-003 |
| 7 | Leaderboard read exception recorded only in `AGENTS.md` | Recorded in ADR-001; query in `EconomyService`'s repository | ADR-001, ADR-004 |
| 8 | Profile created without a display name | Display name unset until profile setup; restricted routes | ADR-001, ADR-005 |
| 9 | Cross-review ownership unclear | Decision-maker fixed; Economy check recorded separately | plan §4 |
| 10 | File and link names | Files named without revision suffix; `validatedPRD.md`; `AGENTS.md` | all files |
| 11 | Leaderboard own-rank query ranked only connected Students | One statement; rank before filter; tie rules | ADR-004 |
| 12 | Accept had no deadline check; pair rule had no mechanism; recipient lookup would be circular | Accept update with deadline and recipient; unique index; id lookup through `UserService` | ADR-001, ADR-002 |
| 13 | Reset could not capture the old balance; first-minute Points wiped | Locked batched statement; stale-wallet reset inside `award` | ADR-002, ADR-003 |
| 14 | Study data model incomplete; timeout and interruption undefined | Sessions, segments, payments; timed-out sessions finalised by the scheduler; 3-minute interruption threshold | ADR-003 |
| 15 | Streaks undefined | PRD BR-021 and `streak_settings` | PRD, ADR-003 |
| 16 | Cookie and refresh mechanics undefined; no recovery slice | Server-mediated `/api/auth/*`, `jose`, `@supabase/supabase-js`; AC-023 | ADR-005, ADR-006, PRD |
| 17 | Reminder expansion, timezone change, bounce webhook, Student notice | Rolling queue, reschedule on timezone change, bounce recording removed, `student_notified_at` | ADR-005 |
| 18 | Economy contract incomplete; repeat after a deleted Reward | Interface written down; `isProcessed` | ADR-002 |
| 19 | Task date edit and Overdue priority change not in any slice | BR-022; S2 scope; AC-003 added to S3 | PRD, plan §5 |
| 20 | Schedule order and missing auth stub | Priority 1 first, Thursday feature freeze, dev auth stub in S0 | plan §6, §7 |
