/**
 * Pure Task status derivation and calendar-date helpers (FR-002, BR-002, BR-003, BR-006, ADR-003).
 * No stored status column: status is always derived from is_completed, target_date, and local today.
 */

export const TASK_PRIORITIES = ['HIGH', 'MEDIUM', 'LOW'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export type TaskStatus = 'Completed' | 'Pending' | 'Overdue';

const CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isTaskPriority(value: unknown): value is TaskPriority {
  return typeof value === 'string' && (TASK_PRIORITIES as readonly string[]).includes(value);
}

/**
 * Validates a strict date-only YYYY-MM-DD calendar date (no time of day, real calendar day).
 */
export function isValidCalendarDate(value: string): boolean {
  const match = CALENDAR_DATE_PATTERN.exec(value);
  if (!match) {
    return false;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }

  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

/**
 * Computes the local calendar date (YYYY-MM-DD) for an instant in an IANA timezone (ADR-003).
 */
export function formatLocalDate(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);

  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;

  if (!year || !month || !day) {
    throw new Error(`Failed to compute local date for timezone "${timeZone}"`);
  }

  return `${year}-${month}-${day}`;
}

/**
 * Pure status derivation (ADR-003, ASR 6: Option B):
 * - Completed if is_completed is true
 * - Pending if not completed and target_date >= localToday
 * - Overdue if not completed and target_date < localToday
 */
export function deriveTaskStatus(
  isCompleted: boolean,
  targetDate: string,
  localToday: string,
): TaskStatus {
  if (isCompleted) {
    return 'Completed';
  }
  return targetDate >= localToday ? 'Pending' : 'Overdue';
}
