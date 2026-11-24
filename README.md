# Study Platform

A web-based study platform for Students who struggle with time management and low motivation (client: Palwasha Atif). Students organise their studies in one system that connects work to rewards.

- **Tasks** with a target date and a priority, and a **study timer** with streaks.
- **Points** (reset every UTC month) drive a live **leaderboard** and can be staked in **challenges** against another Student.
- **Coins** (never reset, no cap) are earned by completing Tasks and studying, and are spent on **Rewards** from the Student's own Reward Store.
- **Email reminders** and **Long-Term Goals** support consistency.

The product is used through a web browser and needs an internet connection. There is no offline mode (CON-002).

> **Status of this file.** The documents and decisions below are final for Deliverable 4. Commands and environment variable names marked **[S0]** are fixed when the walking skeleton (slice S0) is built, and S0 must update this file with the real values. Do not trust a command marked **[S0]** until S0 is merged.

## Project documents

| File | What it is |
|---|---|
| [`validatedPRD.md`](validatedPRD.md) | Product requirements, Revision 4. The top authority for what the product does. |
| [`ADR-001`](ADR-001-Architectural-Style-and-Service-Ownership-Boundaries.md) to [`ADR-006`](ADR-006-technology-selection.md) | Architecture decisions (style and services, balances, time, leaderboard, external services, technology). |
| [`architecture.md`](architecture.md) | Derived overview of the architecture. If it disagrees with an ADR, the ADR wins. |
| [`AGENTS.md`](AGENTS.md) | Rules for AI coding agents working on this repository. |
| [`plan.md`](plan.md) | The current plan: slices, order, dependencies, acceptance criteria and status. |
| [`plan-v01.md`](plan-v01.md), [`plan-v02.md`](plan-v02.md) | Saved plan versions. Every plan change creates a new version. |

Precedence when documents disagree: PRD, then ADRs, then `architecture.md`, then `AGENTS.md` (see `AGENTS.md` §2).

## Technology

| Concern | Choice |
|---|---|
| Language | TypeScript on Node.js |
| Server | Express (including the Server-Sent Events endpoint) |
| Frontend | React with Vite, served by the same application |
| Database | PostgreSQL, accessed with the `pg` driver. SQL only, no ORM |
| Migrations | Forward-only `.sql` files named `YYYYMMDDHHmm_name.sql`, run by a small runner |
| Tests | Vitest and supertest, against a real test PostgreSQL |
| Authentication | Supabase Auth, called from the server with `@supabase/supabase-js`. JWTs are verified with `jose` |
| Email | `EmailService` with a Brevo adapter (free plan) and a console/log adapter for development |
| Hosting | Local, one application instance |

## Architecture in brief

A traditional layered monolith: **Presentation** (controllers, authentication middleware, the SSE endpoint, background workers) → **Service Layer** (seven services) → **Data Access Layer** → PostgreSQL.

| Module | Responsibility |
|---|---|
| `user` | Profiles, profile setup, timezone, account deletion |
| `economy` | Wallets, ledger, awards, spending, escrow, monthly reset, leaderboard query |
| `task` | Tasks and their status |
| `study` | Study sessions, segments, payments, streaks |
| `reward` | The Reward Store, purchases, Long-Term Goals |
| `challenge` | Challenges between Students |
| `reminder` | Reminder schedules, the email queue, operator alerts |

Only the owning service writes its tables, and balances change only inside `economy`. Details are in [`architecture.md`](architecture.md) and the ADRs.

## Prerequisites

- Node.js and a package manager. **[S0]** records the versions.
- PostgreSQL, either installed locally or run with Docker Compose. **[S0]** chooses one and records it in the table at the end of this file.
- A Supabase project (free plan).
- A Brevo account (free plan) with a verified sender, for real reminder email. It is not needed for development, which uses the console/log adapter.
- An internet connection (Supabase Auth and Brevo are cloud services).

## Setup

### 1. Get the code and install

```bash
git clone <repository-url>
cd <project-folder>
# install dependencies   [S0]
```

### 2. Create the database

Create two PostgreSQL databases, one for the application and one for tests, and note their connection strings. **[S0]** adds the exact commands (local install or Docker Compose).

### 3. Set up Supabase

1. Create a free Supabase project.
2. Copy the project URL, the public (anon) key and the `service_role` key from the project settings.
3. Enable email and password sign-in.
4. Choose how emails are handled and record the choice at the end of this file:
   - **Option a:** set Brevo as Supabase's custom SMTP. Needed if Students outside the Supabase project team must receive password-recovery emails.
   - **Option b:** turn off "confirm email". Simpler for a demonstration with team accounts only.
