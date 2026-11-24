# ADR-006: Technology Selection

## Status

Accepted (revision 2). Depends on ADR-001 (style and PostgreSQL), ADR-002 (balance SQL), ADR-004 (SSE) and ADR-005 (authentication and email).

## Date and deciders

2026-11-24; revision 2 on 2026-11-24 (Stage 2 review). Deciders: all three group members.

## Revision note

Revision 2 changes:
- **Migrations** are forward-only and **timestamp-prefixed** (`YYYYMMDDHHmm_name.sql`), not sequentially numbered, because three members add migrations in parallel and sequential numbers collide. S0 delivers a migration runner and a baseline migration with `user_profiles`, `wallets` and `economy_transactions`.
- **Two libraries are decided:** `@supabase/supabase-js` for the server's calls to Supabase Auth and `jose` for verifying JWTs against the published signing keys (ADR-005).
- The library for sending through Brevo and any formatting or linting tools remain undecided.

## Context

`AGENTS.md` §6 lists the programming language, web framework, ORM or query library, test framework and hosting as "not decided", and tells the agent not to choose them. Deliverable 4 requires them to be fixed before implementation.

Drivers:
- **Delivery time:** the final product is due on 27 November 2026.
- **Explainability:** every member can be questioned on the whole project, so the stack should be one all three can read and explain.
- **Correctness of money, time and concurrency (ADR-002, ADR-003):** the design depends on precise SQL such as `ON CONFLICT`, `FOR UPDATE` and conditional `UPDATE ... RETURNING`.
- **Local hosting and no cost:** the product is hosted locally and uses free plans only.

## Alternatives considered

### Language and server framework

| Option | Notes |
|---|---|
| **TypeScript on Node.js with Express** | One language for the browser and the server. Express makes the Server-Sent Events endpoint (ADR-004) straightforward. **Selected.** |
| Python with FastAPI | An equally valid option if the team knew it better. Not selected. |

### Frontend

| Option | Notes |
|---|---|
| **React with Vite, served by the same application** | Components fit the split into vertical slices. One deployable, as in ADR-001. **Selected.** |
| Plain HTML, CSS and JavaScript | Simpler tooling, but less structure for several members working in parallel. Not selected. |

### Database access

| Option | Notes |
|---|---|
| **The `pg` driver with SQL in the repositories and timestamp-prefixed, forward-only `.sql` migrations, no ORM** | The SQL in ADR-002 and ADR-003 is written out explicitly and an ORM would hide it. **Selected.** |
| An ORM | Less hand-written SQL, but it hides the locking and conditional-update behaviour the ADRs rely on. Not selected. |

### Tests

| Option | Notes |
|---|---|
| **Vitest, plus supertest for the API, run against a real test PostgreSQL** | The money and concurrency rules (duplicate award, concurrent purchase, concurrent challenge acceptance, reset exactly once, ledger reconciliation) need a real database to test. **Selected.** |

## Decision

| Concern | Decision |
|---|---|
| Language | TypeScript on Node.js |
| Server framework | Express (including the SSE endpoint) |
| Frontend | React with Vite, served by the same application |
| Database | PostgreSQL (ADR-001), as a local installation or Docker Compose; the README documents which |
| Database access | The `pg` driver; SQL only in the Data Access Layer; timestamp-prefixed forward-only `.sql` migrations (`YYYYMMDDHHmm_name.sql`) run by a small runner built in S0; no ORM |
| Tests | Vitest and supertest against a real test PostgreSQL |
| Authentication | Supabase Auth (ADR-005), through `@supabase/supabase-js` on the server |
| JWT verification | `jose`, verifying locally against Supabase's published signing keys (ADR-005) |
| Email | `EmailService` with a Brevo adapter and a console/log adapter (ADR-005) |
| Hosting | Local |

## Rationale

- One language across the browser and the server means every member can read all the code.
- Writing the SQL by hand keeps the ADR-002 and ADR-003 statements visible and testable.
- Testing against a real PostgreSQL is the only way to check row locks, unique keys and conditional updates.
- Local hosting with free plans keeps the project within the course constraints.

## Trade-offs / Consequences

- Writing SQL by hand takes more effort than using an ORM, and mistakes will not be caught by a type-checked query builder. The tests are the safeguard.
- React adds a build step.
- `AGENTS.md` §6 must be updated: the language, framework, query library, test framework and hosting move from "not decided" to "decided", and the authentication provider and email provider are named.
- Any further framework, library, database, cache, broker, external service or cloud product still needs human approval (`AGENTS.md` §8).
- This ADR does not choose the library used to send through Brevo, or any formatting or linting tools. If the agent needs one, it raises it through `AGENTS.md` §10.
- Migrations are ordered by file name, so members must not edit a migration that has been merged; a fix is a new migration.

## Assumptions

- The three members can work in TypeScript.
- Internet access is available, because Supabase Auth and Brevo are cloud services (CON-002).

## Open Questions

None.

## Revisit If

- A member cannot explain the stack well enough to defend it in the demonstration.
- Hosting moves away from local.
- The Supabase or Brevo free-plan limits stop the demonstration from working (ADR-005).
