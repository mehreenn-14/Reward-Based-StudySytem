# Product Requirements Document (PRD) — Revision 5

## 0. Revision note

Revision 5 (2026-11-29) records the approved Personal Wall Notes feature. Changes introduced in this revision are tagged **[REV5]**; §9 lists them. Revisions 4, 3 and 2 remain as recorded. Revision 5 adds FR-015, BR-023 and AC-025 and extends account-deletion coverage to include wall notes.

Revision 4 (2026-11-24) records the decisions the team approved after the Stage 2 review of the architecture documents. Every change introduced in this revision is tagged **[REV4]**; §9 lists them. Revision 3 and Revision 2 tags are kept as they were. Revision 4 changes only what the review showed was missing: streak rules (BR-021), Task editing (BR-022), and acceptance criteria for password recovery and account deletion (AC-023, AC-024).

Revision 3 records the decisions the team made after the instructor's review (open questions in the ADRs and PRD had to be resolved before implementation). Every change introduced in this revision is tagged **[REV3]**. Changes from Revision 2 keep their **[REV2]** tag. Anything not tagged is unchanged from Revision 2 or earlier. §9 lists each Revision 3 change, what it replaces and why.

Revisions 3, 4 and 5 contain only decisions the team agreed. Nothing has been added that the team did not decide.

## 1. Purpose

This document consolidates the team's approved Functional Requirements (FRs), non-functional requirements, constraints, business rules and accepted/rejected Step 10 decisions, plus the [REV2] through [REV5] corrections. Details the team has not supplied remain unresolved in §8 rather than being inferred.

## 2. Glossary