5. Keep the project active. A free Supabase project is paused after a week without activity.

The `service_role` key is a server-side secret. It must never be committed, logged, or sent to the browser.

### 4. Set up Brevo (optional for development)

1. Create a free Brevo account and complete its validation step. This can take time, so start early.
2. Verify the sender address.
3. Create an API key (or SMTP credentials if using option a above).

The free plan allows 300 emails per day, shared with Supabase authentication emails if the same account is used for both. It suits development and the demonstration only.

### 5. Configure the environment

Copy the example environment file to `.env` and fill it in. **[S0]** creates `.env.example` with the final variable names. The values needed are:

| Value | Where it comes from |
|---|---|
| Application database connection string | Step 2 |
| Test database connection string | Step 2 |
| Supabase project URL, anon key, `service_role` key | Step 3 |
| Email adapter (`console` or `brevo`) and Brevo credentials | Step 4 |
| Whether cookies are `Secure` | Off for plain `http://localhost`, on otherwise |

`.env` is never committed.

### 6. Run migrations and start

```bash
# run migrations        [S0]
# start the application [S0]
```

Then open the address printed on start in a browser.

## Running the tests

Tests run against a real test PostgreSQL, because the money, time and concurrency rules need real row locks and constraints.

```bash
# run all tests   [S0]
```

The rules that must be covered by tests are listed in `AGENTS.md` §7: duplicate award, repeated purchase, concurrent purchases, study payment difference, a stop across local midnight, concurrent challenge acceptance, one open challenge per pair, reset exactly once, Task status at local midnight, display-name uniqueness, a rollback publishing no event, and ledger reconciliation.

## How the project is built

The product is built slice by slice with an AI coding agent, following the course workflow (Stage 2 validate and plan, Stage 3 supporting artefacts, Stage 4 slice-by-slice loop, Stage 5 final validation).

For every slice: select the slice, load only the relevant context, refine the criteria and tests, choose HITL or AFK mode, let the agent implement, run the checks, decide Accept, Revise or Reject, integrate, then update the plan and save a new plan version.

- Slice list, order, dependencies, acceptance criteria and status: [`plan.md`](plan.md).
- Rules the agent must follow: [`AGENTS.md`](AGENTS.md).
- A change to an ADR, the PRD or `AGENTS.md` needs human approval and is recorded before code depends on it (`AGENTS.md` §10).

Evidence kept for marking: the saved plan versions, the Workflow Evidence Log, the Group Contribution Log, and the final report.

## Demonstration checklist

Before the demonstration:

- [ ] The Supabase project is active (not paused) and the correct keys are in `.env`.
- [ ] The Brevo sender is verified, or the console/log adapter is selected and the team knows it.
- [ ] Migrations are applied and the application starts from a clean checkout.
- [ ] At least two test Students exist, so challenges and the leaderboard can be shown.
- [ ] The test suite passes.
- [ ] The exact deadline time from the D4 brief is noted.

## Known limitations

- One application instance only. More than one needs the changes listed in ADR-003, ADR-004 and ADR-005.
- The free plans (Supabase, Brevo) suit development and the demonstration only.
- JWT revocation is not immediate; short-lived access tokens limit the window.
- The month changes at UTC midnight for everyone, so a Student far from UTC sees the reset at an odd local hour.
- Study paid after a challenge deadline does not count toward that challenge.
- Email delivery is not guaranteed, and a duplicate email is possible in rare crash cases.
- Out of scope (PRD §12): complaints and recovery of lost study time, a purchase history, and reminders tied to Tasks.

## Choices recorded in S0

S0 fills in this table. Until then the cells are empty.

| Choice | Decision |
|---|---|
| PostgreSQL: local install or Docker Compose | |
| Node.js version and package manager | |
| Supabase email: Brevo as custom SMTP, or confirmation turned off | |
| Command to install, migrate, start and test | |
| Environment variable names | |

## Team

| Member | Services | Slices |
|---|---|---|
| Mehreen | User, Task, Reward, Reminder | S1, S2, S3, S8, S9, S10, S13, S15 |
| Tehreem | Economy | S4, S11, S12, Economy side of S14a and S14b |
| Fatima | Study, Challenge | S5, S6, S7, S14a, S14b |

Course: SE-1001 Introduction to Software Engineering, Final Project Deliverable 4.
