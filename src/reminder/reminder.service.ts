import type { TransactionManager } from '../data-access/tx.js';
import type { Clock } from '../shared/clock.js';
import { DOMAIN_CONFIG } from '../shared/config.js';
import { ValidationError } from '../shared/errors.js';
import type { Tx } from '../shared/types.js';
import { EmailSendError, type EmailService } from './email.interface.js';
import { ReminderLimitReachedError, ReminderNotFoundError } from './reminder.errors.js';
import type {
  CreateReminderScheduleInput,
  ProcessRemindersResult,
  ReminderFailureNotice,
  ReminderKind,
  ReminderSchedule,
  ReminderService,
  SystemAlert,
} from './reminder.interface.js';
import type {
  ClaimedReminderRecord,
  ReminderRepository,
  ReminderScheduleRecord,
  SystemAlertRecord,
} from './reminder.repository.js';
import {
  buildReminderIdempotencyKey,
  computeNextDailyOccurrence,
  isValidLocalDate,
  isValidLocalTime,
  resolveLocalDateTimeToUtc,
} from './reminder.time.js';

export interface ReminderServiceDependencies {
  txManager: TransactionManager;
  reminderRepository: ReminderRepository;
  emailService: EmailService;
  clock: Clock;
}

const VALID_KINDS = new Set<string>(['ONE_OFF', 'DAILY']);
const MAX_STORED_ERROR_LENGTH = 500;

function isValidIanaTimezone(timezone: string): boolean {
  if (typeof timezone !== 'string' || timezone.trim().length === 0) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

function toScheduleDto(
  record: ReminderScheduleRecord,
  overrideNextDueAt?: Date | null,
): ReminderSchedule {
  const nextDue = overrideNextDueAt !== undefined ? overrideNextDueAt : record.nextDueAt;
  return {
    id: record.id,
    kind: record.kind,
    localDate: record.localDate,
    localTime: record.localTime,
    timezone: record.timezone,
    message: record.message,
    active: record.active,
    nextDueAt: nextDue ? nextDue.toISOString() : null,
    createdAt: record.createdAt.toISOString(),
  };
}

function toAlertDto(record: SystemAlertRecord): SystemAlert {
  return {
    id: record.id,
    kind: record.kind,
    detail: record.detail,
    createdAt: record.createdAt.toISOString(),
  };
}

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : 'Email delivery failed';
  const trimmed = raw.trim() || 'Email delivery failed';
  return trimmed.length > MAX_STORED_ERROR_LENGTH
    ? `${trimmed.slice(0, MAX_STORED_ERROR_LENGTH - 3)}...`
    : trimmed;
}

/**
 * ReminderService (FR-011, BR-020, AC-011, AC-021, ADR-001, ADR-003, ADR-005).
 * Owns reminder_schedules, scheduled_reminders, and system_alerts exclusively.
 * Only ReminderService calls EmailService, and strictly outside any DB transaction.
 */
export class PgReminderService implements ReminderService {
  private readonly txManager: TransactionManager;
  private readonly reminderRepository: ReminderRepository;
  private readonly emailService: EmailService;
  private readonly clock: Clock;

  constructor(deps: ReminderServiceDependencies) {
    this.txManager = deps.txManager;
    this.reminderRepository = deps.reminderRepository;
    this.emailService = deps.emailService;
    this.clock = deps.clock;
  }

