# ADR-001: Architectural Style and Service Ownership Boundaries

## Status

Accepted (revision 5). Depends on PRD Revision 5 (CON-002, FR-006, FR-009, FR-015). Technology choices are recorded in ADR-006.

## Date

Revised 2026-11-23; accepted 2026-11-24; revision 5 on 2026-11-29 (personal wall notes).

## Revision note

ADR-001 had not been revised since its first version, while ADR-002 to ADR-005, `architecture.md` and `AGENTS.md` relied on decisions that were not recorded here: the seven services, table ownership, the transaction rule and the allowed service-to-service calls. Revision 3 records them, taking the content from `architecture.md` (§4, §5.2, §8, §9, §13) and `AGENTS.md` (§3, §4). It also resolves the three "MISSING" items of the earlier version.

Changes in this revision:
- Seven services and the table each one owns (the earlier version listed five).
- The transaction rule and the allowed service-to-service calls are recorded here.
- **New permitted call:** `UserService` → `EconomyService` (wallet creation at provisioning). ADR-005 already requires the profile and wallet to be created in one transaction, but the dependency table in `AGENTS.md` did not allow the call.
- **Removed call:** `ReminderService` → `TaskService`. Reminders are no longer tied to Tasks (PRD BR-020), so reading Tasks for reminders is not needed.
- The three open "MISSING" items are answered.
- The timezone question left open in the earlier draft is resolved (Option A, see "Request context" below). With no open questions left, the status is **Accepted** (2026-11-24).

Revision 4 changes (Stage 2 review, 2026-11-24):
- **`system_alerts` has one owner and a public method.** `ReminderService` owns the table and exposes `recordAlert(kind, detail)`. Other services and the scheduler call it instead of writing the table. `EconomyService` stays a leaf: it returns what was skipped and the caller records the alert.
- **`UserService` → `ReminderService`** is now allowed for account deletion, timezone changes and `recordAlert`. No new edge is added.
- **`tx.afterCommit(callback)`** is part of the transaction rule, so a callee can ask for something to happen only if the orchestrator commits.
- **Documented read-only exceptions** are recorded here (the leaderboard query). They were previously only in `AGENTS.md`.
- **Lookup by display name** is resolved without a `ChallengeService` → `UserService` call, which would be circular.
- **Incomplete profiles:** a profile exists after the first sign-in but has no display name until the Student completes setup. The middleware restricts what an incomplete profile can do.
- `RewardService` may ask `EconomyService` whether a purchase key was already processed.

Revision 5 changes (personal wall notes, 2026-11-29; see ADR-007):
- Add `WallNoteService` as the exclusive owner of `wall_notes`.
- Allow `UserService` → `WallNoteService.deleteAllForUser` during account deletion.
- Permit the wall-note repository to lock and check the active `user_profiles` row before note mutations, preventing writes for anonymized accounts and serializing mutations with account deletion.

## Context

The architectural decision is driven by the following requirements and project considerations:

- **Driver 1 – Finding 7, CON-002:** The system is web-based and does not work offline. This rules out an offline-first design and justifies email as the only reminder channel. It also raises the concern of a browser client with server-side logic.
- **Driver 3 – Project Context:** The project favors the simplest structure that satisfies the ASRs. Distributed or multi-service designs should be avoided without a clear driver.
- **Driver 4 – FR-006, FR-009:** Coins have no cap and survive the reset, while Points reset. Therefore, the two balances must be stored and managed separately.
- **Driver 5 – ADR-002 to ADR-005:** Awards, purchases, escrow and settlement must be atomic. The services therefore share one database and one transaction scope.

## Alternatives Considered

### A. Modular Monolith

**Advantages:**
- Clean module boundaries.

**Disadvantages:**
- Requires disciplined module separation.
- Independent modules would make transactions that span several modules heavy.

### B. Microservices

**Disadvantages:**
- High operational complexity.
- Distributed transactions.
- RPC overhead.
- Unviable for a small team and short timeline.

### C. Traditional Layered Monolith

**Advantages:**
- Simple, standard 3-tier structure (Presentation → Service → Data Access).
- AI generators write this structure cleanly with near-zero error.

## Decision

**Option C: Traditional Layered Monolith.**

Physically deployed as one server application with a 3-tier structure:

**Presentation → Business Logic Service Layer → Data Access Layer against PostgreSQL.**

The browser client is a separate client of the Presentation Layer, not a tier. The Presentation Layer is server-side: controllers, JWT middleware, the SSE endpoint and the entry points of background workers. One application instance is used at first.

### Service ownership

Domain boundaries are logically enforced inside the Service Layer via explicit ownership contracts. Only the owner writes its tables.