1. **Student**: The person who uses the product. Students are the sole user group. Because an Account is required to use any part of the product, "Student" and "Registered User" are the same group. **[REV2]** The canonical term is **Student** (all FRs already use it). "Registered User" is an accepted synonym.
2. **Account**: The record a Student creates using an email address and password in order to sign in and use the product. An Account is mandatory for all system access. **[REV2]** The sign-in identifier is the email address; the Student also chooses a **display name** (the "username") that other Students see. **[REV3]** Display names are subject to BR-017.
3. **Task**: An item on the Student's daily to-do list with a title (1–100 characters), a **[REV3]** target date (a calendar day; Tasks have no time of day) in the past, present, or future, and priority (High, Medium, Low). A Task is completed when the Student marks it as completed. Completing a Task earns both Coins and Points (BR-014). **[REV2]** Completion is final: a completed Task cannot be un-completed (prevents award farming). **[REV3]** A completed Task cannot be edited.
4. **Long-Term Goal**: A longer-term objective the Student writes down in addition to the daily to-do list (e.g., "I will get an A+ this semester"). It is a motivational self-reminder, has no completion state, and does not earn Coins or Points.
5. **Task Priority**: High, Medium, or Low.
6. **Study Session**: One continuous period of studying recorded by the timer, from when the Student starts the timer until it stops (manually or automatically).
7. **Study Hours**: The total accumulated study time across all of a Student's Study Sessions during a given Day. **[REV3]** Study Hours earn Coins and Points at the rates in BR-015. A session that runs across local midnight is split at midnight: the time before midnight counts toward the earlier Day and the time after midnight toward the next Day.
8. **Timer Stopped**: The state where the timer ends a Study Session, either manually or automatically when the 3-hour (180 continuous minutes) limit is reached without confirmation (NFR-003). A stopped session is a completed Study Session and counts toward Study Hours.
9. **Timer Paused**: A Study Session paused and resumable later during the same Day, but not after the Day has ended.
10. **Timer Interrupted**: An unexpected event not caused by the Student's direct action (e.g., closing the product or losing power). A failure situation rather than a normal timer state. **[REV3]** Handling is defined in BR-019.
11. **Day**: The window from 00:00:00 to 23:59:59 in the Student's local timezone. Used for streaks, Study Hours per Day and task display. **[REV3]** Also used to decide whether a Task is Pending or Overdue (BR-002, BR-003).
12. **League Month** **[REV2]**: A calendar month evaluated in **UTC** (the "League Time"). All Students share the same League Month, so the leaderboard always compares like with like. See BR-007.
13. **Points**: Earned by completing Tasks and by studying. **[REV3]** A completed Task earns a fixed 5 Points (BR-014); study earns Points at the rate in BR-015. The Student does not choose the Points value of a Task. **[REV2]** Points are never *spent*, but they may be *staked* in a challenge (BR-009). Points reset to zero at the start of each League Month.
14. **Total Points**: **[REV2]** The Student's available Points plus any Points currently staked in an accepted challenge, for the current League Month.
15. **Ranking**: The Student's position on the leaderboard, determined strictly by Total Points. **[REV2]** Students with equal Total Points share the same rank.
16. **Coins**: Currency earned by completing Tasks (higher-priority Tasks earn more, BR-014) and from Study Hours (BR-015). **[REV3]** Coins are spent to buy Rewards from the Student's Reward Store. **[REV2]** Coins have **no maximum balance** and are never reset (aligns the Glossary with FR-006 and AC-006, which already said "accumulate permanently").
17. **Reward** **[REV2, rewritten REV3]**: An item the Student creates in their own Reward Store, with a title and a Coin cost. **[REV3]** A Reward has no connection to any Task. See FR-013 and BR-016.
18. **Buying a Reward** **[REV3]** (previously "Redeeming a Reward"): The action where a Student spends Coins on a Reward from their own Reward Store. A Reward can be bought more than once; buying it does not remove it from the store (BR-016).
19. **Pending / Completed / Overdue**: Task statuses as defined by BR-002 to BR-004 and BR-006. An Overdue Task remains on the list and can still be completed, earning the usual Coins and Points.
20. **Challenge** **[REV2]**: A Points contest between two Students. See FR-010 and BR-008 to BR-011, BR-018.
21. **Reward Store** **[REV3]**: The Student's own list of Rewards that the Student has created. Each Student has their own Reward Store; other Students cannot see or use it.
22. **Personal Wall Note [REV5]**: A private, free-text note on the Student's home dashboard. It is separate from Long-Term Goals and has no completion state or currency value (BR-023).

## 3. Functional Requirements (FR)

