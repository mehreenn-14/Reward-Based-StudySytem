import type { Tx } from '../shared/types.js';

/**
 * Public boundary for ReminderService (ADR-001, ADR-003, ADR-005).
 * Expanded in S13; S1 uses rescheduleForTimezoneChange inside the timezone-change transaction.
 * recordAlert is used by any service (except EconomyService) to report operator alerts
 * without writing to system_alerts directly (AGENTS.md §4).
 */
export interface ReminderService {
  rescheduleForTimezoneChange(tx: Tx, userId: string, newTimezone: string): Promise<void>;

  /**
   * Records an operator alert in system_alerts (AGENTS.md §4).
   * Any service except EconomyService may call this — never insert into system_alerts directly.
   * category: short machine-readable label (e.g. 'FINALIZE_TIMED_OUT_FAILED')
   * detail: human-readable explanation for the operator
   */
  recordAlert(category: string, detail: string): Promise<void>;
}
