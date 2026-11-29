# ADR-007: Personal Wall Notes

## Status

Accepted (2026-11-29). Depends on PRD Revision 5 and ADR-001.

## Context

The Student dashboard needs a private notes wall, separate from Long-Term Goals. Notes are personal reminders, are not shared with other Students, and do not affect Tasks, Points, Coins, or Rewards. The approved experience places the wall to the left of the dashboard content on desktop and stacks it with the dashboard on narrow screens.

Persisted notes introduce a new owned data set, account-deletion cleanup, a per-Student limit that must remain correct under concurrent requests, and a dependency from account deletion to the notes owner.

## Decision

Add a `WallNoteService` module in `src/wall-note/`. It exclusively owns `wall_notes` and exposes operations to list, create, edit, delete, and delete all notes for account deletion. The Express controller is `src/presentation/controllers/wall-note.controller.ts`; the client panel is `client/src/WallNotesPanel.tsx`.

Notes are available only to their owner and only on the home dashboard. Each Student may have at most 10 active notes. Note text is trimmed and must contain 1–500 characters. The service returns notes newest first. Notes have no title, completion state, or currency value.

`UserService` calls `WallNoteService.deleteAllForUser(tx, userId)` in the account-deletion transaction. The note service writes only `wall_notes`; the UserService remains responsible for anonymizing `user_profiles`.

### Concurrency and account lifecycle

Before creating, editing, or deleting a note, the wall-note repository locks the Student's active `user_profiles` row with `FOR SHARE`. This is a limited read-only exception to verify the account is active and to serialize note mutations with account deletion. The row is locked before any wall-note advisory lock.

Creation also takes a transaction-scoped, per-user advisory lock before counting notes and inserting. This serializes concurrent creates so the 10-note limit cannot be exceeded. Account deletion already locks the profile row and calls `deleteAllForUser` in that transaction; it must not reacquire the profile lock.

### User experience

The wall is a dashboard-only panel. It is a distinct feature from Long-Term Goals, supports create/edit/delete, and shows the current note count against the limit. The layout preserves the existing dashboard cards and bottom navigation; on narrow screens the wall stacks above the dashboard content.

### Configuration and validation

`DOMAIN_CONFIG` defines the 10-note maximum and the 1–500 character bounds. The service trims and validates text; the database also enforces the non-empty trimmed text and upper bound.

## Consequences

- One new service and one owned table are added; no existing service gains ownership of notes.
- Account deletion gains one allowed `UserService` → `WallNoteService` call.
- The wall-note repository gains a narrowly scoped active-profile read exception, and note mutations coordinate with account deletion through the profile row lock.
- No new framework, library, external service, or cross-service data access is introduced.
- Tests must cover ownership, text bounds, the concurrent 10-note cap, and account-deletion cleanup.

## Alternatives considered

1. Store notes in `long_term_goals`: rejected because the wall has different UI, limits, lifecycle, and semantics; it would expand `RewardService` ownership.
2. Store notes only in browser storage: rejected because the approved feature requires notes to persist across sessions and devices.
3. Add a new `WallNoteService` and owned table: accepted because it keeps the feature's data and rules within a dedicated boundary.
