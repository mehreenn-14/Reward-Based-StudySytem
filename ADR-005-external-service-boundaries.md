# ADR-005: External Service Boundaries (Email, Authentication, Privacy and Account Deletion)

## Status

Accepted (revision 4). Depends on PRD Revision 4 (CON-001, CON-002, FR-011, BR-017, BR-020, Open Question 7, AC-023, AC-024). Technology choices are recorded in ADR-006.

## Date and deciders

2026-11-07 (draft); revised 2026-11-08; revised 2026-11-23; accepted 2026-11-24; revision 4 on 2026-11-24 (Stage 2 review). Deciders: all three group members.

## Revision note

Revision 2 fixes (carried forward):
- The reminder worker no longer holds a row lock while calling the email API; a claim-and-lease design replaces it.
- Job states, backoff and student-facing failure behaviour are defined.
- Two external services are named (email and managed authentication).
- Authentication has a user-provisioning flow, a cookie-based session and a decision gate for provider choice.
- Privacy and account deletion are decided.
- The undefined admin dashboard is removed from scope.

Revision 3 changes:
- **Reminder schedules are defined** (PRD BR-020): one-off or daily, a message of 1 to 100 characters, up to 10 schedules per Student, not tied to Tasks. The volume bound is updated.
- **Display names** follow PRD BR-017 (unique, case-insensitive, 3 to 20 characters).
- **Authentication provider chosen: Supabase Auth** (team decision, 2026-11-24). The provider decision gate is closed. The criteria were checked against Supabase's current documentation on 2026-11-24 (see Decision).
- **Email provider chosen: Brevo free plan** behind `EmailService`, with a console/log adapter for development. The email plan decision gate is closed. Resend, the earlier working choice, is not used: its free plan delivers only to the account owner's own address unless a domain is verified, and the team has no domain.
- **Account deletion and password recovery** (PRD Open Question 7) are closed with the agreed defaults. The Reward Store replaces "rewards linked to Tasks" in the list of data removed on deletion.
- **Provisioning** uses the call `UserService` → `EconomyService`, which ADR-001 revision 3 permits.
- No open questions remain, so the status is **Accepted**.

Revision 4 changes (Stage 2 review, 2026-11-24):
- **Authentication is server-mediated.** The browser never talks to Supabase directly. The Express server exposes `/api/auth/*` routes, calls Supabase with `@supabase/supabase-js`, and sets the cookies. JWTs are verified with `jose`. Both libraries are decided in ADR-006.
- **Profile setup:** a profile exists after the first sign-in but has no display name until the Student finishes setup (display name and timezone). Until then only `/me` and `/profile/setup` work.
- **Password recovery flow** is specified (PRD AC-023).
- **Reminder queue:** how daily schedules become rows, a late-row rule (`EXPIRED`), the Student's in-app notice (`student_notified_at`), and rescheduling on a timezone change. The bounce and complaint recording is removed, because a locally hosted app cannot receive provider webhooks.
- **Alerts** are written only through `ReminderService.recordAlert` (ADR-001).
- Sender and email-confirmation setup for the demonstration is recorded as a setup decision made in S0.

## Context

- **FR-011:** send email reminders to the registered address on the Student's schedule.
- **BR-020:** a schedule is one-off (date and time) or daily (time), with a message of 1 to 100 characters, up to 10 schedules per Student, in the Student's local timezone, not tied to Tasks.
- **CON-001:** account and sign-in with email and password (display name separate).
- **BR-017:** display names are unique (case-insensitive) and 3 to 20 characters.
- **CON-002:** web-based, no offline.
- **PRD Open Question 7:** password recovery and account deletion (closed in revision 3).
- **Project context:** simplest structure; no extra infrastructure without a driver; free of cost; hosted locally (ADR-006).

## Alternatives considered

### Email delivery

- **A. Third-party transactional email API or SMTP relay behind one interface.** Deliverability, no mail server to run; external dependency.
- **B. Self-hosted mail server.** Hard to run reliably, spam filtering.

### Email provider (free plans, checked 2026-11-24)

