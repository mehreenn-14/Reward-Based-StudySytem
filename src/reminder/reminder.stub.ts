import type { Tx } from '../shared/types.js';
import type { ReminderService } from './reminder.interface.js';

/**
 * No-op ReminderService hook until S13 implements email reminders (ADR-003, ADR-005).
 * recordAlert logs to console so operator alerts surface during development
 * without requiring a system_alerts table (created in S13).
 */
export class NoopReminderService implements ReminderService {
  async rescheduleForTimezoneChange(
    _tx: Tx,
    _userId: string,
    _newTimezone: string,
  ): Promise<void> {
    // No-op until S13
  }

  async recordAlert(category: string, detail: string): Promise<void> {
    // TODO(S13): write to system_alerts table when ReminderService is fully implemented
    console.error(`[OPERATOR ALERT] ${category}: ${detail}`);
  }
}
