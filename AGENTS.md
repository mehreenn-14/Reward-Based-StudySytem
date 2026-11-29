# AGENTS.md — Operating Instructions for AI Coding Agents

This file tells you **what to do and what not to do**. The *why* lives in `architecture.md` and the ADRs. Work inside the architecture below; do not invent a structure of your own.

Updated for PRD Revision 5 and ADR-001 to ADR-007 (all Accepted; ADR-001 at revision 5, ADR-002 to ADR-005 at revision 4, ADR-006 at revision 2).

---

## 1. Project intent

A web-based student productivity platform (browser only, no offline mode).

- Students manage tasks (each with a **date**, no time of day), study sessions, streaks and long-term goals.
- Two separate currencies:
  - **Points**: reset every UTC month; drive leaderboard rank; can be staked in challenges.
  - **Coins**: never reset, no cap; spent on Rewards from the Student's own Reward Store. Rewards have **no connection to Tasks**.
- Students challenge each other with Points wagers (escrowed).
- A leaderboard (top 10 plus the viewer's own row) updates live (Server-Sent Events).
- Email reminders are sent on Student-defined schedules.
- Students keep up to 10 private Personal Wall Notes on the home dashboard; each note is 1–500 trimmed characters and is unrelated to Tasks or Goals.

Correctness of balances, time boundaries and concurrency is the top priority.

---

## 2. Reference documents and precedence

Read these before writing code. Higher entries win a conflict.

1. `validatedPRD.md` (Revision 5, referred to as the PRD): requirements FR-xxx, NFR-xxx, CON-xxx, BR-xxx, AC-xxx.
2. `ADR-001` … `ADR-007`: the architectural decisions.
   - 001 style, services, table ownership, transactions, allowed calls, request context
   - 002 balances, purchases, escrow
   - 003 League Time, reset, settlement, derived status, timer and study payments
   - 004 leaderboard and SSE
   - 005 email, authentication, privacy, deletion
   - 006 technology selection
   - 007 personal wall notes
3. `architecture.md`: derived overview. If it disagrees with an ADR, follow the ADR and report the mismatch.
4. This file.

You must respect all existing ADRs. Do not contradict, bypass or silently "improve" an ADR. To change one, follow §10.

---

## 3. Layers and components

```
Presentation   controllers, JWT middleware, SSE endpoint, worker entry points
     │
Service Layer  UserService  EconomyService  TaskService  StudyService
               RewardService  ChallengeService  ReminderService  WallNoteService
               (+ EmailService interface)
     │
Data Access    repositories, SQL, transaction handling
     │
PostgreSQL
```

The style is the Traditional Layered Monolith (ADR-001): one deployable, one instance initially, with domain boundaries enforced logically inside the Service Layer.

Layer rules:
- Controllers and workers contain **no business logic** and never import repositories or the database client. They validate input, call one service method, and map the result.
- Services never import anything from Presentation.
- Only the Data Access Layer contains SQL.

### Ownership (exclusive write access)

| Service | Owns |
|---|---|
| `UserService` | `user_profiles` (including `user_timezone`; `display_name` is unset until profile setup) |
| `EconomyService` | `wallets`, `economy_transactions` |
| `TaskService` | `tasks` |
| `StudyService` | `study_sessions`, `study_segments`, `study_payments`, `streak_settings` |
| `RewardService` | `rewards` (the Student's Reward Store), `long_term_goals` |
| `ChallengeService` | `challenges` |
| `ReminderService` | `reminder_schedules`, `scheduled_reminders`, `system_alerts` (other code writes alerts only by calling `recordAlert`) |
| `WallNoteService` | `wall_notes` |

Only the owner writes its tables. Never add a column to another service's table without raising it (§10).

---

## 4. Dependency and interface rules

**Allowed service-to-service calls (caller → callee). Anything not listed is forbidden.**

| Caller | May call |
|---|---|
| `TaskService` | `EconomyService` (award) |
| `StudyService` | `EconomyService` (award) |
| `RewardService` | `EconomyService` (spend Coins; `isProcessed` for a purchase key) |
| `ChallengeService` | `EconomyService` (escrow, settle, earned-points query) |
| `UserService` | `EconomyService` (create wallet at provisioning); `ChallengeService`, `TaskService`, `StudyService`, `RewardService`, `ReminderService` (account deletion, timezone change, `recordAlert`); `WallNoteService` (account deletion only) |
| `ReminderService` | `EmailService` |
| `WallNoteService` | nothing |
| `EconomyService` | nothing (it is a leaf; it must not call any other service, including `ReminderService`; it returns skipped wallets to its caller) |

Rules:
- Do **not** introduce a dependency not in the table. For example, `EconomyService` must never call `ChallengeService`, `TaskService` must never call `RewardService`, and `ReminderService` must not read Tasks (reminders are not tied to Tasks). If you need one, stop and raise it (§10).
- Any service except `EconomyService`, and workers, may call `ReminderService.recordAlert` to report an operator alert. Never insert into `system_alerts` directly.
- `ChallengeService` never calls `UserService` (it would be circular). The browser resolves a display name to an id through a `UserService` lookup and sends the id.
- Communication goes through the target service's public interface, never its repositories or tables.
- No circular dependencies.
- **Transactions:** the *orchestrating* service opens the transaction and passes the `tx` handle into the callee. The callee writes only its own tables. Controllers and workers never open transactions.
- **No external HTTP call (email provider, auth provider) inside a transaction.**
- Domain events (e.g. `PointsChanged`) are published only **after commit**.
- `EmailService` is the only way to send email, and only `ReminderService` uses it. Application code must not import the email provider's SDK or client directly.
- **Request context (ADR-001):** the authentication middleware loads the Student's `user_id` and `user_timezone` from `UserService` once per request and puts them in the request context. Controllers pass them into service methods as parameters. `TaskService`, `StudyService` and `ReminderService` never call `UserService` to look up the timezone. If the profile has no display name yet, the middleware allows only `/me` and `/profile/setup` and returns 409 `PROFILE_INCOMPLETE` for the rest.
- **`tx.afterCommit(callback)`:** the transaction helper runs callbacks after `COMMIT` and drops them on rollback. `EconomyService` publishes `PointsChanged` this way. Never publish an event from inside a transaction.

**Documented read-only exceptions** (no others are allowed):
1. The leaderboard query joins `wallets` with `user_profiles` for `display_name` (ADR-001, ADR-004). It lives in `EconomyService`'s repository and returns only `rank`, `display_name`, `total_points`.
2. `ChallengeService` obtains earned Points through an `EconomyService` method; it never queries the ledger directly.
3. `WallNoteService`'s repository locks the matching active `user_profiles` row before note mutations, returning only whether the profile is active. This prevents writes after account deletion and serializes note mutations with deletion (ADR-001 revision 5, ADR-007).

---

## 5. Responsibilities you must preserve

**Balances (ADR-002)**
- `EconomyService` is the only code that changes `points_balance`, `reserved_points`, `coins_balance`, `last_reset_month` or inserts ledger rows. Never run raw balance SQL elsewhere.
- Every balance change writes an `economy_transactions` row, in the same transaction. Kinds: `AWARD`, `REDEEM` (the ledger kind for a Reward purchase), `ESCROW_HOLD`, `ESCROW_PAYOUT`, `ESCROW_REFUND`, `MONTHLY_RESET`.
- Every award requires a deterministic `award_key` and uses `INSERT … ON CONFLICT (award_key) DO NOTHING`; change the wallet only if a row was inserted. Keys: `task:{user_id}:{task_id}`, `study:{user_id}:{session_id}:{event_no}:{local_date}`, `purchase:{user_id}:{request_id}`. There is no streak key; streaks earn nothing (BR-021).
- **`EconomyService` interface (ADR-002):** `award(tx, {userId, key, points, coins, refType?, refId?})` and `spendCoins(tx, {...})` return `{ applied }`; a duplicate key returns `applied:false` and is not an error; `spendCoins` throws `InsufficientCoins`. `isProcessed(tx, key)`, `escrow`, `settleEscrow`, `earnedPoints`, `resetDue()` (returns `{ skippedUserIds }`) and `createWallet(tx, userId)` complete it. `award` and `escrow` first apply the guarded reset to a wallet whose month is stale.
- Wallet columns keep `CHECK (>= 0)`. Tests must verify: wallet column = sum of ledger deltas.
- Task completion is final; no un-complete, and a completed Task cannot be edited.
- **Task awards (BR-014):** a fixed 5 Points, and Coins by priority (High 30, Medium 20, Low 10), using the priority at the moment of completion. Amounts come from named constants, never from the client.
- **Study awards (BR-015):** 20 Coins and 10 Points per hour, paid in proportion at each pause or stop. For each local Day, Coins = total study minutes ÷ 3 and Points = total study minutes ÷ 6, rounded down; pay the difference from what has already been paid that Day. `StudyService` works this out from `study_segments` and `study_payments` and calls `EconomyService.award` once per Day touched. A stop that crosses local midnight therefore makes two awards with two keys.
- **Reward purchase (BR-012, BR-016):**
  - `RewardService.buy` opens the transaction, first asks `EconomyService.isProcessed(tx, purchase_key)` (if true, return the same success and change nothing, even if the Reward has been deleted since), reads the cost from the Student's own Reward row, and calls `EconomyService.spendCoins(tx, ...)`.
  - The deduction is conditional (`coins_balance >= cost`). If the Student has too few Coins, roll back with a domain error.
  - **Never accept `cost` from the client.** The client sends only the reward id and a unique `request_id` for each confirmation; the same `request_id` must charge only once.
  - A Reward stays in the store after a purchase and can be bought again. No purchase history is shown to the Student.
  - Ledger `ref_id` has no foreign key to `rewards`, because Rewards can be deleted at any time.

**Challenges (ADR-002, PRD BR-008 to BR-011, BR-018)**
- Escrow happens at **acceptance**, locking both wallets with `FOR UPDATE ORDER BY user_id ASC`.
- Settlement releases **both** reserves; the winner gets `2 × wager`; ties and system cancellation refund both.
- Deadlines must satisfy `now() < deadline < start of next UTC month` when sent. Never allow a challenge to cross a month boundary.
- Accepting updates the challenge only `WHERE state='PENDING' AND deadline > now() AND recipient_id = :user_id`; zero rows aborts.
- A Student cannot challenge themselves (`CHECK`). One open challenge per pair is a partial unique index on `LEAST(sender,recipient)`, `GREATEST(...)` for `PENDING` and `ACCEPTED`; map the unique violation to a domain error.
- The wager is a whole number of at least 1, with no maximum other than the available-Points rule.
- Only one open challenge (`PENDING` or `ACCEPTED`) can exist between the same two Students, also under concurrent requests (the index above).
- The winner is decided by `AWARD` ledger Points whose `created_at` is between acceptance and the deadline, obtained through an `EconomyService` method. Study paid after the deadline does not count.

**Time (ADR-003)**
- **UTC League Time:** month, reset, challenge deadlines, leaderboard.
- **Local timezone** (`user_timezone`, IANA): Days, streaks, study Days, task status, and display. It arrives through the request context (§4).
- Store instants as `TIMESTAMPTZ` (UTC). **Tasks store a `target_date` (`DATE`), with no time of day.**
- The scheduler runs every minute and at startup: `ChallengeService.settleDue()`, then `EconomyService.resetDue()`, then `StudyService.finalizeTimedOut()`. All three are idempotent, so there is no "first tick of the month" logic; a wallet skipped for staked Points is retried on the next tick, and one still skipped an hour into the month is reported through `ReminderService.recordAlert`. Workers never write balances. The reset never touches `coins_balance`.
- **Never create a task `status` column.** Derive on read: Completed if completed; Pending if `target_date` is today or later in the Student's local Day; Overdue if earlier.
- **Study data (ADR-003):** minutes are stored as `study_segments` carrying a `local_date` written when they are recorded, using the timezone at that time; a timezone change never moves them. Paid totals per Day are in `study_payments`. Take a per-user advisory lock (`pg_advisory_xact_lock`) while computing a payment.
- **Timer (BR-019):** one session in `ACTIVE` or `PAUSED` per Student; pause is allowed within the same Day and a session cannot resume after the Day ends; a session crossing local midnight is split at midnight; a backgrounded tab keeps counting. A heartbeat arrives about every 60 seconds; an `ACTIVE` session with no heartbeat for 3 minutes is `INTERRUPTED`, counted up to its last heartbeat, and paid the next time the Student opens the product (starting a new session finalises it first). A session still ends at 180 continuous minutes without confirmation, with a 5-minute timeout (NFR-003); that is a stop, paid by `finalizeTimedOut()`.
- **Streaks (BR-021):** `streak_settings` is a history of the Student's minimum (1 to 1440 minutes); a change applies from the day it is made. Derive the streak on read from segments; never store a counter and never award anything.
- **Timezone:** a Student can change timezone at most once per 24 hours (a team decision in ADR-003, not a PRD rule; named constant). A change reschedules the Student's reminders through `UserService` → `ReminderService` in the same transaction. Task status is derived from the current timezone.


**Leaderboard (ADR-004)**
- Rank on `total_points` (`points_balance + reserved_points`), `RANK()`, READ COMMITTED.
- Show the **top 10** plus the viewer's own row, with only `rank`, `display_name`, `total_points`. Tied Students share a rank. One statement ranks all Students first, then filters (never rank after filtering). Order within a tie is by lower-cased display name, then `user_id`. Students with no display name or with `deleted_at` set are excluded.
- Broadcast through a coalescing broadcaster (at most one ranking query per second). Do not recompute per client or per mutation.

**External services (ADR-005)**
- Reminder worker: claim with a lease (short transaction), send outside any transaction, record the result. Retries after 1, 5 and 30 minutes; then `FAILED_PERMANENT`, record an alert through `recordAlert`, and show the Student an in-app notice (`student_notified_at`). Queue only the next occurrence of each schedule; insert the next daily row when one finishes; a row more than 1 hour late is `EXPIRED`. Do not try to record bounces or complaints.
- Reminder schedules (BR-020): one-off (date and time) or daily (time); message of 1 to 100 characters; up to 10 schedules per Student; Student's local timezone; not tied to Tasks.
- Personal Wall Notes (BR-023): private to the Student, dashboard-only, 1–500 trimmed characters, up to 10; create/edit/delete; no Tasks, Goals, Points or Coins connection. `WallNoteService` owns `wall_notes`; note creation serializes count-and-insert with a per-user advisory lock. Account deletion removes all notes in its transaction.
- Email/auth failure must never roll back a domain transaction.
- Authentication is Supabase Auth, server-mediated: the browser calls `/api/auth/sign-up`, `/sign-in`, `/refresh`, `/sign-out`, `/recover`, `/update-password`; the server calls Supabase with `@supabase/supabase-js` and sets an access cookie and a refresh cookie (HttpOnly, SameSite=Lax; `Secure` by environment configuration). The JWT is verified locally with `jose` against the published signing keys. State-changing routes accept only JSON. The Supabase `service_role` key is a server-side secret and must never reach the browser.
- Provisioning creates the profile with no display name and the wallet in one transaction. The Student then completes profile setup (display name, timezone) before other routes work.
- Display names are unique (case-insensitive) and 3 to 20 characters (BR-017), enforced by `UNIQUE (lower(display_name)) WHERE display_name IS NOT NULL`, including under concurrent sign-ups.
- Account deletion anonymises; it never deletes ledger rows. The call to delete the account at the provider runs after the database transaction commits.

**Security**
- Every service method receives the authenticated `user_id` and checks ownership (for example, only the recipient accepts a challenge). Never trust a `user_id` from the request body.
- Never log tokens, emails or secrets. Secrets come from environment configuration, never from source.

---

## 6. Agreed technologies

All of these are **decided** (ADR-001, ADR-004, ADR-005, ADR-006).

| Concern | Decision |
|---|---|
| Language | TypeScript on Node.js |
| Server framework | Express (including the SSE endpoint) |
| Frontend | React with Vite, served by the same application |
| Database | PostgreSQL, local installation or Docker Compose (the README states which) |
| Database access | The `pg` driver, SQL only in the Data Access Layer, timestamp-prefixed forward-only `.sql` migrations (`YYYYMMDDHHmm_name.sql`) with a small runner, **no ORM** |
| Tests | Vitest and supertest against a real test PostgreSQL |
| Architecture | Traditional Layered Monolith, one deployable, one instance initially |
| Leaderboard delivery | Server-Sent Events |
| Reminder queue | PostgreSQL table, no broker |
| Authentication | Supabase Auth through server-mediated routes, `@supabase/supabase-js`, JWT in an HttpOnly cookie |
| JWT verification | `jose`, against the published signing keys |
| Email | `EmailService` with a Brevo adapter (free plan) and a console/log adapter for development |
| Hosting | Local |

**Not decided:** the library used to send through Brevo, and any lint or formatting tools. Raise any of these through §10 before adding it.

Do not add a technology that is not in this table.

---

## 7. Project structure conventions

The language is TypeScript on Node.js. These conventions are layout-neutral: propose a concrete folder layout for human approval before creating it.

- One top-level module per service, named exactly: `user`, `economy`, `task`, `study`, `reward`, `challenge`, `reminder`, `wall-note`. Each exposes a public interface and keeps its repositories and internals private.
- Separate top-level areas for `presentation` (controllers, middleware, SSE, workers) and `data-access` (migrations, shared transaction helper).
- Shared code (types, errors, clock, config) goes in a `shared` area and must not contain business rules.
- Migrations are timestamp-prefixed (`YYYYMMDDHHmm_name.sql`), forward-only and live in one place; the baseline migration holds `user_profiles`, `wallets` and `economy_transactions`. Each member writes migrations only for their own tables; a fix to a merged migration is a new migration.
- Database naming: primary key `id` (wallets use `user_id` as PK/FK); foreign keys `<entity>_id`; timestamps `TIMESTAMPTZ`; tables are plural snake_case.
- All time comes from an injected clock, never directly from the system clock in business logic, so month, Day and deadline logic is testable.
- Domain errors are typed (insufficient coins, reward not found, challenge state invalid, and so on); controllers map them to HTTP codes.
- Tests: each rule in §5 that protects money, time or concurrency needs a test: duplicate award, repeated purchase request (also after the Reward is deleted), concurrent purchases, study payment difference, a stop across local midnight paying two Days, concurrent challenge acceptance, acceptance after the deadline, one open challenge per pair under concurrent requests, challenge restrictions, reset exactly once, a skipped wallet reset on a later tick, a stale wallet reset inside an award, Task Pending to Overdue at local midnight, display-name uniqueness, a rollback publishing no `PointsChanged`, the leaderboard own-rank being the true rank, ledger reconciliation, note ownership and validation, the concurrent 10-note cap, and account-deletion cleanup.
- Add an architecture test (or lint rule) that fails on: a controller importing a repository; a service writing a table it does not own; a service-to-service call not in the §4 table.
- Name the PRD requirement or ADR a change implements in the commit or PR description (for example `FR-008, ADR-002`).

---

## 8. Do not do without explicit human approval

- Introduce a new framework, library, database, cache, message broker, external service or cloud product, or replace anything in §6.
- Add microservices, a second database, or an ORM.
- Add a service-to-service dependency not listed in §4, or a new service.
- Change layer boundaries or table ownership.
- Write balances outside `EconomyService`; take `cost`/prerequisites from client input.
- Add a persisted task status column, or a time of day to Tasks.
- Link Rewards to Tasks, or show a purchase history.
- Run more than one application instance, or add `LISTEN/NOTIFY`/multi-instance behaviour.
- Let challenges cross a UTC month boundary, or change what Points/Coins do.
- Make any external HTTP call inside a transaction.
- Change an ADR, the PRD, or this file.
- Delete or rewrite existing migrations, or run destructive data operations.

---

## 9. Handling ambiguity and conflicts

**Blocking: stop, write a short summary, and ask.** Cite the PRD/ADR sections in conflict and give two options with a recommendation. Cases:
- Two documents contradict each other on money, rank, time boundaries, concurrency or security.
- The task needs something in §8.
- The PRD is silent on behaviour that changes balances or rank.
- An undecided item from §6 is needed.

**Non-blocking defaults:** none. All PRD open questions were closed in Revision 3.

**Named configuration constants.** Never use magic numbers; keep these in configuration:

| Constant | Value | Source |
|---|---|---|
| Task Points | 5 | BR-014 |
| Task Coins by priority | High 30, Medium 20, Low 10 | BR-014 |
| Study minutes per Coin | 3 | BR-015 |
| Study minutes per Point | 6 | BR-015 |
| Minimum Reward cost | 10 Coins (no maximum) | BR-016 |
| Title lengths | Task 1–100, Reward 1–100 characters | FR-002, BR-016 |
| Display name length | 3–20 characters | BR-017 |
| Reminder message length | 1–100 characters | BR-020 |
| Maximum reminder schedules | 10 per Student | BR-020 |
| Leaderboard rows | 10 plus the viewer's own row | FR-007 |
| Study confirmation | 180 minutes, 5-minute timeout | NFR-003 |
| Heartbeat interval | 60 seconds | BR-019 |
| Interrupted threshold | 3 minutes without a heartbeat | ADR-003 |
| Streak minimum | 1 to 1440 minutes | BR-021 |
| Timezone change interval | 24 hours (ADR decision, not in the PRD) | ADR-003 |
| Scheduler tick | 60 seconds | ADR-003 |
| Reminder lease; retry backoff | 2 minutes; 1, 5, 30 minutes | ADR-005 |
| Reminder late tolerance | 1 hour, then `EXPIRED` | ADR-005 |
| Top-10 tie order | lower-cased display name, then `user_id` | ADR-004 |
| Personal Wall Notes | Up to 10 per Student; 1–500 trimmed characters | BR-023, ADR-007 |

Never guess a requirement, and never fill a gap by inventing a new component.

---

## 10. Raising an architectural decision

If your work needs something the ADRs do not cover or contradict:
1. Stop implementing that part.
2. Write a short proposal: the problem, the affected ADR/PRD IDs, two or more options, the consequences, your recommendation.
3. Wait for human approval. Approved changes are recorded as a new or revised ADR **before** code depends on them; then update `architecture.md` and, if operational rules change, this file.

---

## 11. Definition of done for every change

- [ ] Satisfies the cited PRD requirement(s) and does not violate any ADR.
- [ ] Respects layers, ownership and the §4 dependency table.
- [ ] Money/time/concurrency rules in §5 are tested.
- [ ] No external call inside a transaction; no technology added that is not in §6.
- [ ] Constants come from configuration, not from magic numbers in code.
- [ ] Docs updated only through the process in §10.
