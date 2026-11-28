# S11 & S12 Audit Report

## 1. Requirements Status Table

### S11 — Live Leaderboard (FR-007, NFR-004, AC-007, ADR-004)

| Requirement | Status | File & Line Reference |
|---|---|---|
| Rank on `wallets.total_points` (`points_balance + reserved_points`) using `RANK()` at `READ COMMITTED`; index on `(total_points DESC, user_id)` | Implemented | `src/data-access/migrations/202611250000_baseline.sql:23-28`, `src/economy/economy.repository.ts:291-329` |
| Top 10 plus viewer's own row; visible fields ONLY `rank`, `display_name`, `total_points` enforced in service-layer DTO | Implemented | `src/economy/economy.interface.ts:52-58`, `src/economy/economy.service.ts:261-289` |
| Exclude deleted Students (`deleted_at IS NOT NULL`) and Students with no display name | Implemented | `src/economy/economy.repository.ts:312-313` |
| True rank across all Students (rank before filter); tie group crossing row 10 cut by `lower(display_name), user_id` | Implemented | `src/economy/economy.repository.ts:302-320` |
| Query lives in `EconomyService`'s repository (documented read-only exception) | Implemented | `src/economy/economy.repository.ts:291-330` |
| `PointsChanged` published via `tx.afterCommit`; `LeaderboardBroadcaster` coalesces to <=1 query/sec and pushes full snapshot | Implemented | `src/economy/economy.service.ts:155-159,240-246`, `src/presentation/sse/leaderboard-broadcaster.ts:19-115` |
| SSE endpoint cookie-authenticated, closes at token expiry, heartbeat comments, connection limit (500); React `EventSource` with reconnect/refresh | Implemented | `src/presentation/app.ts:62-97`, `src/presentation/controllers/leaderboard.controller.ts:6-64`, `client/src/LeaderboardPage.tsx:39-111` |
| NFR-004: update within 5 s (measured server-side commit-to-SSE-write) | Implemented | `src/presentation/sse/leaderboard-broadcaster.ts:102-105`, `src/shared/config.ts:47-56` |
| Staking Points does not change rank (`total_points` includes `reserved_points`) | Implemented | `src/data-access/migrations/202611250000_baseline.sql:23` |

### S12 — Scheduler & Monthly Reset, UTC (FR-009, BR-007, AC-009, ADR-003)

| Requirement | Status | File & Line Reference |
|---|---|---|
| `EconomyService.resetDue()`: sets `points_balance = 0`, `last_reset_month = month_start` where `last_reset_month < month_start AND reserved_points = 0`, batched `FOR UPDATE SKIP LOCKED`, `MONTHLY_RESET` ledger rows (`-old_points`, `reset:{user_id}:{month_start}`), Coins untouched | Implemented | `src/economy/economy.repository.ts:125-163`, `src/economy/economy.service.ts:228-258` |
| Skipped wallets (`reserved_points > 0`) returned by `resetDue()`; caller records alert via `ReminderService.recordAlert` after 1h; retried on later ticks | Implemented | `src/economy/economy.repository.ts:166-178`, `src/presentation/workers/scheduler.worker.ts:43-75` |
| Stale-wallet reset inside `award` consistent with `resetDue()` (no double reset, no lost Points) | Implemented | `src/economy/economy.service.ts:296-312`, `src/economy/economy.repository.ts:101-119` |
| Scheduler worker: minute tick + startup catch-up; order `settleDue()`, `resetDue()`, `finalizeTimedOut()`; no-op hooks; error isolation without secret logging; non-overlapping ticks | Implemented | `src/presentation/workers/scheduler.worker.ts:28-115`, `src/index.ts:109-113` |
| `PointsChanged` published after commit and coalesced | Implemented | `src/economy/economy.service.ts:240-246`, `src/index.ts:48-56` |
| Ledger reconciliation invariant (`points_balance = SUM(points_delta)`, etc.) | Implemented | `tests/s12-scheduler.test.ts:92-106` |

## 2. Hard Rules Violations

None found.

## 3. Missing / Failing Key Checks

- All 14 PostgreSQL-backed test files fail during `beforeAll` / DB connection with `error: password authentication failed for user "postgres"` against `TEST_DATABASE_URL`.
- Minor test-coverage gaps in `tests/s11-leaderboard.test.ts` (fixed in Step 2):
  - Viewer at position 40 (previously tested 15 Students).
  - Mixed tie sequence `(1, 2, 2, 4)` and tie group crossing row 10 after non-1 ranks.
- Out-of-scope check: "a timed-out session is stopped and paid within a tick" belongs to S5 (`NOT TESTED`).

## 4. Missing Files

None; all S11 and S12 implementation and test files already exist in the repository.

## 5. Document Contradictions

None found.