| Option | Notes |
|---|---|
| **Resend** | Free plan: 3,000 emails/month and 100/day, one verified domain. Without a verified domain, Resend delivers only to the address the account was created with, so reminders could not reach other Students. **Not selected.** |
| **Brevo** | Free plan: 300 emails/day (about 9,000/month), SMTP relay and REST API, no credit card. Brevo is listed by Supabase as a supported custom SMTP provider. Sender verification is required, and new accounts go through a validation step. **Selected.** |
| **SendGrid / Mailgun / Amazon SES** | Smaller or time-limited free allowances (as reported by provider and comparison pages: SendGrid 100/day for 60 days, Mailgun 100/day, SES 3,000/month for the first 12 months). Not selected. |

**Sizing:** the PRD allows up to 10 schedules per Student (BR-020), so a Student can receive at most 10 reminder emails a day if all ten are daily. With the 10,000 Students assumed in ADR-004, the worst case is about 100,000 emails a day, far above the free 300/day. Actual use will be lower, but it is not known. The free plan is therefore suitable for development and the demonstration only. If the same Brevo account also sends Supabase's authentication emails (see below), both share the 300/day.

### Queue

- **A. Database table `scheduled_reminders`.** Reuses PostgreSQL.
- **B. Message broker.** New infrastructure without a driver.

### Authentication

- **A. Custom.** High security risk.
- **B. Managed service (Auth0, Supabase Auth, Clerk).** Less liability, third-party dependency.

### Session

- **A. Provider-issued JWT verified in middleware** (stateless; revocation not immediate).
- **B. Server-side sessions** (revocation easy; needs a store).

## Decision

### Email

Option A behind `EmailService`. `ReminderService` is the only caller. There are two adapters:
- a **Brevo adapter** (free plan) for real sending;
- a **console/log adapter** for development, so reminders can be demonstrated without sending real email.

**Reminder schedules (BR-020):** a schedule is either one-off (a date and time) or daily (a time). Each has a message of 1 to 100 characters. A Student can have up to 10 schedules. Each schedule stores its local time and the Student's timezone, and reminders go to the Student's registered email address. They are not tied to Tasks.

**Tables:**
- `reminder_schedules`: `id`, `user_id`, `kind` (`ONE_OFF`, `DAILY`), `local_date` (one-off only), `local_time`, `timezone`, `message`, `active`.
- `scheduled_reminders` (the queue): `id`, `user_id`, `schedule_id`, `due_at` (UTC), `state`, `attempts`, `next_attempt_at`, `lease_expires_at`, `last_error`, `idempotency_key`, `student_notified_at`.

**Expansion (rolling, one row ahead).** Creating a schedule inserts only its next occurrence. When a reminder reaches `SENT`, `EXPIRED` or `FAILED_PERMANENT`, the next occurrence of a daily schedule is inserted. The `idempotency_key` is `reminder:{schedule_id}:{due_at}`, unique, so a repeated insert changes nothing. The local time is converted to UTC in the schedule's timezone; if a local time does not exist (the clock moves forward), the next valid time is used. At startup a sweep inserts the next row for every active daily schedule that has none. The 11th schedule is rejected (BR-020).

**Timezone change.** `UserService` calls `ReminderService` in the same transaction as the timezone change (ADR-001). The Student's schedules take the new timezone and the next unsent row of each is recalculated.

**States:** `SCHEDULED` → `SENDING` → `SENT`; a failed attempt returns to `SCHEDULED` with a later `next_attempt_at`; after the third retry → `FAILED_PERMANENT`. A row more than **1 hour** past `due_at` when it is claimed (for example the application was off) moves to `EXPIRED` and is not sent.

**Worker loop (no external call in a transaction):**

1. Short transaction: `SELECT ... WHERE state='SCHEDULED' AND next_attempt_at <= now() ... FOR UPDATE SKIP LOCKED LIMIT n`, set `state='SENDING'`, `lease_expires_at = now() + 2 min`; commit.
2. Outside any transaction: call `EmailService.send(...)` with the `idempotency_key` (if the provider supports idempotency keys, it prevents duplicate sends on a retry).
3. Short transaction: mark `SENT`, or schedule a retry, or mark `FAILED_PERMANENT`, and insert the next occurrence of a daily schedule.
4. A reaper returns rows whose lease expired (worker crashed) to `SCHEDULED`.

