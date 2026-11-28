import type { Tx } from '../shared/types.js';

export type ReminderKind = 'ONE_OFF' | 'DAILY';

export type ReminderState =
  | 'SCHEDULED'
  | 'SENDING'
  | 'SENT'
  | 'EXPIRED'
  | 'FAILED_PERMANENT';

export interface ReminderSchedule {
  id: string;
  kind: ReminderKind;
  localDate: string | null;
  localTime: string;
  timezone: string;
  message: string;
  active: boolean;
  nextDueAt: string | null;
  createdAt: string;
}

export interface CreateReminderScheduleInput {
  kind: ReminderKind;
  localDate?: string | null;
  localTime: string;
  message: string;
}

export interface ReminderFailureNotice {
  id: string;
  scheduleId: string;
  message: string;
  dueAt: string;
  lastError: string | null;
}

export interface SystemAlert {
  id: string;
  kind: string;
  detail: string;
  createdAt: string;
}

export interface ProcessRemindersResult {
  claimed: number;
  expired: number;
  sent: number;
  retried: number;
  failedPermanent: number;
}

/**
 * Public boundary for ReminderService (ADR-001, ADR-003, ADR-005).
 * Expanded in S13; S1 uses rescheduleForTimezoneChange inside the timezone-change transaction.
 * recordAlert is used by any service (except EconomyService) to report operator alerts
 * without writing to system_alerts directly (AGENTS.md §4).
 */
export interface ReminderService {
  createSchedule(
    userId: string,
    userTimezone: string,
    userEmail: string | null,
    input: CreateReminderScheduleInput,
  ): Promise<ReminderSchedule>;

  listSchedules(userId: string): Promise<ReminderSchedule[]>;

  deleteSchedule(userId: string, scheduleId: string): Promise<void>;

  consumeFailureNotices(userId: string): Promise<ReminderFailureNotice[]>;

  rescheduleForTimezoneChange(tx: Tx, userId: string, newTimezone: string): Promise<void>;

  deleteAllForUser(tx: Tx, userId: string): Promise<void>;

  runStartupSweep(): Promise<number>;

  reapExpiredLeases(): Promise<number>;

  processDueReminders(batchSize?: number): Promise<ProcessRemindersResult>;

  recordAlert(kind: string, detail: string | Record<string, unknown>, tx?: Tx): Promise<SystemAlert>;

  listAlerts(limit?: number): Promise<SystemAlert[]>;

  requeueReminder(reminderId: string): Promise<boolean>;
}
