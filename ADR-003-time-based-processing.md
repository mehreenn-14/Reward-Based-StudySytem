# ADR-003: Time-Based Processing (League Time, Monthly Reset, Challenge Settlement, Task and Study Status)

## Status

Accepted (revision 4). Depends on PRD Revision 4 (BR-002, BR-003, BR-005, BR-006, BR-007, BR-015, BR-019, BR-021).

## Date and deciders

2026-11-07 (draft); revised 2026-11-08; revised 2026-11-23; accepted 2026-11-24; revision 4 on 2026-11-24 (Stage 2 review). Deciders: all three group members.

## Revision note

Revision 2 (carried forward) used one **League Time (UTC)** for months, resets and challenge deadlines (PRD BR-007), with per-user timezones for Days, streaks and display only (PRD BR-005). The team confirmed on 2026-11-23 that the monthly reset stays on UTC.

Revision 3 changes:
- **Tasks have a date, not a time** (PRD Glossary 3, BR-002, BR-003, BR-006). Task status is derived from a `target_date` and the Student's local "today". The UTC `target_timestamp` and the entry conversion for Tasks are removed.
- **Study awards are paid at each pause or stop** (PRD BR-015), not at Day close. The study-award timing question is closed.
- **Timer behaviour** is recorded (PRD BR-019): one active session, sessions split at local midnight, interrupted sessions counted up to the last heartbeat and paid the next time the Student opens the product.
- **Timezone access (decided 2026-11-24):** the Student's timezone is loaded once per request and passed into the services that need it as a parameter (ADR-001, "Request context"). With no open questions left, the status is **Accepted**.

Revision 4 changes (Stage 2 review, 2026-11-24):
- **The scheduler runs the same idempotent steps every minute** (settle due challenges, reset every eligible wallet, finalise timed-out study sessions). There is no special "first tick of the month" logic, so a wallet skipped because of staked Points is retried on the next tick.
- **The reset statement captures the old balance under a lock** (the earlier `RETURNING` could not return it) and runs in batches.
- **Study data model** is defined: sessions, segments carrying a `local_date` written at the time, and a payments table. The "no job needed" statement is replaced for sessions that time out at 180 minutes, which are a stop and are paid by the scheduler.
- **Active session, interrupted session and timeout** are defined precisely.
- **Timezone changes** no longer move study minutes between Days; the 24-hour limit is recorded as an ADR decision that is not in the PRD. A timezone change also reschedules reminders.
- **Streaks** (PRD BR-021) are derived on read from segments and a settings history table.

## Context

- **PRD BR-005:** Days (streaks, Study Hours per Day) use the Student's local timezone.
- **PRD BR-002, BR-003, BR-006:** a Task is Pending until the end of its target day (local Day) and Overdue after it.
- **PRD BR-007:** Calendar month, Points reset, challenge deadlines and the leaderboard use UTC.
- **ASR 5 – FR-009:** Reset every Student's Points to zero at the end of every League Month, never touching Coins.
- **ASR 6 – FR-012:** Categorise tasks as pending, completed and overdue.
- **Challenges (FR-010):** deadlines are inside the League Month and must settle before the reset (ADR-002).
- **NFR-003:** 180-minute study confirmation with a 5-minute timeout.
- **BR-015, BR-019:** study payments and timer behaviour.

## Alternatives considered

### ASR 5 – Reset

| Option | Notes |
|---|---|
| **A. In-process scheduled worker + database guard** | Self-contained; guard in SQL makes it exactly-once. |
| **B. External cloud scheduler** | Adds a vendor. |
| **X. Per-user local month** (revision 1) | Unfair shared leaderboard, escrow complexity. Rejected again on 2026-11-23. |
| **Y. UTC League Month** | One boundary for everyone; simple; matches BR-007. |

### ASR 6 – Task status

- **A.** Background job writes Overdue (lag, contention).
- **B.** Derive on read from `is_completed` and `target_date` (always accurate, no job).
- **C.** Stored status column (duplicated logic, drift).

## Decision

### ASR 5: Option A with UTC (Y)

A scheduler in the application ticks **every minute** (and once at startup as a catch-up). Each tick runs this fixed order. All three steps are idempotent, so running them when nothing is due does nothing:

1. `ChallengeService.settleDue()`: expire stale pending challenges and settle all accepted challenges whose deadline has passed (ADR-002).
2. `EconomyService.resetDue()`: reset every wallet whose `last_reset_month` is older than the current UTC month and whose `reserved_points = 0`. It returns `{ skippedUserIds }` for wallets that still hold staked Points; the scheduler passes any wallet still skipped one hour into the month to `ReminderService.recordAlert`.
3. `StudyService.finalizeTimedOut()`: stop and pay study sessions whose 180-minute confirmation timed out (see below).