**Retry:** up to 3 retries at 1 minute, 5 minutes and 30 minutes. Permanent provider errors (invalid address, rejected sender) skip retries. Provider errors that come back on the send call are stored in `last_error`. Bounces and complaints that the provider reports later are not received (the application is hosted locally); they can be seen in the Brevo dashboard.

**On `FAILED_PERMANENT`:** `ReminderService.recordAlert` writes a `system_alerts` row, and the Student sees an in-app notice that the reminder email could not be delivered. The notice is the Student's own `FAILED_PERMANENT` rows with `student_notified_at IS NULL`; showing it sets `student_notified_at`. `system_alerts` is for operators only. Operators can view `system_alerts` and requeue through an operator script or protected operations endpoint; there is no admin dashboard (it has no requirement in the PRD). A requeue resets `attempts` and state to `SCHEDULED`.

Email failures never roll back or block domain operations.

### Authentication

Option B (managed service) with Option A sessions (JWT). **Provider: Supabase Auth** (team decision, 2026-11-24).

The decision-gate criteria were checked against Supabase's documentation on 2026-11-24:

| Criterion | Result |
|---|---|
| JWT verifiable locally | Yes. With asymmetric signing keys, the public keys are published at the project's `/auth/v1/.well-known/jwks.json` endpoint, so tokens can be verified without calling Supabase. |
| Password recovery | Yes. A password-reset request endpoint exists (`/auth/v1/recover`). |
| Account deletion API | Yes. `auth.admin.deleteUser` exists. It needs the `service_role` key and must run only on the server. |
| Free tier fits the early user count | Yes. The free plan includes 50,000 monthly active users, and custom SMTP is included. |
| Email and password sign-in | Standard Supabase Auth method (not separately checked). |

Consequences of this choice:
- **Authentication emails:** Supabase's built-in email sender is only for testing (it delivers only to project team members and is very tightly rate limited). To send password-reset and confirmation emails to real Students, custom SMTP must be enabled. The Brevo account can be used for this.
- **Free-plan behaviour:** a free project is paused after one week of inactivity and the account is limited to 2 active projects. The project must be active before the demonstration.
- **Secrets:** the `service_role` key is a server-side secret taken from environment configuration, never from source and never sent to the browser.

**Server-mediated flow.** The browser sends credentials to the Express server and never calls Supabase directly. Libraries (ADR-006): `@supabase/supabase-js` on the server, `jose` for verification.

| Route | What the server does |
|---|---|
| `POST /api/auth/sign-up` | Creates the account at Supabase and, if no email confirmation is required, signs the Student in. |
| `POST /api/auth/sign-in` | Calls Supabase with the email and password; sets the cookies below. |
| `POST /api/auth/refresh` | Exchanges the refresh cookie for a new access token and sets the cookies again. Used by the browser and by the SSE reconnect (ADR-004). |
| `POST /api/auth/sign-out` | Clears both cookies. |
| `POST /api/auth/recover` | Asks Supabase to send the recovery email, with a redirect to the application's reset page. |
| `POST /api/auth/update-password` | Takes the new password and the recovery token from the reset page and sets the password at Supabase. An expired or used token is rejected (PRD AC-023). |

- **Cookies:** an access-token cookie and a refresh-token cookie (sent only to `/api/auth/refresh`), both HttpOnly and SameSite=Lax. `Secure` is set by environment configuration and is off for plain `http://localhost`.
- **CSRF:** SameSite=Lax plus a rule that state-changing routes accept only JSON requests. No GET route changes data.
- **Middleware** runs on the server, in the Presentation Layer of the monolith. It verifies the JWT signature, expiry and audience locally with `jose`, then loads `user_id` and `user_timezone` (ADR-001).
- **Provisioning:** on the first authenticated request, `UserService.provisionUser(auth_subject, email)` creates `user_profiles` (unique `auth_subject`, `display_name` unset, timezone `UTC`), and `EconomyService.createWallet(tx, user_id)` creates the wallet in the same transaction (idempotent on `auth_subject`). `UserService` may call `EconomyService` for this purpose (ADR-001). The registered email is stored in `user_profiles.email`, copied from the verified claim, and is the reminder destination.
- **Profile setup:** until the Student has chosen a display name, the middleware allows only `/me` and `/profile/setup`; other routes return 409 `PROFILE_INCOMPLETE` and the browser shows the setup page. Setup collects the display name and a confirmation of the browser-detected timezone. The wallet exists from provisioning, but a Student without a display name is not on the leaderboard (ADR-004).
- **Display name:** chosen by the Student. It must be unique across Students, ignoring upper and lower case, and 3 to 20 characters long (BR-017). `UserService` enforces it with this index, so two simultaneous sign-ups cannot both succeed (the second gets a unique violation, mapped to a domain error):