| FR ID | Functional requirement |
|---|---|
| **FR-001** | The system shall allow a Student to mark a task as completed. |
| **FR-002** | The system shall allow a Student to create a task with a title and a target date. Task titles must be between 1 and 100 characters. Target dates can be set in the past, present, or future. **[REV3]** (Tasks have a date only, no time of day.) |
| **FR-003** | The system shall allow a Student to assign priority to tasks (high/medium/low). **[REV3]** The priority can be changed while the Task is Pending (BR-014). **[REV4]** A not-completed Task's target date can also be changed (BR-022). |
| **FR-004** | The system shall provide a study timer that measures the duration of a Student's study session. **[REV3]** Timer behaviour for pauses, background tabs, interruptions and midnight is defined in BR-019. |
| **FR-005** | The system shall provide streaks based on studying a minimum amount of time every day, where the Student defines the minimum time. **[REV4]** Streak rules are in BR-021. |
| **FR-006** | The system shall award coins and points to Students based on their study duration and completed tasks. Points reset monthly and determine leaderboard rank. Coins accumulate permanently and are spent on rewards. **[REV3]** The amounts are defined in BR-014 (Tasks) and BR-015 (study). |
| **FR-007** | The system shall display a leaderboard of Students ranked according to their total points. **[REV3]** The leaderboard shows the top 10 Students plus the viewing Student's own row. Each row shows only rank, display name and Total Points. |
| **FR-008** | **[REV3]** The system shall allow a Student to buy a Reward from their own Reward Store using their Coins. Before any Coins are deducted, the system shall show the Reward's title and cost and ask the Student to confirm. |
| **FR-009** | The system shall reset each Student's points balance to zero at the end of every League Month (UTC). **[REV2]** |
| **FR-010** | **[REV2]** The system shall allow a Student to send a challenge request to another Student, and shall allow the recipient to accept or reject it. A challenge has a Points wager, a deadline within the current League Month, and the objective of earning more Points than the opponent between acceptance and the deadline. The winner receives both wagers, which changes both Students' leaderboard positions. Challenge rules are in BR-008 to BR-011 and **[REV3]** BR-018. The sender identifies the other Student by display name. (Revision 1 recorded Finding 6 as "no change"; that rejection is **reopened** because the architecture could not be built from the original wording.) |
| **FR-011** | The system shall send email reminders to the Student's registered email address according to the schedules they define. **[REV3]** Schedule types and limits are in BR-020. (NFR-002 was an exact duplicate and is merged into this requirement.) |
| **FR-012** | The system shall categorize tasks as pending, completed and overdue. |
| **FR-013** | **[REV2, changed REV3]** The system shall allow a Student to create, edit and delete Rewards in their own Reward Store, each with a title and a Coin cost. Rewards have no associated Task. |
| **FR-014** | **[REV2]** The system shall allow a Student to create, edit and delete Long-Term Goals (free text). |
| **FR-015 [REV5]** | The system shall allow a Student to create, view, edit and delete private Personal Wall Notes on the home dashboard. The wall is displayed to the left of the dashboard content on wide screens and stacks with it on narrow screens. Notes are limited by BR-023. |

## 4. Non-Functional Requirements (NFR)

- **NFR-001 — Instructions manual:** The system shall provide an instructions manual to help students use the system.
- **NFR-002 — (merged into FR-011).** Retained as an ID only so existing references do not break.
- **NFR-003 — Study session confirmation:** The system shall support exactly 180 continuous minutes of study before requesting confirmation that the Student is still studying, and shall apply a 5-minute timeout rule: if no confirmation arrives within 5 minutes, the session stops and counts 180 minutes.
- **NFR-004 — Leaderboard update time:** The system shall update the leaderboard automatically within 5 seconds of a change. **[REV2]** Clarification of the measurement point: from the moment the Points change is committed to the moment the update is sent to the Student's open browser connection (server-side), with a design target of 2 seconds. Network delay to the screen is not included.

## 5. Constraints

- **CON-001 — Account and sign-in requirement:** The system shall require Students to create an account and sign in using an email address and password. **[REV2]** (Revision 1 said "email/username"; the email is the sign-in identifier and the username is the display name.)
- **CON-002 — Platform** **[REV2]**: The system is used through a web browser and requires an internet connection; there is no offline mode. (This was an assumption buried in the ADRs; it is now a stated requirement.)

## 6. Business Rules (BR)

