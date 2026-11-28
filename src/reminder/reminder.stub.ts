import type { Tx } from '../shared/types.js';
import type {
  CreateReminderScheduleInput,
  ProcessRemindersResult,
  ReminderFailureNotice,
  ReminderSchedule,
  ReminderService,
  SystemAlert,
} from './reminder.interface.js';

/**
 * No-op ReminderService hook until S13 implements email reminders (ADR-003, ADR-005).
 * recordAlert logs to console so operator alerts surface during development
 * without requiring a system_alerts table (created in S13).
 */
export class NoopReminderService implements ReminderService {
  async createSchedule(
    _userId: string,
    _userTimezone: string,
    _userEmail: string | null,
    _input: CreateReminderScheduleInput,
  ): Promise<ReminderSchedule> {
    throw new Error('NoopReminderService does not support createSchedule');
  }

  async listSchedules(_userId: string): Promise<ReminderSchedule[]> {
    return [];
  }

  async deleteSchedule(_userId: string, _scheduleId: string): Promise<void> {
    // No-op
  }

  async consumeFailureNotices(_userId: string): Promise<ReminderFailureNotice[]> {
    return [];
  }

  async rescheduleForTimezoneChange(
    _tx: Tx,
    _userId: string,
    _newTimezone: string,
  ): Promise<void> {
    // No-op
  }

  async runStartupSweep(): Promise<number> {
    return 0;
  }

  async reapExpiredLeases(): Promise<number> {
    return 0;
  }

  async processDueReminders(_batchSize?: number): Promise<ProcessRemindersResult> {
    return { claimed: 0, expired: 0, sent: 0, retried: 0, failedPermanent: 0 };
  }

  async recordAlert(
    kind: string,
    detail: string | Record<string, unknown>,
    _tx?: Tx,
  ): Promise<SystemAlert> {
    const serialized = typeof detail === 'string' ? detail : JSON.stringify(detail);
    console.warn(`[SystemAlert:noop] kind=${kind} detail=${serialized}`);
    return {
      id: '00000000-0000-0000-0000-000000000000',
      kind,
      detail: serialized,
      createdAt: new Date().toISOString(),
    };
  }

  async listAlerts(_limit?: number): Promise<SystemAlert[]> {
    return [];
  }

  async requeueReminder(_reminderId: string): Promise<boolean> {
    return false;
  }

  async recordAlert(category: string, detail: string): Promise<void> {
    // TODO(S13): write to system_alerts table when ReminderService is fully implemented
    console.error(`[OPERATOR ALERT] ${category}: ${detail}`);
  }
}
