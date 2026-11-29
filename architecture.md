# Architecture

**Status:** Consolidated from PRD Revision 5 and ADR-001 to ADR-007 (revision 5 of ADR-001, revision 4 of ADR-002 to ADR-005, revision 2 of ADR-006). All ADRs are **Accepted** (2026-11-29).
**Precedence:** this document is a *view* derived from the ADRs. If it disagrees with an ADR, the ADR wins and this file must be regenerated.

## 1. System overview

A web application for Students (PRD CON-002: browser only, no offline). One deployable server application with three tiers:

**Presentation Layer → Business Logic Service Layer → Data Access Layer → PostgreSQL**

The browser client is a separate client of the Presentation Layer, not a tier. The Presentation Layer is server-side: controllers, JWT middleware, the SSE endpoint and the entry points of background workers.

The Service Layer has eight domain services: `UserService`, `EconomyService`, `TaskService`, `StudyService`, `RewardService`, `ChallengeService`, `ReminderService`, and `WallNoteService`. PostgreSQL is the single data store. Authentication is delegated to Supabase Auth; email goes through `EmailService` to Brevo (free plan), with a console/log adapter for development. The technology stack is TypeScript on Node.js with Express, React with Vite, the `pg` driver with no ORM, `@supabase/supabase-js` and `jose` (ADR-006). Hosting is local.

## 2. Drivers

1. Simplest structure that satisfies the ASRs (small team, short timeline).
2. Balance correctness: Points and Coins behave like money.
3. Points (reset monthly, rank) and Coins (never reset, no cap) are separate balances.
4. **One League Time (UTC)** for months, resets, challenge deadlines and the leaderboard; local timezones only for Days, streaks, task status and display (PRD BR-005, BR-007).
5. Leaderboard updates within 5 seconds of a committed change (NFR-004).
6. External email is isolated from core transactions.
7. No custom authentication code.
8. Free of cost and hosted locally.

## 3. Architecturally significant requirements

| ASR | Requirement | Response |
|---|---|---|
| 1 Leaderboard | NFR-004, FR-007 | Ranked by `wallets.total_points` with `RANK()`; top 10 plus the viewer's own row; coalesced SSE broadcast (≤1 query/sec) |
| 2 Awards | FR-006, BR-013 to BR-015 | Wallet + ledger in one transaction; unique `award_key` per event; Task awards fixed (5 Points, Coins by priority); study paid at each pause or stop |
| 3 Reward purchase | FR-008, BR-012, BR-016 | Transaction reads the cost from the Student's own Reward row and deducts Coins conditionally; a unique request key makes a repeated request charge once; the client never supplies the cost |
| 4 Challenges | FR-010, BR-008 to BR-011, BR-018 | Escrow at acceptance with ordered row locks; settlement at deadline; winner from the ledger; no self-challenge and one open challenge per pair |
| 5 Monthly reset | FR-009, BR-007 | Minute scheduler: settle due challenges, then reset every eligible wallet (idempotent, retried each tick); exactly-once SQL guard; a stale wallet is also reset inside `award` |
| 6 Task status | FR-012, BR-002 to 004, 006 | Derived on read from `target_date` (a date, no time) and the Student's local "today"; no stored status |
| 7 Email reminders | FR-011, BR-020 | `scheduled_reminders` queue, claim-and-lease worker, retries, alerts |
| Auth | CON-001, BR-017 | Supabase Auth through server-mediated `/api/auth/*` routes, JWT in HttpOnly cookie, server-side middleware, profile setup, unique display names |
| Personal Wall Notes | FR-015, BR-023 | Private dashboard notes with CRUD, 10-note concurrent-safe limit, account-deletion cleanup |

Workload assumption (ADR-004): 10,000 Students, 500 concurrent users (all holding a live leaderboard connection), 50 point mutations/sec.

## 4. Style and rationale

**Traditional Layered Monolith** (ADR-001). Services share one database and one transaction scope; domain boundaries are logical, enforced by table ownership, a rule that only orchestrating services open transactions, an allowed-calls table and an architecture test. Rejected: a modular monolith with independent modules (heavy cross-module transactions) and microservices (distributed transactions, operational cost).

