import type { Tx } from '../shared/types.js';

/**
 * Public boundary for ReminderService (ADR-001, ADR-003, ADR-005).
 * Expanded in S13; S1 uses rescheduleForTimezoneChange inside the timezone-change transaction.
 */
export interface ReminderService {
  rescheduleForTimezoneChange(tx: Tx, userId: string, newTimezone: string): Promise<void>;
}
