import type { Tx } from '../shared/types.js';
import type { ReminderService } from './reminder.interface.js';

/**
 * No-op ReminderService hook until S13 implements email reminders (ADR-003, ADR-005).
 */
export class NoopReminderService implements ReminderService {
  async rescheduleForTimezoneChange(
    _tx: Tx,
    _userId: string,
    _newTimezone: string,
  ): Promise<void> {
    // No-op until S13
  }
}