  async createSchedule(
    userId: string,
    userTimezone: string,
    userEmail: string | null,
    input: CreateReminderScheduleInput,
  ): Promise<ReminderSchedule> {
    if (!VALID_KINDS.has(input.kind)) {
      throw new ValidationError('Reminder kind must be ONE_OFF or DAILY');
    }
    const kind: ReminderKind = input.kind;

    const trimmedEmail = userEmail?.trim() ?? '';
    if (trimmedEmail.length === 0) {
      throw new ValidationError('A registered email address is required to schedule reminders');
    }

    const trimmedTimezone = userTimezone.trim();
    if (!isValidIanaTimezone(trimmedTimezone)) {
      throw new ValidationError('Invalid IANA timezone');
    }

    const trimmedMessage = input.message.trim();
    if (
      trimmedMessage.length < DOMAIN_CONFIG.REMINDER_MESSAGE_MIN_LENGTH ||
      trimmedMessage.length > DOMAIN_CONFIG.REMINDER_MESSAGE_MAX_LENGTH
    ) {
      throw new ValidationError(
        `Reminder message must be between ${DOMAIN_CONFIG.REMINDER_MESSAGE_MIN_LENGTH} and ${DOMAIN_CONFIG.REMINDER_MESSAGE_MAX_LENGTH} characters`,
      );
    }

    const trimmedTime = input.localTime.trim();
    if (!isValidLocalTime(trimmedTime)) {
      throw new ValidationError('localTime must be a valid 24-hour time in HH:MM format');
    }

    const now = this.clock.now();
    let localDate: string | null = null;
    let firstDueAt: Date;

    if (kind === 'ONE_OFF') {
      if (typeof input.localDate !== 'string' || !isValidLocalDate(input.localDate.trim())) {
        throw new ValidationError('localDate is required for ONE_OFF reminders in YYYY-MM-DD format');
      }
      localDate = input.localDate.trim();
      firstDueAt = resolveLocalDateTimeToUtc(localDate, trimmedTime, trimmedTimezone);
      if (firstDueAt.getTime() <= now.getTime()) {
        throw new ValidationError('One-off reminder date and time must be in the future');
      }
    } else {
      if (input.localDate !== undefined && input.localDate !== null) {
        throw new ValidationError('localDate is not allowed for DAILY reminders');
      }
      firstDueAt = computeNextDailyOccurrence(trimmedTime, trimmedTimezone, now);
    }

    return this.txManager.run(async (tx) => {
      await this.reminderRepository.lockUserForScheduleCreate(tx, userId);
      const count = await this.reminderRepository.countSchedulesByUser(tx, userId);
      if (count >= DOMAIN_CONFIG.REMINDER_MAX_SCHEDULES_PER_STUDENT) {
        throw new ReminderLimitReachedError();
      }

      const schedule = await this.reminderRepository.insertSchedule(tx, {
        userId,
        kind,
        localDate,
        localTime: trimmedTime,
        timezone: trimmedTimezone,
        recipientEmail: trimmedEmail,
        message: trimmedMessage,
        createdAt: now,
      });

      await this.reminderRepository.insertScheduledReminderIfAbsent(tx, {
        userId,
        scheduleId: schedule.id,
        dueAt: firstDueAt,
        nextAttemptAt: firstDueAt,
        idempotencyKey: buildReminderIdempotencyKey(schedule.id, firstDueAt),
        createdAt: now,
      });

      return toScheduleDto(schedule, firstDueAt);
    });
  }

  async listSchedules(userId: string): Promise<ReminderSchedule[]> {
    const records = await this.reminderRepository.listSchedulesByUser(userId);
    return records.map((r) => toScheduleDto(r));
  }

  async deleteSchedule(userId: string, scheduleId: string): Promise<void> {
    const deleted = await this.txManager.run((tx) =>
      this.reminderRepository.deleteScheduleByOwner(tx, userId, scheduleId),
    );
    if (!deleted) {
      throw new ReminderNotFoundError();
    }
  }

  async consumeFailureNotices(userId: string): Promise<ReminderFailureNotice[]> {
    const now = this.clock.now();
    const notices = await this.txManager.run((tx) =>
      this.reminderRepository.consumeUnnotifiedFailures(tx, userId, now),
    );
    return notices.map((n) => ({
      id: n.id,
      scheduleId: n.scheduleId,
      message: n.message,
      dueAt: n.dueAt.toISOString(),
      lastError: n.lastError,
    }));
  }

  /**
   * Runs inside UserService's timezone-change transaction (ADR-001, ADR-003, ADR-005).
   * Updates all of the Student's schedules to the new timezone and recalculates the next
   * unsent SCHEDULED row for each active schedule.
   */
  async rescheduleForTimezoneChange(tx: Tx, userId: string, newTimezone: string): Promise<void> {
    const trimmedTimezone = newTimezone.trim();
    if (!isValidIanaTimezone(trimmedTimezone)) {
      throw new ValidationError('Invalid IANA timezone');
    }

    const now = this.clock.now();
    const schedules = await this.reminderRepository.updateUserSchedulesTimezone(
      tx,
      userId,
      trimmedTimezone,
    );

    for (const schedule of schedules) {
      if (!schedule.active) {
        continue;
      }

      const scheduledRows = await this.reminderRepository.findScheduledRowsForScheduleForUpdate(
        tx,
        schedule.id,
      );
      if (scheduledRows.length === 0) {
        continue;
      }

      const targetRow = scheduledRows[0]!;
      let nextDueAt: Date;

      if (schedule.kind === 'DAILY') {
        nextDueAt = computeNextDailyOccurrence(schedule.localTime, trimmedTimezone, now);
      } else {
        if (!schedule.localDate) {
          continue;
        }
        nextDueAt = resolveLocalDateTimeToUtc(
          schedule.localDate,
          schedule.localTime,
          trimmedTimezone,
        );
      }

      let idempotencyKey = buildReminderIdempotencyKey(schedule.id, nextDueAt);
      if (schedule.kind === 'DAILY') {
        // Avoid colliding with a historical row (e.g., already SENT at the exact same UTC instant).
        while (
          await this.reminderRepository.existsByIdempotencyKeyExcluding(
            tx,
            idempotencyKey,
            targetRow.id,
          )
        ) {
          nextDueAt = computeNextDailyOccurrence(schedule.localTime, trimmedTimezone, nextDueAt);
          idempotencyKey = buildReminderIdempotencyKey(schedule.id, nextDueAt);
        }
      }

      await this.reminderRepository.updateScheduledRowTiming(
        tx,
        targetRow.id,
        nextDueAt,
        nextDueAt,
        idempotencyKey,
      );
    }
  }

