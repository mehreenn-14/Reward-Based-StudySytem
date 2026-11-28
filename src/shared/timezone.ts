import { ValidationError } from './errors.js';

const HOUR_MS = 3_600_000;
const MAX_LOCAL_DAY_HOURS = 36;

/**
 * Validates that a string is a recognized IANA timezone name using built-in Intl.
 */
export function assertValidTimezone(timeZone: string): string {
  const trimmed = timeZone.trim();
  if (trimmed.length === 0) {
    throw new ValidationError('Timezone must not be empty');
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return trimmed;
  } catch {
    throw new ValidationError(`Invalid IANA timezone: "${timeZone}"`);
  }
}

/**
 * Computes the local calendar date (YYYY-MM-DD) for an instant in an IANA timezone (BR-005, ADR-003).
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
 * Finds the exact UTC instant of the next local midnight (first millisecond of the next local Day)
 * after `instant` in `timeZone`, handling non-DST and DST transitions accurately without external libs.
 */
export function nextLocalMidnight(instant: Date, timeZone: string): Date {
  const startMs = instant.getTime();
  const startLocalDate = formatLocalDate(instant, timeZone);

  let low = startMs;
  let high: number | null = null;

  for (let h = 1; h <= MAX_LOCAL_DAY_HOURS; h += 1) {
    const candidateMs = startMs + h * HOUR_MS;
    if (formatLocalDate(new Date(candidateMs), timeZone) !== startLocalDate) {
      high = candidateMs;
      low = startMs + (h - 1) * HOUR_MS;
      break;
    }
  }

  if (high === null) {
    throw new Error(`Failed to locate next local midnight for timezone "${timeZone}"`);
  }

  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (formatLocalDate(new Date(mid), timeZone) === startLocalDate) {
      low = mid;
    } else {
      high = mid;
    }
  }

  return new Date(high);
}
