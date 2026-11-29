# Study Platform

A web-based study platform for Students who struggle with time management and low motivation (client: Palwasha Atif). Students organise their studies in one system that connects work to rewards.

- **Tasks** with a target date and a priority, and a **study timer** with streaks.
- **Points** (reset every UTC month) drive a live **leaderboard** and can be staked in **challenges** against another Student.
- **Coins** (never reset, no cap) are earned by completing Tasks and studying, and are spent on **Rewards** from the Student's own Reward Store.
- **Email reminders**, **Long-Term Goals**, and private **Personal Wall Notes** (up to 10 notes on the home dashboard) support consistency.

The product is used through a web browser and needs an internet connection. There is no offline mode (CON-002).

> **Status of this file.** Updated through slice S17 (PRD Revision 5, ADR-007) with the final commands, local ports, service modules, and environment variable names.

## Project documents

| File | What it is |
|---|---|
| [`validatedPRD.md`](validatedPRD.md) | Product requirements, Revision 5. The top authority for what the product does. |
| [`ADR-001`](ADR-001-Architectural-Style-and-Service-Ownership-Boundaries.md) to [`ADR-007`](ADR-007-Personal-Wall-Notes.md) | Architecture decisions (style and services, balances, time, leaderboard, external services, technology, personal wall notes). |
| [`architecture.md`](architecture.md) | Derived overview of the architecture. If it disagrees with an ADR, the ADR wins. |
| [`AGENTS.md`](AGENTS.md) | Rules for AI coding agents working on this repository. |
| [`plan.md`](plan.md) | The current plan (v14): slices, order, dependencies, acceptance criteria and status. |
| [`plans/plan-v01.md`](plans/plan-v01.md) to [`plans/plan-v14.md`](plans/plan-v14.md) | Saved plan versions. Every plan change creates a new version. |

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

A traditional layered monolith: **Presentation** (controllers, authentication middleware, the SSE endpoint, background workers) → **Service Layer** (eight services) → **Data Access Layer** → PostgreSQL.

| Module | Responsibility |
|---|---|
| `user` | Profiles, profile setup, timezone, account deletion |
| `economy` | Wallets, ledger, awards, spending, escrow, monthly reset, leaderboard query |
| `task` | Tasks and their status |
| `study` | Study sessions, segments, payments, streaks |
| `reward` | The Reward Store, purchases, Long-Term Goals |
| `challenge` | Challenges between Students |
| `reminder` | Reminder schedules, the email queue, operator alerts |
| `wall-note` | Private Personal Wall Notes on the home dashboard (up to 10 per Student) |

Only the owning service writes its tables, and balances change only inside `economy`. Details are in [`architecture.md`](architecture.md) and the ADRs.

## Prerequisites

- Node.js LTS (recorded in S0: `v26.13.1`) and `npm` (`11.20.0`).
- Local PostgreSQL installation (no Docker).
- A Supabase project (free plan).
- A Brevo account (free plan) with a verified sender, for real reminder email. It is not needed for development, which uses the console/log adapter.
- An internet connection (Supabase Auth and Brevo are cloud services).

## Setup

### 1. Get the code and install

```bash
git clone <repository-url>
cd <project-folder>
npm install
```

### 2. Create the database

Using your local PostgreSQL installation, create two databases — `studyplatform` (application) and `studyplatform_test` (tests):

```sql
CREATE DATABASE studyplatform;
CREATE DATABASE studyplatform_test;
```

Put their connection strings in `.env` as `DATABASE_URL` and `TEST_DATABASE_URL`. Never hardcode connection strings and never commit `.env`.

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

Copy `.env.example` to `.env` and fill in your local values:

| Variable | Purpose |
|---|---|
| `PORT` | Express server port (default `3000`) |
| `DATABASE_URL` | Connection string for `studyplatform` |
| `TEST_DATABASE_URL` | Connection string for `studyplatform_test` (must differ from `DATABASE_URL` and end in `_test`) |
| `AUTH_MODE` | `dev` to activate the S0 dev auth stub; `supabase` for Supabase Auth (S1 onward) |
| `COOKIE_SECURE` | `false` for plain `http://localhost`, `true` over HTTPS |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | From Step 3 (server-side only; never sent to browser) |
| `EMAIL_ADAPTER`, `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME` | `console` (default) or `brevo` with Step 4 credentials |

