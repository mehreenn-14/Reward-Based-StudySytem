# S11 & S12 Test Results

## 1. Real, Unedited Command Output

```text
> reward-based-study-system@0.1.0 typecheck
> tsc -p tsconfig.test.json --noEmit && tsc -p tsconfig.client.json --noEmit


> reward-based-study-system@0.1.0 test
> vitest run


 RUN  v3.2.7 C:/Users/dell/OneDrive/introToSe/Reward-Based-StudySytem

 ❯ tests/health-and-auth.test.ts (4 tests | 1 failed) 255ms
   × Health endpoint and dev auth stub (Key Check 4) > GET /api/health returns 200 with ok status against live PostgreSQL 211ms
     → expected 503 to be 200 // Object.is equality
   ✓ Health endpoint and dev auth stub (Key Check 4) > GET /api/health returns 503 when database check fails 5ms
   ✓ Health endpoint and dev auth stub (Key Check 4) > dev auth stub is inactive unless AUTH_MODE=dev 4ms
   ✓ Health endpoint and dev auth stub (Key Check 4) > dev auth stub injects userId and userTimezone and enforces 409 PROFILE_INCOMPLETE (ADR-001, ADR-005) 32ms
 ❯ tests/s11-leaderboard.test.ts (11 tests | 11 skipped)
   (beforeAll failed: error: password authentication failed for user "postgres")
 ❯ tests/s12-scheduler.test.ts (9 tests | 9 skipped)
   (beforeAll failed: error: password authentication failed for user "postgres")

 Test Files  14 failed | 2 passed (16)
      Tests  1 failed | 31 passed | 120 skipped (152)
   Start at  10:47:50
   Duration  13.92s (transform 835ms, setup 0ms, collect 6.89s, tests 1.77s, environment 3ms, prepare 1.89s)
```

*(Note: `tests/architecture.test.ts` and `tests/clock-and-config.test.ts` passed all tests; all 14 PostgreSQL-backed test files failed on `pool.connect()` with `error: password authentication failed for user "postgres"` against `TEST_DATABASE_URL`.)*

## 2. Key Checks Table

| Slice / Requirement | Test Type | Input / Condition | Expected | Actual | Pass / Fail |
|---|---|---|---|---|---|
| S11 / NFR-004, AC-007 | Integration (Vitest + SSE) | `total_points` change committed; connected SSE client | Update delivered within 5 s; prints server-side commit-to-write ms | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S11 / FR-007, ADR-004 | Integration (Vitest + PG) | 9, 10, 11 Students; viewer in top 10 | Exactly 10 rows + own row; viewer in top 10 not duplicated | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S11 / FR-007, ADR-004 | Integration (Vitest + PG) | 40 Students; viewer at position 40 | Own rank is true rank (40) across all Students | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S11 / FR-007, ADR-004 | Integration (Vitest + PG) | Tied ranks `1, 2, 2, 4` and tie group crossing row 10 | Shared rank; tie cut by `lower(display_name), user_id` | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S11 / ADR-004, ADR-005 | Integration (Vitest + PG) | Students with `display_name = NULL` or `deleted_at IS NOT NULL` | Excluded from leaderboard | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S11 / FR-007, ADR-004 | Integration (Vitest + PG) | Leaderboard snapshot payload | Only `rank`, `displayName`, `totalPoints` | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S11 / ADR-004 | Integration (Vitest + SSE) | 10 awards inside one transaction / 1 s | At most 1 ranking query | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S11 / ADR-004, ADR-005 | Integration (Vitest + supertest) | Unauthenticated `GET /api/leaderboard`; expired JWT | 401 `UNAUTHORIZED`; stream closes on expiry (`auth-expired`) | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S11 / ADR-002, ADR-004 | Integration (Vitest + PG) | Move Points from `points_balance` to `reserved_points` | Rank and `totalPoints` unchanged | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S12 / FR-009, ADR-003 | Integration (Vitest + PG) | `resetDue()` called 1, 2, 3 times | Reset once per wallet per month; no extra ledger rows | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S12 / FR-009, AC-009 | Integration (Vitest + PG) | Wallet with Points and Coins | Coins unchanged | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S12 / ADR-002, ADR-003 | Integration (Vitest + PG) | Wallet with `reserved_points > 0` across 1h threshold, then released | Skipped, alert via `recordAlert` once, reset on later tick after release | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S12 / AC-009, ADR-003 | Integration (Vitest + PG) | `settleDue()` then `resetDue()` | No wallet still holds `reserved_points` after settlement + reset | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S12 / ADR-002 | Integration (Vitest + PG) | Reset ledger rows | `MONTHLY_RESET` `points_delta = -old_points`; reconciliation holds | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S12 / ADR-003 | Integration (Vitest + PG) | Wallet created last day and first day of current month | Not reset in current month | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S12 / BR-007, ADR-003 | Integration (Vitest + PG) | `23:59:59 UTC` vs `00:00:00 UTC` | No reset at `23:59:59`, reset at `00:00:00` | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S12 / ADR-003 | Integration (Vitest + PG) | Startup catch-up with `ECONOMY_RESET_BATCH_SIZE + 1` wallets | All wallets reset across batches, none twice | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S12 / ADR-003 | Unit/Integration (Vitest) | Failing step; overlapping interval tick | Failing step does not stop next step; ticks never overlap | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S12 / ADR-001, ADR-004 | Integration (Vitest + PG) | Batch reset with `PointsChanged` + `LeaderboardBroadcaster` | Published only after commit and coalesced to 1 query | Skipped (`beforeAll` failed: `password authentication failed for user "postgres"`) | **FAIL (Blocked by DB auth)** |
| S5 / NFR-003 | Out of scope | Timed-out study session stopped and paid within a tick | Belongs to S5 | Not run | **NOT TESTED** |
| Architecture / AGENTS.md §3, §4 | Static analysis (Vitest) | All `src/**/*.ts` files | No layer/ownership/dependency violations | Passed | **PASS** |