- **BR-001 — [REV3] Deleted.** The rule that a Reward requires a completed Task no longer applies, because Rewards have no Task. The ID is retained so existing references do not break.
- **BR-002 — Overdue status:** **[REV3]** A task that has not been marked as completed by the end of its target day (local Day, BR-005) has the status Overdue.
- **BR-003 — Pending status:** **[REV3]** A task is Pending when it has not been completed and its target day has not ended.
- **BR-004 — Completed status:** A task is Completed when the Student has marked it as completed.
- **BR-005 — Streak day boundary:** A day for streak calculation (and for Study Hours per Day) is defined from 00:00:00 to 23:59:59 in the Student's local timezone. **[REV2]** This rule covers **days only**, not months.
- **BR-006 — Overdue task date update:** **[REV3]** If an Overdue, not-completed task's target date is updated to a later day (today or in the future), its status automatically reverts to Pending.
- **BR-007 — League Time [REV2]:** The calendar month, the monthly Points reset, challenge deadlines and the leaderboard all use **UTC**. Only Days (BR-005) and the display of dates use the Student's local timezone.
- **BR-008 — Challenge wager [REV2]:** Each Student stakes the same wager (a whole number of at least 1). At acceptance, both Students must have available Points at least equal to the wager. **[REV3]** There is no maximum wager other than the available-Points requirement.
- **BR-009 — Staked Points [REV2]:** Points staked in an accepted challenge are held until it settles. They cannot be staked again, but they still count toward Total Points and rank.
- **BR-010 — Challenge lifecycle [REV2]:** The sender may cancel while the request is pending. The recipient may reject. A request not accepted by its deadline expires. After acceptance the Students cannot cancel; the challenge settles at its deadline. The deadline must fall within the current League Month, so every challenge settles before the monthly reset. If a participant deletes their account, the challenge is cancelled and both wagers are returned.
- **BR-011 — Challenge winner [REV2]:** The winner is the Student who earned more Points (from tasks and study) between acceptance and the deadline. The wager and challenge payouts are not counted as earned Points. The winner receives both wagers. If earned Points are equal, each Student's wager is returned.
- **BR-012 — Purchase [REV2, replaced REV3]:** **[REV3]** A Reward can be bought only if the Student has enough Coins for its cost. The cost used is the cost stored on the Reward at the moment of purchase. If the Student does not have enough Coins, the purchase is rejected and no balance changes.
- **BR-013 — One award per event [REV2, reworded REV3]:** Each completed Task awards Points and Coins at most once. **[REV3]** Each study payment is made once per pause or stop event; repeating the same request pays nothing more.
- **BR-014 — Task awards [REV3]:** Completing a Task awards a fixed 5 Points, and Coins by priority: High 30, Medium 20, Low 10. The award uses the Task's priority at the moment it is completed. A Student can change a Task's priority while the Task is Pending. A completed Task cannot be edited.
- **BR-015 — Study awards [REV3]:** Studying earns 20 Coins and 10 Points per hour, paid in proportion to the minutes studied. For each Day, Coins equal the Day's total study minutes divided by 3 and Points equal the Day's total study minutes divided by 6, each rounded down to a whole number. At each pause or stop, the Student receives the difference between those totals and what has already been paid for that Day. A session that crosses local midnight is split at midnight (Glossary 7).
- **BR-016 — Reward Store [REV3]:** Each Student creates their own Rewards. A Reward has a title (1–100 characters) and a Coin cost that is a whole number of at least 10, with no maximum. A Reward can be edited or deleted at any time; a change of cost applies only to future purchases. A Reward can be bought more than once and stays in the store after a purchase. No purchase history is shown to the Student. Rewards have no connection to Tasks.
- **BR-017 — Display name [REV3]:** A display name must be unique across Students (case-insensitive) and 3 to 20 characters long.
- **BR-018 — Challenge restrictions [REV3]:** A Student cannot challenge themselves. Only one open challenge (pending or accepted) can exist between the same two Students at a time.
- **BR-019 — Timer behaviour [REV3]:** A Student can have only one active Study Session at a time. A Study Session can be paused within the same Day but cannot be resumed after the Day ends (Glossary 9). A session keeps counting while the browser tab is in the background. If the session is interrupted (closed tab or power loss), time is counted up to the last heartbeat (about 1 minute apart), and the payment for that time is made the next time the Student opens the product.
- **BR-020 — Reminders [REV3]:** A reminder schedule is either one-off (a date and time) or daily (a time). Each has a message of 1 to 100 characters. A Student can have up to 10 schedules. Times are in the Student's local timezone. Reminders are sent to the Student's registered email address and are not tied to Tasks.
- **BR-021 — Streaks [REV4]:** The Student sets a minimum number of study minutes per Day, a whole number from 1 to 1440. A change applies from the day it is made and never re-judges earlier Days. A Day meets the streak when its total study minutes (BR-005, BR-015) are at least the minimum in force on that Day. The current streak is the number of consecutive Days that met it, ending today if today has met it and otherwise ending yesterday. Streaks earn no Coins or Points.
- **BR-022 — Task editing [REV4]:** A Student can change the priority of a Pending Task (BR-014) and the target date of any Task that is not completed (BR-006). A completed Task cannot be edited. The priority of an Overdue Task cannot be changed. No other Task field is editable.
- **BR-023 — Personal Wall Notes [REV5]:** Notes belong only to the signed-in Student and are not visible to other Students. Each Student may have up to 10 notes. Note text is trimmed and must contain 1–500 characters. A Student can create, view, edit and delete notes from the home dashboard. Notes are separate from Long-Term Goals, are not connected to Tasks, and earn no Points or Coins. Account deletion removes all of the Student's notes.