## 5. Components

### 5.1 Presentation Layer
Controllers (parse, validate, call services, map responses), JWT middleware (verifies signature/expiry locally and extracts `user_id`; also loads the Student's `user_timezone` from `UserService` once per request into the request context), SSE endpoint (cookie-authenticated; closes at token expiry), worker entry points (scheduler tick, reminder poller). Authentication routes (`/api/auth/*`) are server-mediated (ADR-005). While a profile has no display name, only `/me` and `/profile/setup` are allowed (409 `PROFILE_INCOMPLETE` otherwise). No business logic and no database access.

### 5.2 Service Layer and ownership

| Service | Owns |
|---|---|
| `UserService` | `user_profiles` (id, auth_subject, email, display_name (unset until profile setup), `user_timezone`, deleted_at); provisioning; profile setup; display-name lookup; timezone changes; account deletion |
| `EconomyService` | `wallets`, `economy_transactions`; awards, spend, escrow, settlement, monthly reset |
| `TaskService` | `tasks`; completion calls `EconomyService.award` in the same transaction |
| `StudyService` | `study_sessions`, `study_segments`, `study_payments`, `streak_settings`; derived streaks and Study Hours per local Day; study payments at pause and stop |
| `RewardService` | `rewards` (the Student's Reward Store), `long_term_goals`; purchase orchestration |
| `ChallengeService` | `challenges`; lifecycle, settlement orchestration |
| `ReminderService` | `reminder_schedules`, `scheduled_reminders`, `system_alerts` (written through its public `recordAlert`) |
| `WallNoteService` | `wall_notes`; private note CRUD and account-deletion cleanup |

**Allowed calls:** `TaskService`, `StudyService` → `EconomyService` (award); `RewardService` → `EconomyService` (spend Coins, check whether a purchase key was already processed); `ChallengeService` → `EconomyService` (escrow, settle, earned-points query); `UserService` → `EconomyService` (create wallet at provisioning) and → `ChallengeService`, `TaskService`, `StudyService`, `RewardService` (account deletion only), → `ReminderService` (account deletion, timezone change, `recordAlert`), and → `WallNoteService` (account deletion only); `ReminderService` → `EmailService`. Any service other than `EconomyService` may call `ReminderService.recordAlert`; workers call services. `WallNoteService` and `EconomyService` call no services. Anything else is forbidden.

**Documented read-only exceptions:** (1) the leaderboard query joins `wallets` with `user_profiles` for `display_name`. It lives in `EconomyService`'s repository and returns only `rank`, `display_name` and `total_points` (ADR-001, ADR-004); (2) `WallNoteService`'s repository locks the matching active `user_profiles` row before note mutations and returns only whether the profile is active. This serializes note changes with account deletion (ADR-001 revision 5, ADR-007).

**Transaction rule:** the orchestrating service opens the transaction and passes `tx` into the other service's method. Only the owner writes its tables. No external HTTP inside a transaction. The transaction helper offers `tx.afterCommit(callback)` (run after commit, dropped on rollback); `EconomyService` uses it to publish `PointsChanged`.

**Request context:** the Student's timezone is passed into services as a parameter; services do not call `UserService` to look it up.

### 5.3 `EmailService`
Interface in the Service Layer with two adapters: Brevo (real sending) and console/log (development). Only `ReminderService` uses it.

### 5.4 Data Access Layer
PostgreSQL repositories using the `pg` driver: transactions, conditional updates, unique constraints, row locks, generated columns, indexed ranking reads. Timestamp-prefixed forward-only `.sql` migrations run by a small runner (ADR-006). No ORM.

### 5.5 Workers (hosted in the Presentation Layer process, no business logic)
- **Scheduler (every minute, and once at startup):** `ChallengeService.settleDue()`, then `EconomyService.resetDue()`, then `StudyService.finalizeTimedOut()`. All three are idempotent; skipped wallets are retried on the next tick and reported through `ReminderService.recordAlert`.
- **Reminder poller:** claim → send outside the transaction → record result; reaper for expired leases.
- **Leaderboard broadcaster:** one tick per second when dirty.
- Deployment: one application instance at first. Multiple instances require `SKIP LOCKED` batches and `LISTEN/NOTIFY` (no broker).

## 6. Key flows

### 6.1 Award (Task)
`TaskService.complete` → transaction → mark completed → `EconomyService.award(tx, key, 5 Points, Coins by priority)` → ledger insert with `ON CONFLICT DO NOTHING` → wallet update only if inserted → commit → publish `PointsChanged`.

### 6.2 Reward purchase
The browser asks the Student to confirm the Reward's title and cost, then sends the reward id and a unique request id. `RewardService.buy` → transaction → read the cost from the Student's own Reward row → `EconomyService.spendCoins` → ledger insert keyed by user and request id (a repeat inserts nothing and charges nothing) → conditional Coin deduction (`coins_balance >= cost`) → commit. Zero rows at the read or the deduction roll back. The Reward stays in the store; no purchase history is shown.

### 6.3 Study payment
The timer records **segments** (start or resume to pause or stop, cut at local midnight), each carrying its `local_date`. At each pause or stop, `StudyService` takes a per-user advisory lock and, for each local Day touched, works out the Day's total minutes (Coins = minutes ÷ 3, Points = minutes ÷ 6, rounded down), subtracts what `study_payments` shows as paid for that Day, and calls `EconomyService.award` once per Day with the difference under the key `study:{user}:{session}:{event_no}:{local_date}`. A session crossing midnight therefore pays two Days with two keys. A session left unconfirmed past 180 minutes + 5 minutes is stopped and paid by the scheduler (it counts 180 minutes). An interrupted session (no heartbeat for 3 minutes) counts up to the last heartbeat and is paid the next time the Student opens the product. One session in `ACTIVE` or `PAUSED` blocks starting another.

### 6.3a Streaks
`streak_settings` keeps a history of the Student's minimum (1 to 1440 minutes). A Day meets the streak when its segment total is at least the minimum in force on that Day. The current streak counts consecutive such Days ending today, or yesterday if today has not met it yet. Computed on read; no award.

### 6.4 Challenge
- Send: sender, recipient (the browser looks up the display name through `UserService` and sends the id), wager, deadline with `now() < deadline < start of next UTC month`. A `CHECK` blocks a self-challenge and a partial unique index on the two Students (`LEAST`, `GREATEST`) allows only one `PENDING` or `ACCEPTED` challenge per pair, also under concurrent requests.
- Accept: lock both wallets ordered by `user_id`, verify points, move wager to `reserved_points`, set `ACCEPTED` only if the state is `PENDING`, the deadline has not passed and the caller is the recipient.
- Settle at deadline: winner by AWARD ledger sum in [accepted_at, deadline); winner gets 2×wager, loser's reserve cleared; tie refunds both.
- Cancel/reject/expire before acceptance: no balance change. After acceptance only the system cancels (account deletion), refunding both.

### 6.5 Monthly reset
Every minute the scheduler settles due challenges, then `EconomyService.resetDue()` resets, in batches under row locks, every wallet where `last_reset_month < month_start AND reserved_points = 0`, writing a `MONTHLY_RESET` ledger row with the old balance as a negative delta. Wallets still holding staked Points are skipped, returned to the scheduler, and retried on the next tick; one still skipped an hour into the month is reported as an alert. `award` and `escrow` reset a stale wallet first, so Points earned just after the boundary are not wiped. Coins are untouched.

### 6.6 Leaderboard
Commit → (`tx.afterCommit`) `PointsChanged` → broadcaster marks dirty → once per second runs one ranking statement (rank over all Students, then top 10 plus connected Students' own rows) → writes the snapshot (top 10 plus the viewer's own row) to all SSE streams.

### 6.7 Reminders, authentication and deletion
Reminders: see ADR-005 (states `SCHEDULED`, `SENDING`, `SENT`, `EXPIRED`, `FAILED_PERMANENT`; 1/5/30 minute backoff). Schedules are one-off or daily, up to 10 per Student, not tied to Tasks. Only the next occurrence of each is queued; the next daily row is inserted when the previous one finishes. A row more than an hour late is `EXPIRED`. A timezone change reschedules (via `UserService` → `ReminderService`). A failed reminder shows an in-app notice (`student_notified_at`) and records an operator alert.

Authentication: the browser calls the server's `/api/auth/*` routes; the server calls Supabase Auth, sets HttpOnly cookies, and verifies JWTs locally with `jose`. The first request provisions the profile (display name unset) and wallet in one transaction. The Student completes profile setup (display name and timezone) before other routes work. Password recovery uses the provider's reset flow (AC-023).

Deletion (AC-024): cancel open challenges, remove personal data, anonymise the profile, keep the ledger without personal data, then delete the account at the provider after the transaction commits.

## 7. External services

| Service | Purpose | Status |
|---|---|---|
| Supabase Auth | Sign-in, password recovery, delete-user API, JWTs verified locally | **Chosen** (ADR-005). Free plan; a free project pauses after a week of inactivity. Its built-in email sender is for testing only, so custom SMTP is needed for real users. |
| Brevo | Transactional email via `EmailService` (reminders, and optionally Supabase auth emails as custom SMTP) | **Chosen** (ADR-005). Free plan of 300 emails/day, shared if the same account is used for both; needs sender verification. |

There are two external dependencies, and both need internet access.

## 8. Data model summary

| Table | Owner | Notes |
|---|---|---|
| `user_profiles` | UserService | PK `id`; `auth_subject` unique; `display_name` nullable until profile setup, then unique case-insensitively (`UNIQUE (lower(display_name)) WHERE display_name IS NOT NULL`), 3–20 characters; `user_timezone` IANA |
| `wallets` | EconomyService | PK/FK `user_id`; balances `CHECK >= 0`; `total_points` generated; `last_reset_month DATE NOT NULL` |
| `economy_transactions` | EconomyService | Ledger of every balance change; unique `award_key`; reconcile nightly; `ref_id` without a foreign key |
| `tasks` | TaskService | `is_completed`, `target_date` (DATE); no status column; partial index on open tasks |
| `study_sessions` | StudyService | state (ACTIVE, PAUSED, STOPPED, INTERRUPTED), started, last heartbeat, confirmed, stopped |
| `study_segments` | StudyService | per run between start or resume and pause or stop, cut at local midnight; carries `local_date` written at the time; `minutes` |
| `study_payments` | StudyService | per Day and event: Day minutes, Coins and Points paid in total; unique on (session, event_no, local_date) |
| `streak_settings` | StudyService | history of the Student's minimum minutes per Day (1 to 1440) with `effective_from` |
| `rewards` | RewardService | title, cost (at least 10), owner; no Task link; no redeemed flag |
| `long_term_goals` | RewardService | free text; no Points or Coins |
| `wall_notes` | WallNoteService | private owner-only note text (1–500 trimmed characters); up to 10 per Student |
| `challenges` | ChallengeService | state, wager, deadline, accepted_at, winner; `CHECK (sender_id <> recipient_id)`; generated `low_id`, `high_id` with a partial unique index on open states |
| `reminder_schedules`, `scheduled_reminders`, `system_alerts` | ReminderService | queue with lease; schedules carry their timezone; `student_notified_at` on reminders; alerts written through `recordAlert` |

Naming: primary key `id`; foreign keys `<entity>_id`; all timestamps `TIMESTAMPTZ` in UTC.

## 9. Constraints

1. Traditional Layered Monolith; single PostgreSQL database.
2. Eight services with exclusive table ownership.
3. Account required (CON-001); browser-only (CON-002).
4. Every balance change is atomic and ledgered; awards and purchases are idempotent.
5. League Time is UTC; Days are local.
6. Task status derived on read; Tasks have a date, not a time.
7. Rewards belong to the Student's own store and have no Task link.
8. Leaderboard: `total_points`, `RANK()`, READ COMMITTED, coalesced SSE, top 10 plus the viewer's own row.
9. Email and auth failures never roll back core transactions; no external HTTP in transactions.
10. Single application instance until the multi-instance checklist is applied.
11. Study minutes carry their `local_date` from the moment they are recorded; a timezone change never moves them. Task status follows the current timezone.
12. Alerts are written only through `ReminderService.recordAlert`; `EconomyService` calls no service.
13. Events are published through `tx.afterCommit`, never before commit.
14. Personal Wall Notes are private, capped and deleted with the account (PRD BR-023, ADR-007).

## 10. Diagram

```mermaid
flowchart TB
    Browser[Student browser]

    subgraph App[Traditional Layered Monolith - one deployable]
        subgraph Presentation[Presentation Layer - server side]
            Controllers[Controllers + JWT middleware]
            SSE[SSE endpoint]
            Workers[Workers: scheduler, reminder poller, broadcaster]
        end
        subgraph Services[Business Logic Service Layer]
            User[UserService]
            Economy[EconomyService]
            Task[TaskService]
            Study[StudyService]
            Reward[RewardService]
            Challenge[ChallengeService]
            Reminder[ReminderService]
            WallNote[WallNoteService]
            Email[EmailService interface]
        end
        DAL[Data Access Layer]
    end

    DB[(PostgreSQL)]
    Auth[Supabase Auth]
    Mail[Brevo email]

    Browser --> Controllers
    SSE --> Browser
    Controllers -.JWT verify.-> Auth
    Controllers --> Services
    Workers --> Services
    Task -->|tx| Economy
    Study -->|tx| Economy
    Reward -->|tx| Economy
    Challenge -->|tx| Economy
    User -->|tx wallet creation| Economy
    User -->|tx account deletion| WallNote
    Economy -.after commit PointsChanged.-> SSE
    Reminder --> Email --> Mail
    Services --> DAL --> DB
```

## 11. Decisions log

| Earlier issue | Resolution |
|---|---|
| Per-user monthly reset vs shared leaderboard | UTC League Month (PRD BR-007; ADR-003); confirmed again by the team on 2026-11-23 |
| Challenge-deadline timezone undecided | UTC (BR-007) |
| Winner's reserved wager unhandled | Both reserves released; winner +2×wager (ADR-002) |
| `prerequisite_met` and `cost` caller-supplied | Cost read from the Student's own Reward row inside the transaction (ADR-002) |
| Shared `users` table | Split into `user_profiles` and `wallets` (ADR-001) |
| Services missing for study, rewards | `StudyService`, `RewardService` added |
| Cross-service transactions undefined | Orchestrator opens `tx`; owner writes (ADR-001) |
| SSE load and auth | Coalesced broadcast; HttpOnly cookie (ADR-004) |
| Queue lock vs "no HTTP in transaction" | Claim-and-lease (ADR-005) |
| "Email only external dependency" | Corrected to two dependencies |
| Admin dashboard undefined | Removed; operator-only alerts and requeue |
| Coin cap, "Points never spent", FR-010 wording | PRD Revision 2 |
| Rewards linked to Tasks, single redemption | Reward Store with no Task link, repeatable purchases (PRD Revision 3; ADR-002) |
| Task target date and time | Date only; status derived from `target_date` (PRD Revision 3; ADR-003) |
| Study award at Day close | Paid at each pause or stop, proportionally (PRD BR-015; ADR-002, ADR-003) |
| Leaderboard rows | Top 10 plus the viewer's own row (ADR-004) |
| How services get the timezone | Passed as a request-context parameter (ADR-001) |
| Auth provider, email plan, technology stack | Supabase Auth, Brevo free plan, TypeScript/Node/Express/React/`pg` (ADR-005, ADR-006) |
| `UserService` → `EconomyService`, `ReminderService` → `TaskService` | First added (wallet creation), second removed (reminders not tied to Tasks) (ADR-001) |
| `system_alerts` written by three services | Only `ReminderService.recordAlert` writes it; `EconomyService` returns skipped wallets (ADR-001, ADR-003) |
| Publishing `PointsChanged` after the orchestrator's commit | `tx.afterCommit` in the transaction helper (ADR-001, ADR-004) |
| Study key collided on a midnight split | Key includes `local_date`; `study_payments` records totals per Day (ADR-002, ADR-003) |
| Timezone change vs derived data | Study Days stored at write time; Task status follows the current timezone; 24-hour limit kept as an ADR decision (ADR-003) |
| Scheduler ambiguity; skipped wallets never retried | Three idempotent steps every minute (ADR-003) |
| Reset could not capture the old balance; first-minute Points wiped | Locked read in a batched statement; stale-wallet reset inside `award` (ADR-002, ADR-003) |
| Own-rank query ranked only connected Students | One statement: rank over all, then filter (ADR-004) |
| Accept had no deadline check; pair rule had no mechanism | Deadline and recipient in the accept update; unique index on the pair (ADR-002) |
| Profile created without display name | Display name unset until profile setup; restricted routes (ADR-001, ADR-005) |
| Cookie and refresh mechanics undefined | Server-mediated `/api/auth/*` routes with `jose` and `@supabase/supabase-js` (ADR-005, ADR-006) |
| Migrations numbered vs timestamped | Timestamp-prefixed with a runner (ADR-006) |
| Streaks undefined | PRD BR-021 and `streak_settings` (ADR-003) |
| Daily reminders never expanded; bounce webhook unreachable locally | Rolling one-row-ahead queue; bounces not recorded (ADR-005) |
| Private dashboard notes were not in the service model | Dedicated `WallNoteService`, owned `wall_notes`, serialized note cap and account-deletion integration (PRD Revision 5, ADR-007) |

## 12. Remaining open items

None blocking. Not decided, to be raised through the process in `AGENTS.md` §10 only when needed: the library for sending through Brevo and any lint or formatting tools. (The JWT library, `jose`, and the Supabase client, `@supabase/supabase-js`, are decided in ADR-006.)

S0 records two setup choices in the README: PostgreSQL as a local install or Docker Compose, and whether the demonstration uses Brevo as Supabase's custom SMTP or turns off email confirmation (ADR-005).

Practical points for the demonstration (ADR-005): verify the Brevo sender and keep the Supabase project active beforehand; the free plans suit development and the demonstration only.

## 13. Revisit conditions

- **Structure:** distributed design needed; workload exceeds ADR-004; more than one instance (ADR-001).
- **Economy:** Points stop resetting monthly; Coins gain a cap; challenges may span months (ADR-002).
- **Time:** PRD changes BR-005, BR-007 or BR-021 (ADR-003).
- **Leaderboard:** workload exceeded; multi-instance; latency regularly above 2 s (ADR-004).
- **External:** offline or another reminder channel; reminder volume exceeds the free Brevo limit; Supabase terms change or the pause policy affects the demonstration (ADR-005).
- **Technology:** a member cannot explain the stack; hosting leaves local; free-plan limits stop the demonstration (ADR-006).

## 14. ADR references

- [ADR-001](ADR-001-Architectural-Style-and-Service-Ownership-Boundaries.md) — style, services, tables, transactions, allowed calls
- [ADR-002](ADR-002-Balance-Integrity-Redemption-and-Challenge-Escrow.md) — balances, purchases, escrow
- [ADR-003](ADR-003-time-based-processing.md) — League Time, reset, derived status, timer and study payments
- [ADR-004](ADR-004-leaderboard-computation-and-realtime-delivery.md) — ranking and SSE
- [ADR-005](ADR-005-external-service-boundaries.md) — email, auth, privacy, deletion
- [ADR-006](ADR-006-technology-selection.md) — technology selection
- [ADR-007](ADR-007-Personal-Wall-Notes.md) — private dashboard notes, note limits and account deletion