| Service | Owns |
|---|---|
| `UserService` | `user_profiles` (including `user_timezone`; `display_name` is unset until profile setup); provisioning; profile setup; timezone changes; account deletion |
| `EconomyService` | `wallets`, `economy_transactions`; awards, spending, escrow, settlement, monthly reset |
| `TaskService` | `tasks` |
| `StudyService` | `study_sessions`, streak settings |
| `RewardService` | `rewards` (each Student's Reward Store), `long_term_goals` |
| `ChallengeService` | `challenges` |
| `ReminderService` | `reminder_schedules`, `scheduled_reminders`, `system_alerts` (written through its public `recordAlert`, which any caller may use) |
| `WallNoteService` | `wall_notes` |

`EmailService` is an interface in the Service Layer with a provider adapter. Only `ReminderService` uses it.

### Allowed service-to-service calls

Caller → callee. Anything not listed is forbidden.

| Caller | May call |
|---|---|
| `TaskService` | `EconomyService` (award) |
| `StudyService` | `EconomyService` (award) |
| `RewardService` | `EconomyService` (spend Coins; check whether a purchase key was already processed) |
| `ChallengeService` | `EconomyService` (escrow, settle, earned-points query) |
| `UserService` | `EconomyService` (create wallet at provisioning); `ChallengeService`, `TaskService`, `StudyService`, `RewardService`, `ReminderService` (account deletion, timezone change, `recordAlert`); `WallNoteService` (account deletion only) |
| `WallNoteService` | nothing |
| `ReminderService` | `EmailService` |
| `EconomyService` | nothing (it is a leaf) |

Workers in the Presentation Layer (for example the scheduler) call service methods, including `ReminderService.recordAlert`. Every service may call `ReminderService.recordAlert` to report an operator alert, except `EconomyService`, which returns the information to its caller instead.

### Transaction rule

- The orchestrating service opens the transaction and passes the `tx` handle into the callee. The callee writes only its own tables.
- Controllers and workers never open transactions.
- No external HTTP call (email provider, authentication provider) runs inside a transaction.
- Domain events are published only after commit. The transaction helper offers `tx.afterCommit(callback)`: callbacks run after `COMMIT` and are discarded on rollback. A callee such as `EconomyService` uses it to publish `PointsChanged`, because only the orchestrator knows when the transaction commits.

### Request context

The authentication middleware (Presentation Layer) loads the Student's `user_id` and `user_timezone` from `UserService` once per request and places them in the request context. Controllers pass them into service methods as parameters. `TaskService`, `StudyService` and `ReminderService` therefore never call `UserService` to look up the timezone, and the allowed-calls table above does not change.

Authentication middleware and incomplete profiles: if the Student's profile has no display name yet, only `/me` and `/profile/setup` are allowed; every other route returns 409 `PROFILE_INCOMPLETE` (ADR-005).

Lookup by display name (FR-010): `UserService` exposes a lookup that returns the Student's id for an active display name. The browser looks up the name, then sends the challenge request with the id. `ChallengeService` never calls `UserService`, because `UserService` already calls `ChallengeService` (account deletion) and a circular dependency is forbidden. A foreign key on the recipient id checks that the Student exists. A deleted Student's display name is cleared, so the lookup cannot find them.

### Documented read-only exceptions

No others are allowed.

1. The leaderboard query joins `wallets` with `user_profiles` for `display_name` (ADR-004). It lives in `EconomyService`'s repository and returns only `rank`, `display_name` and `total_points`.
2. The wall-note repository locks the matching active `user_profiles` row before note mutations, returning only whether the profile is active. This prevents a concurrent mutation from adding or changing notes after account deletion and is specified by ADR-007.

### Enforcement

Boundaries are enforced by table ownership, the transaction rule and an architecture test that fails on a controller importing a repository, a service writing a table it does not own, or a service-to-service call not in the table above.

## Rationale

- The Traditional Layered Monolith provides a simple, standard 3-tier structure.
- AI generators write this structure cleanly with near-zero error.
- The project favors the simplest structure that satisfies the ASRs.
- Distributed or multi-service designs are avoided without a clear driver.
- One database and one transaction scope keep awards, purchases, escrow and settlement atomic.

## Trade-offs / Consequences

- The selected structure requires the Presentation, Business Logic Service Layer, and Data Access Layer.
- Domain boundaries are logically enforced inside the Service Layer through explicit ownership contracts. Because the boundaries are logical and not physical, they depend on the architecture test and on discipline in following the table ownership and the allowed-calls table.
- Orchestrating services own transactions, so `ChallengeService`, `RewardService`, `TaskService`, `StudyService` and `UserService` depend on methods of other services that accept a `tx`.
- There is one deployable and one instance at first. Running more than one instance needs the multi-instance measures in ADR-003, ADR-004 and ADR-005.
- `tx.afterCommit` must be built in the transaction helper (S0) and tested: a rollback publishes nothing.
- The display-name lookup adds one browser round trip before a challenge is sent.

## Assumptions

- The system is web-based and does not work offline.
- The project favors the simplest structure that satisfies the ASRs.
- Coins have no cap and survive the reset, while Points reset.
- The two balances must be stored and managed separately.

## Open Questions

None.

Resolved:
- How `TaskService`, `StudyService` and `ReminderService` obtain the Student's timezone: it is loaded once per request and passed in as a parameter (Option A, see "Request context"). Decided by the team on 2026-11-24.
- Whether the Traditional Layered Monolith requires disciplined module separation: yes, through table ownership, the transaction rule and the architecture test (see Decision).
- Consequences of the choice beyond structure: recorded in Trade-offs / Consequences.
- When to revisit: see below.
- Where `system_alerts` is written from: only through `ReminderService.recordAlert` (revision 4).
- How a callee publishes after the orchestrator commits: `tx.afterCommit` (revision 4).
- Where the leaderboard's read of `user_profiles` is permitted: the exception above (revision 4).

## Revisit If

- The project context changes such that the simplest structure satisfying the ASRs is no longer the appropriate architectural direction.
- A clear driver emerges for a distributed or multi-service design.
- The workload exceeds the assumptions in ADR-004.
- More than one application instance is needed.
