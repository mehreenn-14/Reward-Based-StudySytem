# ADR-002: Balance Integrity, Reward Purchase and Challenge Escrow

## Status

Accepted (revision 4). Depends on PRD Revision 4 (FR-006, FR-008, FR-010, FR-013, BR-007 to BR-020).

## Date and deciders

2026-11-07 (draft); revised 2026-11-08; revised 2026-11-23; accepted 2026-11-24; revision 4 on 2026-11-24 (Stage 2 review). Deciders: all three group members.

## Revision note

Revision 2 fixes (carried forward):
- Redemption read the cost and the prerequisite **inside** the transaction.
- Resolution math releases both wagers so Points are conserved.
- Challenge rules come from the PRD.
- Balances live in `wallets`, not the shared `users` table.
- The ledger records **every** balance change.
- `award_key` is defined per event type.

Revision 3 changes:
- **Reward purchase replaces redemption** (PRD FR-008, BR-012, BR-016). Rewards belong to the Student's own Reward Store and have no Task, so the Task check is removed. A Reward can be bought more than once. The cost is read from the Student's own Reward row inside the transaction. A purchase submitted more than once as the same request charges only once (AC-008).
- **Task awards are fixed** (BR-014): 5 Points and Coins by priority (High 30, Medium 20, Low 10).
- **Study awards are paid at every pause or stop** (BR-015), not at Day close. The `award_key` for study changes accordingly.
- **Challenge restrictions** (BR-018) are added, and there is no maximum wager (BR-008).
- Open questions on the maximum wager, study thresholds and the overdue award key are closed.
- No open questions remain, so the status is **Accepted** (2026-11-24).

Revision 4 changes (Stage 2 review, 2026-11-24):
- **Study `award_key` includes the local Day** so a session split at midnight can pay two Days in one stop. `StudyService` records what it paid in its own `study_payments` table (ADR-003).
- The unused **streak bonus key is removed**: the PRD gives streaks no award (BR-021).
- **`EconomyService` interface** is written down (award, spend, `isProcessed`, escrow, settle, reset), with a duplicate returning `applied: false` and no error.
- **A repeated purchase** is detected before the Reward is read, so a repeat after the Reward was deleted returns the same success.
- **Challenge rules are enforced in SQL:** a self-challenge check, a unique index for one open challenge per pair, a deadline window, and a deadline and recipient check at acceptance.
- **Reset guard inside awards:** a wallet whose month is stale is reset first, so Points earned just after the boundary are not wiped.
- The rule that **study paid after a challenge deadline does not count** is recorded as a consequence.

## Context

Three ASRs about how Points and Coins are stored and changed:

- **ASR 2 – FR-006, BR-013, BR-014, BR-015:** Award Points and Coins for completed Tasks and for study, at most once per event.
- **ASR 3 – FR-008, BR-012, BR-016:** Buy a Reward from the Student's own Reward Store with Coins, only if the Student has enough Coins. The cost comes from the stored Reward, never from the client, and a repeated request charges only once.
- **ASR 4 – FR-010, BR-008 to BR-011, BR-018:** Challenges with wagers, escrow, a winner, cancel and expiry rules.
- **Driver 4:** Coins have no cap and survive the reset; Points reset (ADR-003).

Persistence and structure: ADR-001.

## Alternatives considered

### ASR 2

- **A. Stored balances plus a ledger row for every change, one transaction.** Fast reads, full trail, unique `award_key` blocks duplicates. Cost: two things to keep consistent.
- **B. Append-only ledger with derived balances.** Maximum traceability; slower reads, harder aggregation.

### ASR 3

- **A. Check, then deduct separately.** Race conditions.
- **B. Optimistic concurrency with retry.** Retry code overhead.
- **C. One transaction with a conditional update, with the cost read from the database.** Simplest safe option.

### ASR 4

- **A. Escrow at acceptance.** Guarantees the Points exist at settlement.
- **B. No escrow.** Challenges can become un-settleable.
- **C. Escrow at send.** Locks Points before the opponent agrees.

## Decision

### ASR 2: Option A, owned by `EconomyService`

Tables: `wallets` (`points_balance`, `reserved_points`, `coins_balance`, `last_reset_month`, all with `CHECK (>= 0)`) and `economy_transactions`.