The worker never writes balances itself.

```sql
WITH due AS (
  SELECT user_id, points_balance AS old_points
  FROM wallets
  WHERE last_reset_month < :month_start AND reserved_points = 0
  ORDER BY user_id
  LIMIT 1000
  FOR UPDATE SKIP LOCKED),
upd AS (
  UPDATE wallets w
  SET points_balance = 0, last_reset_month = :month_start
  FROM due WHERE w.user_id = due.user_id
  RETURNING w.user_id)
INSERT INTO economy_transactions (user_id, kind, points_delta, award_key)
SELECT d.user_id, 'MONTHLY_RESET', -d.old_points,
       'reset:' || d.user_id || ':' || :month_start
FROM due d JOIN upd USING (user_id);
```

The statement repeats until a batch returns no rows. Because the selected rows stay locked until commit, a concurrent award waits and then applies after the reset, so the ledger and the balance agree.

- `last_reset_month` is a `DATE NOT NULL`, set to the first day of the current UTC month when the wallet is created, so the `<` guard always works and new Students are not reset twice.
- `EconomyService.award` and `escrow` run the same guarded reset for one wallet before they change it, so Points earned in the first seconds of a new month are not wiped (ADR-002).
- Coins are not touched. The statement names only `points_balance`.
- Batches of 1,000 bound lock time and the burst of leaderboard events; the broadcaster coalesces them (ADR-004).
- Because all Students reset together, the lag is the tick interval (about 1 minute), not an hour.

### ASR 6: Option B

Persist only `is_completed` and `target_date` (`DATE`, a calendar day with no time of day). Derive on read, using the Student's local "today" (the date of the injected clock in the Student's `user_timezone`):
- **Completed** if `is_completed`.
- **Pending** if not completed and `target_date >= local today`.
- **Overdue** if not completed and `target_date < local today`.

A Task is therefore still Pending at 23:59 on its target day and becomes Overdue at local midnight (BR-002, BR-003). BR-006 holds automatically: moving the date to today or later makes the Task Pending again.

- **Entry:** the client submits the target date; no time of day and no UTC conversion is involved for Tasks.
- **Index:** partial index `tasks (user_id, target_date) WHERE is_completed = false`.
- No background job is needed.
- The Student's `user_timezone` is loaded once per request by the authentication middleware and passed into `TaskService` as a parameter (ADR-001, "Request context"). The local "today" is the date of the injected clock in that timezone.

### Challenge expiry and settlement

`ChallengeService.settleDue()` is run by the same minute scheduler. It evaluates deadlines in UTC (BR-007).

### Study sessions, NFR-003 and study payments

`StudyService` owns three tables and the streak tables:

| Table | Columns |
|---|---|
| `study_sessions` | `id`, `user_id`, `state` (`ACTIVE`, `PAUSED`, `STOPPED`, `INTERRUPTED`), `started_at`, `last_heartbeat_at`, `confirmed_until` (nullable), `stopped_at` (nullable) |
| `study_segments` | `id`, `session_id`, `user_id`, `local_date`, `started_at`, `ended_at` (nullable while running), `minutes` (set when the segment closes) |
| `study_payments` | `id`, `user_id`, `local_date`, `session_id`, `event_no`, `day_minutes_total`, `coins_total_paid`, `points_total_paid`, `created_at`; unique on (`session_id`, `event_no`, `local_date`) |

- A **segment** is the time between start or resume and pause or stop, cut at local midnight. Pauses are simply the gaps between segments, so paused time is excluded. The `local_date` is written when the segment is recorded, using the Student's `user_timezone` at that moment. Daily Study Hours and streaks are sums of segments by `local_date` (BR-005), so a later timezone change cannot move minutes between Days.
- **Active session (BR-019):** a Student can have only one session in `ACTIVE` or `PAUSED`. Both states block starting another. A `PAUSED` session cannot resume on a later local Day; it is closed at the next opportunity with no extra minutes, since its time was paid at the pause.
- **Heartbeat:** the client sends one about every 60 seconds. A browser tab in the background keeps counting, because time is measured from timestamps.
- **Interrupted session (BR-019):** an `ACTIVE` session with no heartbeat for 3 minutes is treated as `INTERRUPTED` and counted up to its last heartbeat. Its payment is made the next time the Student opens the product; starting a new session finalises any interrupted session first.
- **Timeout (NFR-003):** at 180 continuous minutes the client asks for confirmation. If none arrives within 5 minutes, the session stops and counts 180 minutes. This is a **stop**: `StudyService.finalizeTimedOut()` (called by the scheduler every minute) closes it and pays it. Where the heartbeat also stopped, the interrupted rule applies and the earlier of the two end times is used.
- **Payments:** at each pause or stop, and at the finalisation of an interrupted or timed-out session, `StudyService` takes a per-user advisory lock (`pg_advisory_xact_lock`) so a finalisation and a new session cannot race. For each local Day touched it computes the Day's total minutes from segments, derives the Coins (minutes ÷ 3) and Points (minutes ÷ 6) it is worth, subtracts the latest `study_payments` totals for that Day, and calls `EconomyService.award` with the difference, keyed as in ADR-002. There is no Day-close job for study awards.