## 7. Acceptance Criteria (Given-When-Then)

| AC ID | Linked requirement | Acceptance criterion |
|---|---|---|
| **AC-001** | FR-001 | **Given** a Student has a pending task, **When** the Student marks it as completed, **Then** the task is Completed and cannot be un-completed. |
| **AC-002** | FR-002 | **[REV3]** **Given** a Student is creating a task, **When** the Student enters a title of 1–100 characters and a target date in the past, present, or future, **Then** the task is created with that date and no time of day. |
| **AC-003** | FR-003, BR-014 | **Given** a Student is assigning priority, **When** the Student selects high, medium, or low, **Then** that priority is assigned. **[REV3]** **Given** a Pending task, **When** the Student changes its priority, **Then** the new priority is saved; **Given** a completed task, **When** the Student tries to edit it, **Then** the edit is rejected. **[REV4]** **Given** an Overdue task, **When** the Student changes its priority, **Then** the change is rejected; **Given** a not-completed task, **When** the Student changes its target date, **Then** the new date is saved (BR-022). |
| **AC-004** | FR-004 | **Given** a Student starts a study session, **When** the timer runs, **Then** it measures the duration of that session. |
| **AC-005** | FR-005, BR-005 | **Given** a Student has defined a minimum daily study duration, **When** streaks are calculated, **Then** the threshold is evaluated over the Student's local day from 00:00:00 to 23:59:59. **[REV4]** **Given** a minimum of 0 or 1441, **Then** it is rejected; **Given** 1 or 1440, **Then** it is accepted. **Given** the Student changes the minimum today, **Then** earlier Days keep the minimum that applied to them. **Given** today has not yet met the minimum and yesterday did, **Then** the streak still counts yesterday's run. |
| **AC-006** | FR-006, BR-013, BR-014, BR-015 | **[REV3]** **Given** a Student completes a High, Medium or Low task, **When** the award is processed, **Then** the Student receives 5 Points and 30, 20 or 10 Coins respectively, exactly once, even if the request is repeated. **Given** a Student has studied 45 minutes in a Day, **When** the timer is paused or stopped, **Then** the Student has received 15 Coins and 7 Points for that Day in total, and a later pause in the same Day pays only the difference since the last payment. |
| **AC-007** | FR-007, NFR-004 | **[REV3]** **Given** the leaderboard is open, **When** any Student's Total Points change, **Then** the displayed ranking updates automatically within 5 seconds, it shows the top 10 Students plus the viewing Student's own row (rank, display name and Total Points only), and Students with equal Total Points share a rank. |
| **AC-008** | FR-008, BR-012, BR-016 | **[REV3]** **Given** a Reward in a Student's Reward Store, **When** the Student chooses to buy it, **Then** the system shows its title and cost and asks for confirmation. **Given** the Student cancels the confirmation, **Then** no balance changes. **Given** the Student confirms and has enough Coins, **Then** the cost is deducted and the Reward stays in the store. **Given** the Student's Coins are less than the cost, **Then** the purchase is rejected and no balance changes. **Given** a purchase confirmation that is submitted more than once as the same request, **Then** the cost is deducted only once. |
| **AC-009** | FR-009, BR-007 | **Given** a new League Month begins in UTC, **When** the reset runs, **Then** every Student's available Points are zero, Coins are unchanged, and no challenge is still holding staked Points. |
| **AC-010** | FR-010, BR-008 to BR-011 | **Given** Student A sends a wager of W to Student B, **When** B accepts and both have at least W available, **Then** W is held from each; **When** the deadline passes, **Then** the Student who earned more Points receives 2W, or each receives W back on a tie. |
| **AC-011** | FR-011 | **Given** a Student has defined a reminder schedule, **When** a reminder is due, **Then** an email is sent to the Student's registered address. |
| **AC-012** | FR-012, BR-002 to BR-004, BR-006 | **[REV3]** **Given** a task with a target date, **When** its status is displayed, **Then** it shows Completed, Pending or Overdue per the rules: it is still Pending at 23:59 on its target day and becomes Overdue after local midnight. **Given** an Overdue, not-completed task moved to a later day, **Then** it shows Pending. |
| **AC-013** | NFR-001 | **Given** a Student needs help, **When** they open the manual, **Then** instructions for using the system are shown. |
| **AC-014** | NFR-003 | **Given** a session has run 180 continuous minutes, **When** that point is reached, **Then** the system asks the Student to confirm, and stops the session at 180 minutes if no confirmation arrives within 5 minutes. |
| **AC-015** | CON-001 | **Given** a visitor without an account, **When** they try to use the product, **Then** they must create an account and sign in with email and password. |
| **AC-016** | FR-013, BR-016 | **[REV3]** **Given** a Student, **When** they create a Reward with a title of 1–100 characters and a Coin cost of 10 or more, **Then** it appears in their Reward Store and can be edited or deleted at any time. **Given** a cost of 9, **Then** the Reward is rejected; **Given** a cost of 10, **Then** it is accepted. **Given** a Reward's cost is changed, **Then** only later purchases use the new cost. |
| **AC-017** | FR-014 | **Given** a Student, **When** they save a Long-Term Goal, **Then** it is shown and earns no Points or Coins. |
| **AC-018** | CON-002 | **Given** no internet connection, **When** a Student opens the product, **Then** no offline functionality is expected. |
| **AC-019** | CON-001, BR-017 | **[REV3]** **Given** a Student is choosing a display name, **When** the name is 3 to 20 characters and not used by another Student (ignoring upper/lower case), **Then** it is accepted; **Given** a name that is shorter, longer or already used, **Then** it is rejected. |
| **AC-020** | FR-010, BR-018 | **[REV3]** **Given** a Student tries to challenge themselves, **Then** the request is rejected. **Given** an open challenge (pending or accepted) already exists between two Students, **When** either tries to send another to the other, **Then** it is rejected. |
| **AC-021** | FR-011, BR-020 | **[REV3]** **Given** a Student defines a one-off or daily reminder with a message of 1–100 characters, **Then** it is saved; **Given** the Student already has 10 schedules, **When** they try to add another, **Then** it is rejected. |
| **AC-022** | FR-004, BR-015, BR-019 | **[REV3]** **Given** a Student already has an active Study Session, **When** they start another, **Then** it is rejected. **Given** a Student studied 30 minutes before local midnight and 20 minutes after it in one session, **Then** the 30 minutes count toward the earlier Day's Study Hours and the 20 minutes toward the next Day's. **Given** a session is interrupted, **Then** time up to the last heartbeat is counted and paid the next time the Student opens the product. |
| **AC-023** | CON-001, §8 item 7 | **[REV4]** **Given** a Student who has forgotten their password, **When** they request recovery and follow the emailed link, **Then** they can set a new password and sign in with it; **Given** an expired or already used link, **Then** the new password is rejected. |
| **AC-024** | §8 item 7, BR-010 | **[REV4, extended REV5]** **Given** a Student deletes their account, **When** the deletion completes, **Then** their open challenges are cancelled and wagers returned, their personal data (email, display name, Tasks, study sessions, goals, Personal Wall Notes, Reward Store, reminders) is removed, their Points and Coins ledger rows remain without personal data, they no longer appear on the leaderboard, and they can no longer sign in. |
| **AC-025 [REV5]** | FR-015, BR-023 | **Given** a Student creates a note with 1–500 characters, **Then** the trimmed note is saved and visible only to that Student on the home dashboard. **Given** the Student edits or deletes one of their notes, **Then** only that note changes. **Given** text is empty or longer than 500 characters, or the Student already has 10 notes, **Then** the request is rejected without changing notes. **Given** two create requests arrive concurrently when fewer than 10 notes remain, **Then** no more than 10 notes are saved. |