`economy_transactions` columns: `id`, `user_id`, `kind`, `points_delta`, `reserved_delta`, `coins_delta`, `award_key` (nullable), `ref_type`, `ref_id`, `created_at`.

`kind` ∈ `AWARD`, `REDEEM`, `ESCROW_HOLD`, `ESCROW_PAYOUT`, `ESCROW_REFUND`, `MONTHLY_RESET`. (`REDEEM` is the ledger kind for a Reward purchase; the name is kept so that existing references do not change.)

An award, in one transaction:

```sql
INSERT INTO economy_transactions (..., kind, points_delta, coins_delta, award_key)
VALUES (..., 'AWARD', :p, :c, :award_key)
ON CONFLICT (award_key) DO NOTHING
RETURNING id;
-- only if a row was returned:
UPDATE wallets
SET points_balance = points_balance + :p,
    coins_balance  = coins_balance  + :c
WHERE user_id = :user_id;
```

A duplicate returns no row, so balances do not change.

**Award amounts** come from named configuration constants, never from the client:
- Task completion (BR-014): 5 Points and Coins by priority (High 30, Medium 20, Low 10), using the priority at the moment of completion.
- Study (BR-015): see below.

**`award_key`** has a unique index on `economy_transactions(award_key)` (non-null values) and is built as a deterministic string or UUIDv5 over:

| Event | Key |
|---|---|
| Task completion | `task:{user_id}:{task_id}`. A Task completes once, so this is stable, and an Overdue Task completed later uses the same key. |
| Study payment | `study:{user_id}:{session_id}:{event_no}:{local_date}`. One key per pause or stop event of a session and per local Day it pays, and one for the finalisation of an interrupted or timed-out session (see below). A stop that spans local midnight makes two awards with two different keys. |
| Reward purchase | `purchase:{user_id}:{request_id}`. See ASR 3. |

Task completion is irreversible (PRD Glossary 3), so there is no revoke path.

**Study payment (BR-015).** At each pause or stop, `StudyService` works out, for each local Day the session touched (using the `user_timezone` passed in with the request, ADR-001), the Coins (Day's total study minutes ÷ 3, rounded down) and Points (Day's total study minutes ÷ 6, rounded down). It subtracts what its own `study_payments` records show as already paid for that Day, and calls `EconomyService.award(tx, key, points, coins)` once per Day with the difference. Local Days are stored on the session's segments when the minutes are recorded (ADR-003), so a later timezone change never moves minutes between Days. A session that crosses local midnight is split at midnight, so each part counts toward its own Day. A session that is interrupted (closed tab or power loss) is counted up to the last heartbeat and paid the next time the Student opens the product (BR-019). A session that times out at 180 minutes without confirmation is a stop (NFR-003) and is paid by the scheduler's finalisation step (ADR-003). Each of these payments has its own `event_no`. A repeated request with the same key pays nothing more.

**Reconciliation invariant** (run nightly and in tests): for every user, `points_balance = SUM(points_delta)`, `reserved_points = SUM(reserved_delta)` and `coins_balance = SUM(coins_delta)` over their ledger rows. The monthly reset is recorded as a negative `points_delta`. A purchase is recorded as a negative `coins_delta`.

**`EconomyService` interface (agreed in S0).** Every method that changes a balance takes the orchestrator's `tx`.

```ts
award(tx, { userId, key, points, coins, refType?, refId? }): Promise<{ applied: boolean }>
// a duplicate key returns applied:false and changes nothing; it is not an error
spendCoins(tx, { userId, key, coins, refType, refId }): Promise<{ applied: boolean }>
// throws InsufficientCoins when coins_balance < coins
isProcessed(tx, key): Promise<boolean>
escrow(tx, challenge) / settleEscrow(tx, challenge, outcome) / earnedPoints(tx, userId, from, to)
resetDue(): Promise<{ skippedUserIds: string[] }>   // batches, idempotent (ADR-003)
createWallet(tx, userId)                            // idempotent on user
```

**Reset guard inside awards.** `award` and `escrow` first run the same guarded reset statement for that one wallet (ADR-003) when `last_reset_month` is older than the current UTC month and `reserved_points = 0`. Points earned in the first seconds of a new month are therefore never wiped by the batch reset that follows.