### Streaks (PRD BR-021)

`streak_settings(user_id, min_minutes, effective_from)` keeps a history row each time the Student changes their minimum (1 to 1440 minutes, a whole number). A change applies from the day it is made. A Day meets the streak when its segment total is at least the minimum in force on that Day. The current streak is the count of consecutive Days that met it, ending today if today has met it and otherwise ending yesterday. It is computed on read; no counter is stored and no award is made.

### Timezone capture

`user_timezone` (IANA name) is detected by the browser at first sign-in, shown to the Student for confirmation during profile setup (ADR-005), and stored by `UserService`. Until it is confirmed it is `UTC`.

- A change applies from that moment. Study minutes keep the `local_date` they were recorded with, and streak minimums keep their `effective_from`. Task status is derived on read from the Student's **current** timezone (BR-002, BR-003), so it follows the new timezone.
- **A Student can change timezone at most once every 24 hours.** This limit is an architectural decision of the team, not a PRD requirement. It stops the timezone being used to game streaks and Task status. It is a named constant (`TIMEZONE_CHANGE_MIN_INTERVAL_HOURS`, 24).
- A change has no effect on the League Month, resets or challenges.
- When the timezone changes, `UserService` calls `ReminderService` in the same transaction so the Student's reminder schedules take the new timezone and the next reminder is rescheduled (ADR-005).


## Rationale

- One shared boundary makes the leaderboard fair and removes cross-timezone escrow, the undecided deadline timezone and the "lag up to one hour".
- Settle-then-reset ordering eliminates cross-month escrow.
- Derived task status is always accurate with zero jobs, and a date-only target removes time-of-day conversion for Tasks.
- Paying study at each pause or stop gives immediate feedback and needs no Day-close job.

## Trade-offs / Consequences

- A Student far from UTC sees the month change at an odd local hour (for example, midday in some regions). Accepted for fairness; the UI shows "resets at <local time>".
- Study Days remain local while months are UTC: study minutes belong to the local Day they were studied in, and the `created_at` of the payment decides the League Month.
- Task status now depends on the Student's timezone at read time, so every request that derives it carries the timezone (ADR-001, "Request context").
- Reset is one burst per month; batching and event coalescing keep it within the workload assumptions.
- With more than one application instance, the reset still runs exactly once per wallet because of the SQL guard; add `FOR UPDATE SKIP LOCKED` in the batch selection to avoid lock waits.
- A payment for an interrupted session is delayed until the Student next opens the product, and study paid after a challenge deadline does not count toward that challenge (ADR-002).
- The scheduler now also finalises timed-out study sessions, so it has one more responsibility than in earlier revisions.
- A Student who changes timezone sees Task statuses move with the new timezone, but their study history and streaks stay as they were recorded.

## Assumptions

- PRD BR-005, BR-007, BR-015 and BR-019.
- One application instance (ADR-001).

## Open Questions

None.

Resolved:
- When the scheduler settles and resets: every tick, idempotently (revision 4).
- Where study payments and per-Day totals are recorded: `study_segments` and `study_payments` (revision 4).
- What happens to study history on a timezone change: nothing; Days are stored at write time (revision 4).
- How `TaskService`, `StudyService` and `ReminderService` obtain the Student's `user_timezone`: loaded once per request and passed in as a parameter (Option A, decided by the team on 2026-11-24). Reminder schedules do not need a lookup, because they store the Student's timezone when they are created (ADR-005).
- Timing of the study award: at each pause or stop (BR-015).
- Handling of sessions interrupted by a closed tab: counted up to the last heartbeat, paid on the next visit (BR-019).

## Revisit If

- The PRD changes BR-005 or BR-007 (for example a per-region league).
- The deployment stops being a single monolith.
- Challenges are allowed to span months.