## 8. Open Questions

**[REV3]** All open questions from Revision 2 were resolved by the team. None remain open in this PRD.

| # | Question (from Revision 2) | Resolution |
|---|---|---|
| 1 | Overlapping task times | Not applicable. Tasks have a day, not a time (Glossary 3). |
| 2 | Study-hours constant | 20 Coins per hour (BR-015). |
| 3 | Reward cost limits; maximum Points per Task | Reward cost is at least 10 Coins with no maximum (BR-016). Task Points are a fixed 5 (BR-014). |
| 4 | Complaints process and recovering lost study time | Out of scope (§12). |
| 5 | Study-hours-to-Points mapping | 10 Points per hour (BR-015). |
| 6 | Timer pauses, background tabs, sudden termination | BR-019. |
| 7 | Password recovery and account deletion | Deletion: personal data is removed and the Student is anonymised; the Points/Coins ledger is kept without personal data; open challenges are cancelled and wagers returned (BR-010). Password recovery uses the reset flow of the account service chosen in the architecture decisions. |
| 8 | Maximum wager | None other than available Points (BR-008). |
| 9 | Reminder schedules and volume | BR-020. |

Technology choices (programming language, framework, database access, test framework, authentication provider and email plan) are not requirements and are decided in the architecture decision records, not here.