### ASR 3: Option C

`RewardService.buy` (orchestrating) opens a transaction. The browser asks the Student to confirm the title and cost before the request is sent (FR-008), and sends a unique `request_id` generated for each confirmation.

Before step 1, `RewardService.buy` calls `EconomyService.isProcessed(tx, purchase_key)`. If it returns true, the request was already handled, so the service returns the same success response as the first time and changes nothing (this also covers a repeat after the Reward was deleted).

```sql
-- 1. read the cost from the Student's own Reward (never from the client)
SELECT cost FROM rewards WHERE id = :reward_id AND user_id = :user_id;
-- zero rows: domain error, reward not found
```

Then it calls `EconomyService.spendCoins(tx, ...)` with `purchase_key = purchase:{user_id}:{request_id}`:

```sql
-- 2. record the purchase once per request
INSERT INTO economy_transactions (user_id, kind, coins_delta, award_key, ref_type, ref_id)
VALUES (:user_id, 'REDEEM', -:cost, :purchase_key, 'REWARD', :reward_id)
ON CONFLICT (award_key) DO NOTHING
RETURNING id;
-- no row returned: this request was already processed; change nothing

-- 3. deduct (cost taken from step 1, never from the client)
UPDATE wallets
SET coins_balance = coins_balance - :cost
WHERE user_id = :user_id AND coins_balance >= :cost;
```

If step 1 or step 3 updates zero rows the transaction rolls back and returns a domain error (reward not found, or insufficient Coins). The Reward stays in the store and can be bought again (BR-016). The client never supplies the cost.

- **Repeated request:** the same `request_id` produces the same `purchase_key`, so a repeat inserts no ledger row and deducts nothing. A deliberate second purchase uses a new `request_id`.
- **Concurrent purchases:** two simultaneous purchases update the same wallet row, so they run one after the other. If the Student has Coins for only one, the second finds `coins_balance < cost` and rolls back.
- **Ledger and deleted Rewards:** Rewards can be deleted at any time (BR-016), so `ref_id` on the ledger row is a plain value with no foreign key to `rewards`.
- No purchase history is shown to the Student (BR-016); the ledger rows exist for integrity, not as a feature.

### ASR 4: Option A, orchestrated by `ChallengeService`

**States:** `PENDING`, `ACCEPTED`, `REJECTED`, `EXPIRED` (pending and unaccepted at deadline), `CANCELLED`, `RESOLVED` (winner set, or null for a tie).

**Rules (from PRD BR-008 to BR-011 and BR-018):**

- `deadline` must satisfy `now() < deadline < start of next UTC month` when the challenge is sent (BR-010). The service rejects anything else.
- The wager is a whole number of at least 1. There is no maximum other than the available-Points rule at acceptance (BR-008).
- A Student cannot challenge themselves (`CHECK (sender_id <> recipient_id)`). Only one open challenge (`PENDING` or `ACCEPTED`) can exist between the same two Students at a time (BR-018). The table has generated columns `low_id = LEAST(sender_id, recipient_id)` and `high_id = GREATEST(...)` and this index, so the rule also holds when two requests arrive at the same moment (the second insert fails with a unique violation, mapped to a domain error):

```sql
CREATE UNIQUE INDEX one_open_per_pair ON challenges (low_id, high_id)
  WHERE state IN ('PENDING','ACCEPTED');
```
- The sender names the recipient by display name; the browser resolves it to an id through `UserService`, and the request carries the id (ADR-001).
- Sender may cancel while `PENDING`. Recipient may reject. A `PENDING` challenge past its deadline becomes `EXPIRED`. No escrow exists yet, so nothing changes in balances.
- No Student cancellation after `ACCEPTED`. Only the system cancels, if a participant's account is deleted (BR-010).
- Winner: the Student with the larger SUM of `points_delta` over `AWARD` ledger rows with `created_at` in [`accepted_at`, `deadline`). Escrow and payout rows do not count. Study payments are `AWARD` rows, so they count when they are created inside that window.

**Acceptance** (`ChallengeService.accept` opens the transaction, calls `EconomyService.escrow(tx, ...)`):

