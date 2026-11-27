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
 * Lightweight no-op ReminderService stub used by non-S13 unit/integration tests
 * that do not exercise reminders directly. Logs recordAlert calls per plan.md §7.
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
}