`.env` is gitignored and must never be committed.

### 6. Run migrations and start

```bash
# Apply pending SQL migrations to DATABASE_URL
npm run migrate

# Development mode (auto-reload):
# - Express API & health check on http://localhost:3000
# - Vite React dev server on http://localhost:5173 (proxies /api/* to http://localhost:3000)
npm run dev
```

Open `http://localhost:5173` in a browser; the UI shell calls `GET /api/health` (also directly reachable at `http://localhost:3000/api/health`).

To run in production-like mode (Express serves the built React app from the same process on `http://localhost:3000`, ADR-006):

```bash
npm run build
npm start
```

In development (`npm run dev`), open `http://localhost:5173` — port `3000` serves the last built bundle in `dist/client`.
In production-like mode, `npm start` now runs `prestart` (`npm run build`) first so Express never serves a stale client bundle.

## Running the tests

Tests run sequentially (`fileParallelism: false`) against the real local `studyplatform_test` PostgreSQL database, because the money, time and concurrency rules need real row locks and constraints. The test runner refuses to run if `TEST_DATABASE_URL` equals `DATABASE_URL` or if the database name does not end in `_test`.

```bash
npm test
npm run typecheck
```

The rules that must be covered by tests are listed in `AGENTS.md` §7: duplicate award, repeated purchase, concurrent purchases, study payment difference, a stop across local midnight, concurrent challenge acceptance, one open challenge per pair, reset exactly once, Task status at local midnight, display-name uniqueness, a rollback publishing no event, ledger reconciliation, personal wall note ownership/validation, the concurrent 10-note cap, and account-deletion cleanup.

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
- Wallet balances (`points_balance`, `reserved_points`, `coins_balance`, `total_points`) and ledger deltas use PostgreSQL 32-bit `INTEGER` (maximum `2,147,483,647`), which fits all realistic student usage while returning native JavaScript numbers from the `pg` driver.
- Out of scope (PRD §12): complaints and recovery of lost study time, a purchase history, and reminders tied to Tasks.

## Choices recorded in S0

| Choice | Decision |
|---|---|
| PostgreSQL: local install or Docker Compose | Local installation (no Docker). Two databases: `studyplatform` (app) and `studyplatform_test` (tests) via `DATABASE_URL` and `TEST_DATABASE_URL` in `.env` |
| Node.js version and package manager | Node.js LTS (`v26.13.1`) and `npm` (`11.20.0`) |
| Supabase email: Brevo as custom SMTP, or confirmation turned off | Email confirmation turned off in Supabase (decided in S1; Brevo SMTP needed only if non-team Students must receive recovery emails) |
| Command to install, migrate, start and test | Install: `npm install`; Migrate: `npm run migrate`; Dev: `npm run dev` (Express on `http://localhost:3000`, Vite on `http://localhost:5173` proxying `/api/*`); Prod-like: `npm run build` then `npm start` (`http://localhost:3000`); Test: `npm test`; Typecheck: `npm run typecheck` |
| Environment variable names | `PORT`, `DATABASE_URL`, `TEST_DATABASE_URL`, `AUTH_MODE`, `COOKIE_SECURE`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `EMAIL_ADAPTER`, `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME` (see `.env.example`) |

## Team

| Member | Services | Slices |
|---|---|---|
| Mehreen | User, Task, Reward, Reminder, WallNote (shared) | S1, S2, S3, S8, S9, S10, S13, S15, S17 (All) |
| Tehreem | Economy | S4, S11, S12, Economy side of S14a and S14b |
| Fatima | Study, Challenge | S5, S6, S7, S14a, S14b |

Course: SE-1001 Introduction to Software Engineering, Final Project Deliverable 4.