```sql
SELECT user_id, points_balance FROM wallets
WHERE user_id IN (:a, :b) ORDER BY user_id FOR UPDATE;   -- fixed lock order prevents deadlocks
-- verify points_balance >= :wager for both
UPDATE wallets
SET points_balance = points_balance - :wager,
    reserved_points = reserved_points + :wager
WHERE user_id IN (:a, :b);
UPDATE challenges SET state = 'ACCEPTED', accepted_at = now()
WHERE id = :challenge_id AND state = 'PENDING'
  AND deadline > now() AND recipient_id = :user_id;          -- zero rows = abort (expired, wrong state or not the recipient)
```

Two `ESCROW_HOLD` ledger rows are written. The transaction runs at READ COMMITTED; the explicit row locks provide the isolation needed.

**Settlement** (worker calls `ChallengeService.settleDue()` which, per challenge, opens a transaction and calls `EconomyService.settleEscrow(tx, ...)`):

| Outcome | Winner / each | Loser |
|---|---|---|
| Winner | `reserved_points -= wager`, `points_balance += 2 × wager` | `reserved_points -= wager` |
| Tie | each: `reserved_points -= wager`, `points_balance += wager` | |
| Cancelled after accept (account deletion) | each: `reserved_points -= wager`, `points_balance += wager` | |

Total of `points_balance + reserved_points` across the two Students is unchanged by settlement. Ledger rows: `ESCROW_PAYOUT` or `ESCROW_REFUND`.

**Interaction with the reset:** because deadlines are inside the League Month and settlement runs before the reset (ADR-003), `reserved_points` is always zero when the reset runs. If it is not, that wallet is skipped and returned in `skippedUserIds`; the scheduler records an alert through `ReminderService.recordAlert` if it is still staked an hour into the new month, and the wallet is retried on every tick (ADR-003).

**Leaderboard:** rank uses `total_points = points_balance + reserved_points` (generated column), so staking does not move a Student on the board.

## Rationale

- Awards and purchases are money-like operations; a ledger row per change plus unique keys makes duplicates impossible and every balance explainable.
- A purchase reads its cost from the Student's own Reward row inside the transaction, so no client-controlled cost exists, and the conditional Coin deduction leaves no check-then-act gap.
- The purchase key makes a repeated submission safe without stopping deliberate repeat purchases.
- Escrow at acceptance guarantees funds exist at settlement and avoids locking Points for requests that may be rejected.
- Settling before the reset removes the cross-month escrow problem entirely.

## Trade-offs / Consequences

- Wallet and ledger must stay consistent; the reconciliation check covers this.
- Orchestrating services own transactions, so `ChallengeService`, `RewardService` and `TaskService` depend on `EconomyService` methods that accept a `tx`.
- A challenge cannot be abandoned after acceptance; this is a PRD rule (BR-010).
- Protection against a repeated purchase request depends on the browser sending a unique `request_id` for each confirmation.
- Study payments are made at every pause or stop, so the number of `AWARD` ledger rows grows with the number of pauses.
- Rounding down to whole numbers means a small remainder of study minutes may be unpaid until more minutes accumulate in the same Day.
- A Student can only accept a challenge before its deadline, but a `PENDING` challenge past its deadline is only marked `EXPIRED` by the next scheduler tick, so acceptance checks the deadline itself.
- Study that is paid after a challenge's deadline (for example an interrupted session finalised the next day) does not count toward that challenge, because the winner is decided by the `created_at` of the `AWARD` rows (BR-011). This is accepted for simplicity and is tested.

## Assumptions

- PRD Revision 4 (BR-007 to BR-022).
- Layered monolith over PostgreSQL (ADR-001).

## Open Questions

None.

Resolved in revision 3:
- Maximum wager: none, other than the available-Points rule (PRD BR-008).
- Study award thresholds and the study-to-Points mapping: BR-015 (20 Coins and 10 Points per hour, paid per pause or stop).
- Whether an Overdue task completion uses the same `award_key`: yes, same Task, same key.

## Revisit If

- Points stop resetting monthly, or Coins gain a cap.
- Challenges are allowed to cross a League Month boundary.
- The ledger becomes too large for the single database (archive older rows).
