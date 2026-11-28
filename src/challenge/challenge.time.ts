import { DOMAIN_CONFIG } from '../shared/config.js';
import { ValidationError } from '../shared/errors.js';

export type ChallengeState =
  | 'PENDING'
  | 'ACCEPTED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'CANCELLED'
  | 'RESOLVED';

const ISO_WITH_TIMEZONE_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Computes the exact start (00:00:00.000Z) of the next UTC calendar month (BR-007).
 * December rolls cleanly to January of the next year.
 */
export function startOfNextUtcMonth(instant: Date): Date {
  const year = instant.getUTCFullYear();
  const month = instant.getUTCMonth(); // 0-indexed (0 = Jan, 11 = Dec)
  return new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0));
}

/**
 * Validates challenge wager (BR-008):
 * Whole JSON number >= 1 and <= PostgreSQL 32-bit INTEGER max (2,147,483,647).
 */
export function validateChallengeWager(raw: unknown): number {
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw < DOMAIN_CONFIG.CHALLENGE_MIN_WAGER ||
    raw > DOMAIN_CONFIG.CHALLENGE_MAX_WAGER
  ) {
    throw new ValidationError(
      `wager must be a whole number between ${DOMAIN_CONFIG.CHALLENGE_MIN_WAGER} and ${DOMAIN_CONFIG.CHALLENGE_MAX_WAGER}`,
    );
  }
  return raw;
}

/**
 * Parses and validates an ISO 8601 deadline string with an explicit UTC Z or offset,
 * and enforces strictly: now < deadline < startOfNextUtcMonth(now) (BR-007, BR-010).
 */
export function validateChallengeDeadline(raw: unknown, now: Date): Date {
  if (typeof raw !== 'string' || !ISO_WITH_TIMEZONE_RE.test(raw.trim())) {
    throw new ValidationError('deadline must be an ISO 8601 timestamp with Z or timezone offset');
  }

  const parsed = new Date(raw.trim());
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError('deadline must be a valid timestamp');
  }

  // BR-007, BR-010: deadline must fall strictly after now and strictly before next UTC month
  const nextMonthStart = startOfNextUtcMonth(now);
  if (parsed.getTime() <= now.getTime()) {
    throw new ValidationError('deadline must be in the future');
  }
  if (parsed.getTime() >= nextMonthStart.getTime()) {
    throw new ValidationError('deadline must be within the current UTC month');
  }

  return parsed;
}

/**
 * Derives displayState on read (section 6.5):
 * Equal to stored state, except a PENDING challenge past its deadline displays EXPIRED.
 */
export function deriveDisplayState(
  state: ChallengeState,
  deadline: Date,
  now: Date,
): ChallengeState {
  if (state === 'PENDING' && deadline.getTime() <= now.getTime()) {
    return 'EXPIRED';
  }
  return state;
}