```sql
CREATE UNIQUE INDEX user_profiles_display_name_uq ON user_profiles (lower(display_name))
  WHERE display_name IS NOT NULL;
```
- **Password recovery:** uses the provider's reset flow through the two routes above (PRD AC-023). No custom recovery is built.
- **Authorisation:** every service method receives the authenticated `user_id` and checks ownership (for example, only the recipient may accept a challenge, only the sender may cancel it). Student is the only application role. Operators act outside the application.

**Setup decision for S0 (not architectural):** for the demonstration the team either (a) configures Brevo as Supabase's custom SMTP, or (b) turns off "confirm email" in Supabase. Option (a) is needed if Students outside the Supabase project team must receive recovery emails. S0 records the choice in the README.

### Privacy and account deletion

- Other Students can see only `display_name`, `rank` and `total_points`.
- **Deletion:** `UserService.deleteAccount` (1) asks `ChallengeService` to cancel open challenges and return wagers (BR-010), (2) removes reminders, tasks, study sessions, goals and Reward Store items, (3) anonymises the profile (clears email, display name, `auth_subject`; sets `deleted_at`), (4) keeps wallet and ledger rows with no personal data so balances and audit stay consistent, and (5) deletes the account at the provider; the Student can no longer sign in (PRD AC-024). Step 5 runs after the database transaction has committed (no external call inside a transaction); if it fails, an alert is recorded through `ReminderService.recordAlert`. Deleted Students are excluded from the leaderboard.

## Rationale

- The claim-and-lease queue keeps external HTTP out of transactions while staying on PostgreSQL.
- A managed service removes password hashing, recovery and token handling from our code.
- Supabase Auth meets the checked criteria within a free plan, and Brevo is the free email option that can deliver to any Student's address without a domain.
- Anonymising rather than deleting ledger rows preserves audit integrity and fits the single-database design.

## Trade-offs / Consequences

- Two external dependencies: the email provider and the auth provider. Both are outside our control and both need internet access (CON-002).
- Delivery is not guaranteed; duplicate emails are possible in rare crash cases unless the provider honours idempotency keys.
- JWT revocation is not immediate (short expiry limits the window).
- The free plans limit volume (300 emails a day at Brevo, shared with authentication emails if the same account is used) and suit development and the demonstration only.
- The Supabase free project pauses after a week of inactivity.
- Brevo requires sender verification and an account validation step before it will send.
- Authentication is built from six server routes and three cookies' worth of handling, which is more code than calling Supabase from the browser, but it keeps tokens out of JavaScript.
- A rolling one-row-ahead queue means a stopped worker loses at most the reminders it missed (rows more than an hour late expire), not a backlog.

## Assumptions

- PRD CON-001, CON-002, BR-017 and BR-020.
- The Student's volume of reminders is bounded by 10 schedules each (BR-020); the actual volume is not known.

## Open Questions

None.

Resolved:
- Final auth provider: Supabase Auth (team, 2026-11-24).
- Email plan: Brevo free plan, with a console/log adapter for development (decided on 2026-11-24 after checking free plans).
- Reminder schedule formats: one-off or daily, with the limits in BR-020.
- Legal requirements for deletion and retention: the agreed defaults above (anonymise, keep the ledger without personal data).

## Revisit If

- The product needs offline use or another reminder channel.
- Reminder volume exceeds the free Brevo limit.
- Supabase's free-plan terms change or its pause policy affects the demonstration.
- More than one application instance runs (the lease design already supports it).