  /**
   * Startup sweep (ADR-005): inserts the next occurrence for every active DAILY schedule
   * that currently has no SCHEDULED or SENDING row. Idempotent on idempotency_key.
   */
  async runStartupSweep(): Promise<number> {
    const now = this.clock.now();
    return this.txManager.run(async (tx) => {
      const missing = await this.reminderRepository.findActiveDailySchedulesMissingOpenRow(tx);
      let insertedCount = 0;

      for (const schedule of missing) {
        const nextDueAt = computeNextDailyOccurrence(schedule.localTime, schedule.timezone, now);
        const inserted = await this.reminderRepository.insertScheduledReminderIfAbsent(tx, {
          userId: schedule.userId,
          scheduleId: schedule.id,
          dueAt: nextDueAt,
          nextAttemptAt: nextDueAt,
          idempotencyKey: buildReminderIdempotencyKey(schedule.id, nextDueAt),
          createdAt: now,
        });
        if (inserted) {
          insertedCount += 1;
        }
      }

      return insertedCount;
    });
  }

  /**
   * Reaper (ADR-005): returns rows whose SENDING lease has expired to SCHEDULED.
   */
  async reapExpiredLeases(): Promise<number> {
    const now = this.clock.now();
    return this.txManager.run((tx) => this.reminderRepository.reapExpiredLeases(tx, now));
  }

  /**
   * Claim-and-lease processing step (ADR-001, ADR-005):
   * 1. Short transaction: claim due rows with FOR UPDATE SKIP LOCKED; expire rows > 1 hour late;
   *    mark remaining rows SENDING with a 2-minute lease; commit.
   * 2. Strictly outside any DB transaction: call EmailService.send with idempotencyKey.
   * 3. Short transaction per row: mark SENT, schedule retry (1/5/30 min), or mark FAILED_PERMANENT
   *    (+ insert next daily occurrence + write system_alerts row on permanent failure).
   */
  async processDueReminders(
    batchSize: number = DOMAIN_CONFIG.REMINDER_WORKER_BATCH_SIZE,
  ): Promise<ProcessRemindersResult> {
    const claimNow = this.clock.now();
    const lateToleranceMs = DOMAIN_CONFIG.REMINDER_LATE_TOLERANCE_MINUTES * 60_000;
    const leaseExpiresAt = new Date(
      claimNow.getTime() + DOMAIN_CONFIG.REMINDER_LEASE_MINUTES * 60_000,
    );

    // Step 1: short transaction to claim due rows (and expire rows > 1 hour past due_at).
    const { toSend, expiredCount } = await this.txManager.run(async (tx) => {
      const candidates = await this.reminderRepository.selectDueScheduledForUpdate(
        tx,
        claimNow,
        batchSize,
      );

      const expired: ClaimedReminderRecord[] = [];
      const claimable: ClaimedReminderRecord[] = [];

      for (const row of candidates) {
        if (claimNow.getTime() - row.dueAt.getTime() > lateToleranceMs) {
          expired.push(row);
        } else {
          claimable.push(row);
        }
      }

      for (const row of expired) {
        const updated = await this.reminderRepository.markExpired(tx, row.id);
        if (updated) {
          await this.finalizeScheduleAfterTerminalRow(tx, row, claimNow);
        }
      }

      await this.reminderRepository.markSending(
        tx,
        claimable.map((r) => r.id),
        leaseExpiresAt,
      );

      return { toSend: claimable, expiredCount: expired.length };
    });

    let sent = 0;
    let retried = 0;
    let failedPermanent = 0;

    // Step 2 & 3: send each claimed reminder strictly OUTSIDE any DB transaction,
    // then record the outcome in its own short transaction.
    for (const item of toSend) {
      let sendError: unknown = null;
      try {
        await this.emailService.send({
          to: item.recipientEmail,
          subject: 'Study Platform Reminder',
          text: item.message,
          idempotencyKey: item.idempotencyKey,
        });
      } catch (err) {
        sendError = err;
      }

      const finishNow = this.clock.now();

      if (sendError === null) {
        const recorded = await this.txManager.run(async (tx) => {
          const updated = await this.reminderRepository.markSent(tx, item.id);
          if (updated) {
            await this.finalizeScheduleAfterTerminalRow(tx, item, finishNow);
          }
          return updated;
        });
        if (recorded) {
          sent += 1;
        }
      } else {
        const isPermanent = sendError instanceof EmailSendError && sendError.permanent;
        const errorText = sanitizeErrorMessage(sendError);
        const nextAttemptCount = item.attempts + 1;
        const backoffMinutes = DOMAIN_CONFIG.REMINDER_RETRY_BACKOFF_MINUTES[item.attempts];
        const shouldFailPermanently = isPermanent || backoffMinutes === undefined;

        if (shouldFailPermanently) {
          const recorded = await this.txManager.run(async (tx) => {
            const updated = await this.reminderRepository.markFailedPermanent(
              tx,
              item.id,
              nextAttemptCount,
              errorText,
            );
            if (updated) {
              await this.finalizeScheduleAfterTerminalRow(tx, item, finishNow);
              await this.recordAlert(
                'REMINDER_FAILED_PERMANENT',
                {
                  reminderId: item.id,
                  scheduleId: item.scheduleId,
                  userId: item.userId,
                  attempts: nextAttemptCount,
                  permanentProviderError: isPermanent,
                  error: errorText,
                },
                tx,
              );
            }
            return updated;
          });
          if (recorded) {
            failedPermanent += 1;
          }
        } else {
          const nextAttemptAt = new Date(finishNow.getTime() + backoffMinutes * 60_000);
          const recorded = await this.txManager.run((tx) =>
            this.reminderRepository.markRetryScheduled(
              tx,
              item.id,
              nextAttemptCount,
              nextAttemptAt,
              errorText,
            ),
          );
          if (recorded) {
            retried += 1;
          }
        }
      }
    }

    return {
      claimed: toSend.length,
      expired: expiredCount,
      sent,
      retried,
      failedPermanent,
    };
  }

