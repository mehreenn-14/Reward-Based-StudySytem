# ADR-004: Leaderboard Computation and Real-Time Delivery

## Status

Accepted (revision 4). Depends on PRD Revision 4 (FR-007, NFR-004, AC-007, Total Points, BR-007).

## Date and deciders

2026-11-07 (draft); revised 2026-11-08; revised 2026-11-23; accepted 2026-11-24; revision 4 on 2026-11-24 (Stage 2 review). Deciders: all three group members.

## Revision note

Revision 2 fixes (carried forward):
- Rank is on `total_points` (available + staked), as the PRD defines Total Points.
- Ties share a rank (`RANK()`).
- The SSE push is **coalesced** and broadcast once per tick.
- Authentication for SSE is specified.
- Index, visible fields, measurement point and rejection of stored ranking are stated.

Revision 3 changes:
- **The leaderboard shows the top 10** Students plus the viewing Student's own row (PRD FR-007, AC-007). The earlier default was the top 100, and the value of `n` is no longer an open question.
- The team confirmed on 2026-11-24 that all 500 concurrent users hold a live leaderboard connection. With no open questions left, the status is **Accepted**.

Revision 4 changes (Stage 2 review, 2026-11-24):
- **The ranking and own-rank queries are one statement.** The earlier "window function filtered to connected ids" would have ranked only among connected Students. Rank is now computed over all Students first and filtered afterwards.
- **Ties:** the order within a tie is fixed by display name, a tie group that crosses row 10 is cut there, and after a monthly reset every Student is tied at rank 1. The claim that the query is a "bounded top-n read" is removed.
- **Where the query lives:** in `EconomyService`'s repository and DTO, as the read-only exception recorded in ADR-001 (not "the Service Layer" in general).
- **`PointsChanged`** is published through `tx.afterCommit` (ADR-001).
- **Students without a display name** (profile setup not finished) are not on the leaderboard.
- The SSE reconnect uses the server's `/api/auth/refresh` route (ADR-005).

## Context

- **NFR-004:** update the leaderboard automatically within 5 seconds of a change (measured server-side from commit to the SSE write; PRD clarification).
- **FR-007:** rank Students by Total Points, showing the top 10 plus the viewer's own row, with only rank, display name and Total Points.
- The monthly reset is global (ADR-003), so everyone is always in the same League Month.
- Wallet changes happen only through `EconomyService` (ADR-002).

## Alternatives considered

### Ranking computation

- **A. Extend the update window.** Violates NFR-004.
- **B1. Compute dynamically from `wallets`.** Simple, accurate, no cache drift; cost grows with users and traffic.
- **B2. Stored ranking table updated on every change.** Fast reads; rank drift and write-synchronisation complexity.

### Delivery

| Option | Verdict |
|---|---|
| A. Refresh on user action | Fails NFR-004. |
| B. Client polling | Repeated requests, each running a ranking query; freshness bounded by interval. |
| C. Server-Sent Events | One-way push over HTTP; automatic reconnect. **Chosen.** |
| D. WebSocket | Two-way capability not needed. |

### Isolation

READ COMMITTED (default) vs REPEATABLE READ/SERIALIZABLE. The ranking is a single statement, so it is internally consistent at READ COMMITTED; stricter levels add retries for no gain.

## Decision

### Computation: B1

- `wallets.total_points` is a generated stored column: `points_balance + reserved_points`.
- Index: `CREATE INDEX wallets_rank_idx ON wallets (total_points DESC, user_id);`
- **One statement per tick** (READ COMMITTED) returns the top 10 and the own row of every connected Student. Rank is computed over all Students first, so a connected Student's own rank is the true rank:

```sql
WITH ranked AS (
  SELECT w.user_id, p.display_name, w.total_points,
         RANK() OVER (ORDER BY w.total_points DESC) AS rank
  FROM wallets w JOIN user_profiles p ON p.id = w.user_id
  WHERE p.deleted_at IS NULL AND p.display_name IS NOT NULL)
SELECT user_id, rank, display_name, total_points
FROM ranked
WHERE user_id = ANY(:connected_ids)
   OR user_id IN (SELECT user_id FROM ranked
                  ORDER BY rank, lower(display_name), user_id
                  LIMIT 10);
```