## 9. Change log

### Revision 5 change log

| # | Change | Reason |
|---|---|---|
| 1 | FR-015, BR-023, AC-025; Glossary 22; AC-024 extended | The approved dashboard Personal Wall Notes feature needs explicit privacy, limits, CRUD and account-deletion requirements. |

### Revision 4 change log

| # | Change | Reason |
|---|---|---|
| 1 | BR-021 streak rules; AC-005 extended | FR-005 left the minimum's bounds, what a streak is and the effect of changing the minimum undefined (Stage 2 review). |
| 2 | BR-022 Task editing; FR-003 and AC-003 extended | BR-006 and AC-012 rely on changing a Task's date, but no requirement allowed it; the Overdue priority case was open. |
| 3 | AC-023 password recovery, AC-024 account deletion | Open Question 7 was resolved in §8 but had no acceptance criterion, so no slice could be tested against it. |

### Revision 3 change log

| # | Change | Replaces (Revision 2) | Reason |
|---|---|---|---|
| 1 | Task target is a date only (Glossary 3, FR-002, BR-002, BR-003, BR-006, AC-002, AC-012) | Target date and time | Team decision: tasks are separated by day, not by time. |
| 2 | Fixed 5 Points per Task; Coins by priority 30/20/10 (BR-014, Glossary 13) | Student-defined Points up to a maximum; no Coin amounts | Team decision (Decision 1). |
| 3 | A Pending Task's priority can be changed; a completed Task cannot be edited (BR-014, AC-003) | Not stated | Team decision (Decision 1). |
| 4 | Study rate 20 Coins and 10 Points per hour, paid proportionally at each pause or stop, rounded down (BR-015, Glossary 7, AC-006, AC-022) | Undefined constant and mapping | Team decision (Decision 2). |
| 5 | Sessions are split at local midnight (Glossary 7, BR-015, AC-022) | Not stated | Team decision (Decision 2). |
| 6 | Reward Store: Rewards are the Student's own items with no Task link, repeatable, cost at least 10 with no maximum, no purchase history shown (Glossary 17, 18, 21, FR-013, BR-016, AC-016) | Rewards with one associated Task, redeemable once | Team decision (Decision 3). |
| 7 | BR-001 deleted; BR-012 replaced; FR-008 and AC-008 rewritten with a confirmation step and single charge for a repeated request | Task prerequisite and single redemption | Follows from change 6; confirmation step agreed after discussion. |
| 8 | BR-013 reworded for study payments | "Each Study Day awards at most once" | Follows from change 4. |
| 9 | Leaderboard shows top 10 plus the viewer's own row (FR-007, AC-007) | No row limit stated | Team decision. |
| 10 | BR-017 display name unique, 3–20 characters (AC-019) | Not stated | Team decision (Decision 4). |
| 11 | BR-018 challenge restrictions; no maximum wager (BR-008) (AC-020) | OQ 8 | Team decision (Decision 4). |
| 12 | BR-019 timer behaviour (AC-022) | OQ 6 | Team decision (Decision 4). |
| 13 | BR-020 reminders (AC-021) | OQ 9 | Team decision (Decision 4). |
| 14 | All open questions closed (§8); out-of-scope items listed (§12) | OQ 1–9 | Instructor's review required open questions to be fixed before implementation. |