  /**
   * Public operator alert writer (ADR-001, ADR-005).
   * Other services (except EconomyService) and workers report alerts exclusively via this method.
   */
  async recordAlert(
    kind: string,
    detail: string | Record<string, unknown>,
    tx?: Tx,
  ): Promise<SystemAlert> {
    const trimmedKind = kind.trim();
    if (trimmedKind.length === 0) {
      throw new ValidationError('Alert kind must be non-empty');
    }
    const serializedDetail = typeof detail === 'string' ? detail : JSON.stringify(detail);
    const now = this.clock.now();
    const record = await this.reminderRepository.insertAlert(
      tx ?? null,
      trimmedKind,
      serializedDetail,
      now,
    );
    return toAlertDto(record);
  }

  async listAlerts(limit = 50): Promise<SystemAlert[]> {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const records = await this.reminderRepository.listAlerts(safeLimit);
    return records.map(toAlertDto);
  }

  /**
   * Operator requeue (ADR-005): resets attempts and state to SCHEDULED for a FAILED_PERMANENT
   * or EXPIRED row so the worker attempts delivery again.
   */
  async requeueReminder(reminderId: string): Promise<boolean> {
    const now = this.clock.now();
    return this.txManager.run((tx) =>
      this.reminderRepository.requeueReminder(tx, reminderId, now),
    );
  }

  /**
   * Removes all reminder schedules (including recipient_email copies) and queued reminders
   * belonging to the Student inside UserService's account-deletion transaction (AC-024, ADR-001, ADR-005).
   */
  async deleteAllForUser(tx: Tx, userId: string): Promise<void> {
    await this.reminderRepository.lockUserForScheduleCreate(tx, userId);
    await this.reminderRepository.deleteAllByUserId(tx, userId);
  }

  private async finalizeScheduleAfterTerminalRow(
    tx: Tx,
    row: ClaimedReminderRecord,
    now: Date,
  ): Promise<void> {
    if (row.scheduleKind === 'ONE_OFF') {
      await this.reminderRepository.deactivateSchedule(tx, row.scheduleId);
      return;
    }

    if (!row.scheduleActive) {
      return;
    }

    const anchor = new Date(Math.max(row.dueAt.getTime(), now.getTime()));
    const nextDueAt = computeNextDailyOccurrence(row.localTime, row.timezone, anchor);

    await this.reminderRepository.insertScheduledReminderIfAbsent(tx, {
      userId: row.userId,
      scheduleId: row.scheduleId,
      dueAt: nextDueAt,
      nextAttemptAt: nextDueAt,
      idempotencyKey: buildReminderIdempotencyKey(row.scheduleId, nextDueAt),
      createdAt: now,
    });
  }
}