- The top 10 are the first ten rows by rank, then display name (case-insensitive), then `user_id`.
- Tied Students share a rank (PRD FR-007). If a tie group crosses row 10, the group is cut at ten rows in that order. After a monthly reset every Student has 0 points and rank 1, so the top 10 is a stable arbitrary ten; the UI may show "everyone is tied".
- The query lives in `EconomyService`'s repository and is the read-only exception recorded in ADR-001. It returns only `rank`, `display_name`, `total_points` to the Service Layer's DTO. **Visible fields:** never email, timezone or Coin balances. The DTO enforces this, not the controller.
- The top 10 are shown plus the viewing Student's own row (if the viewer is already in the top 10 the row is not repeated).
- At the stated workload (10,000 Students) ranking all wallets once per second is a small sort; the index supports it.

### Delivery: SSE with coalescing

1. When a transaction changes `total_points`, `EconomyService` registers `tx.afterCommit(() => publish PointsChanged)` (ADR-001). The event is published only if the orchestrator commits, never before and never on rollback.
2. A `LeaderboardBroadcaster` marks the board dirty. At most once per second (tick) when dirty, it runs the single ranking statement **once**, then writes the result to all connected streams.
3. Payload: the top 10 rows plus each viewer's own row (full snapshot, not a delta; it is small and makes reconnects trivial).
4. The monthly reset (many wallets at once) produces a single coalesced push.
5. Maximum load: 1 ranking query/second regardless of mutation rate, and at most 500 writes per tick. Design target: committed to written ≤ 2 s; hard requirement 5 s.

### Authentication of the stream

The session JWT is stored in an HttpOnly, Secure, SameSite cookie, which `EventSource` sends automatically on same-origin requests. The SSE endpoint verifies the JWT on connect, and the server closes the stream when the token expires; the client calls the server's `/api/auth/refresh` route (ADR-005) and reconnects. Cross-origin deployment would need a fetch-based SSE client instead.

### Multi-instance note

With one instance (ADR-001) the in-process event is enough. With more instances, use PostgreSQL `LISTEN/NOTIFY` to wake each instance's broadcaster; no broker is introduced.

## Rationale

- B1 with coalescing keeps one source of truth (no rank drift) while bounding query load independently of mutation rate.
- B2 was rejected because rank drift and write synchronisation are risks that B1 avoids, and the coalesced B1 meets NFR-004 with room to spare at the stated workload.
- SSE fits one-way data and works over plain HTTP.
- READ COMMITTED is sufficient because correctness of balances is protected by ADR-002.

## Trade-offs / Consequences

- Up to 1 second of added delay (the tick), within the 5-second limit.
- Each viewer holds a long-lived connection (up to 500 assumed); the server needs a connection limit and heartbeat comments to keep proxies from closing idle streams.
- The ranking statement ranks every Student once per second. That is cheap at 10,000 Students, and revisiting it is part of "Revisit If" below.
- A tie group that crosses row 10 is cut, and everyone is tied at rank 1 after a reset.
- A Student outside the top 10 sees only their own rank and Total Points, not the Students around them.

## Assumptions

Target peak workload: 10,000 Students; 500 concurrent users; 50 point mutations/sec. All 500 concurrent users hold a live SSE connection (confirmed by the team, 2026-11-24).

## Open Questions

None.

Resolved:
- How a connected Student's own rank is computed correctly: one statement, rank before filter (revision 4).
- Whether all 500 concurrent users hold SSE connections: yes (team, 2026-11-24).
- Value of `n` (rows shown): 10, plus the viewer's own row (PRD FR-007).

## Revisit If

- More than 10,000 Students, 500 concurrent users or 50 mutations/sec.
- More than one application instance (switch on `LISTEN/NOTIFY`).
- Measured server-side latency exceeds 2 seconds regularly.