### Revision 2 change log (carried over)

| # | Change | Reason |
|---|---|---|
| 1 | Coins have no cap (Glossary 16) | Glossary contradicted FR-006/AC-006 and the ADRs. |
| 2 | Points may be staked; Total Points includes staked Points | "Never spent" contradicted challenge wagers; without this, accepting a challenge would drop a Student's rank. |
| 3 | FR-010 rewritten, BR-008 to BR-011 added | The ADRs relied on challenge wording that was not in the PRD; AC-010 said rules were unspecified. |
| 4 | BR-007 League Time (UTC) | Per-user month resets made the shared leaderboard unfair and left challenge deadlines without a timezone. |
| 5 | BR-005 limited to days | ADR-003 had applied it to months and task status. |
| 6 | CON-002 added | The web-only/no-offline assumption drove ADR-001, 004 and 005 but was never a requirement. |
| 7 | FR-013, FR-014 added; BR-012, BR-013 added | Rewards and Long-Term Goals existed in the Glossary with no requirement; redemption and award rules needed to be testable. |
| 8 | FR-011 and NFR-002 merged | Identical text. |
| 9 | CON-001 clarified (email sign-in, display name) | "email/username" was ambiguous and could rule out most managed providers. |
| 10 | All ACs in Given-When-Then; AC-016 to 018 added | AC-006 to 015 were not testable as written. |
| 11 | "Student" is the canonical term | FRs and ADRs already used it. |
| 12 | NFR-004 measurement point clarified | The ADRs listed it as undefined. |

## 10. Step 10 decisions (carried over)

Findings 1–5, 7, 9, 11–14 accepted as in Revision 1. Finding 8 rejected (NFR-001 unchanged). Finding 10 rejected (NFR-004 unchanged, apart from the clarification above). **Finding 6 is reopened** by Revision 2 (see FR-010).

## 11. Scope discipline

- No implementation technologies or architecture are specified here (CON-002 states only that the product is used through a browser).
- Items listed as out of scope in §12 are not to be built or inferred.

## 12. Out of scope **[REV3]**

- A process for reviewing complaints and recovering lost study time, and any manual correction of study time.
- Showing a purchase history to the Student.
- Reminders tied to Tasks (listed as possible future work).
