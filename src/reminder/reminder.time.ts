/**
 * Pure local-time, timezone, and DST scheduling helpers for ReminderService (BR-020, ADR-005).
 * Uses Node's built-in Intl.DateTimeFormat with no external date/timezone libraries (ADR-006).
 */

const LOCAL_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DB_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?$/;

export interface LocalWallParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function isValidLocalDate(value: string): boolean {
  const match = LOCAL_DATE_PATTERN.exec(value);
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

export function isValidLocalTime(value: string): boolean {
  return LOCAL_TIME_PATTERN.test(value);
}

export function normalizeLocalTimeFromDb(value: string): string {
  const match = DB_TIME_PATTERN.exec(value.trim());
  if (!match) {
    throw new Error(`Unexpected DB TIME value: "${value}"`);
  }
  return `${match[1]}:${match[2]}`;
}

export function addDaysToCalendarDate(localDate: string, days: number): string {
  const match = LOCAL_DATE_PATTERN.exec(localDate);
  if (!match) {
    throw new Error(`Invalid calendar date: "${localDate}"`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const next = new Date(Date.UTC(year, month - 1, day + days));
  const y = String(next.getUTCFullYear()).padStart(4, '0');
  const m = String(next.getUTCMonth() + 1).padStart(2, '0');
  const d = String(next.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getLocalWallParts(instantMs: number, timeZone: string): LocalWallParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(instantMs));

  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const raw = parts.find((p) => p.type === type)?.value;
    if (raw === undefined) {
      throw new Error(`Failed to extract ${type} for timezone "${timeZone}"`);
    }
    return Number(raw);
  };

  const hour = read('hour') % 24;
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour,
    minute: read('minute'),
    second: read('second'),
  };
}

function wallPartsToUtcMs(parts: LocalWallParts): number {
  return Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    0,
  );
}

function getTimeZoneOffsetMs(instantMs: number, timeZone: string): number {
  const wall = getLocalWallParts(instantMs, timeZone);
  return wallPartsToUtcMs(wall) - instantMs;
}

function formatCalendarDateFromParts(parts: LocalWallParts): string {
  return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

/**
 * Converts a local (YYYY-MM-DD, HH:MM) wall-clock time in an IANA timezone to a UTC Date.
 * - Normal time: exact UTC instant.
 * - Fall-back ambiguous time (clock moves backward): first occurrence.
 * - Spring-forward non-existent time (clock moves forward, ADR-005): exact first valid
 *   instant immediately after the gap (e.g., 02:30 on 2026-03-08 in America/New_York -> 03:00 EDT).
 */
export function resolveLocalDateTimeToUtc(
  localDate: string,
  localTime: string,
  timeZone: string,
): Date {
  const dateMatch = LOCAL_DATE_PATTERN.exec(localDate);
  const timeMatch = LOCAL_TIME_PATTERN.exec(localTime);
  if (!dateMatch || !isValidLocalDate(localDate)) {
    throw new Error(`Invalid local date "${localDate}"`);
  }
  if (!timeMatch) {
    throw new Error(`Invalid local time "${localTime}"`);
  }

  const target: LocalWallParts = {
    year: Number(dateMatch[1]),
    month: Number(dateMatch[2]),
    day: Number(dateMatch[3]),
    hour: Number(timeMatch[1]),
    minute: Number(timeMatch[2]),
    second: 0,
  };
  const targetWallMs = wallPartsToUtcMs(target);

  const matchesTarget = (utcMs: number): boolean => {
    const actual = getLocalWallParts(utcMs, timeZone);
    return (
      actual.year === target.year &&
      actual.month === target.month &&
      actual.day === target.day &&
      actual.hour === target.hour &&
      actual.minute === target.minute &&
      actual.second === 0
    );
  };

  // Probe offsets 12 hours before and after the wall-clock estimate to bracket any DST transition.
  const twelveHoursMs = 12 * 60 * 60 * 1000;
  const offsetBefore = getTimeZoneOffsetMs(targetWallMs - twelveHoursMs, timeZone);
  const offsetAfter = getTimeZoneOffsetMs(targetWallMs + twelveHoursMs, timeZone);

  const cand1 = targetWallMs - offsetBefore;
  const cand2 = targetWallMs - offsetAfter;

  const valid1 = matchesTarget(cand1);
  const valid2 = matchesTarget(cand2);

  if (valid1 && valid2) {
    // Either normal time (cand1 === cand2) or fall-back ambiguous time (choose earlier occurrence).
    return new Date(Math.min(cand1, cand2));
  }
  if (valid1) {
    return new Date(cand1);
  }
  if (valid2) {
    return new Date(cand2);
  }

  // Non-existent local time (spring-forward gap): binary search for the earliest UTC second
  // whose local wall clock is at or after the requested target wall clock.
  let lo = Math.min(cand1, cand2);
  let hi = Math.max(cand1, cand2);

  // Ensure hi is strictly at/after target wall time and lo is before it.
  const oneHourMs = 60 * 60 * 1000;
  while (wallPartsToUtcMs(getLocalWallParts(lo, timeZone)) >= targetWallMs) {
    lo -= oneHourMs;
  }
  while (wallPartsToUtcMs(getLocalWallParts(hi, timeZone)) < targetWallMs) {
    hi += oneHourMs;
  }

  // Binary search at 1-second resolution
  let loSec = Math.floor(lo / 1000);
  let hiSec = Math.ceil(hi / 1000);
  while (loSec < hiSec) {
    const midSec = Math.floor((loSec + hiSec) / 2);
    const midWallMs = wallPartsToUtcMs(getLocalWallParts(midSec * 1000, timeZone));
    if (midWallMs >= targetWallMs) {
      hiSec = midSec;
    } else {
      loSec = midSec + 1;
    }
  }

  return new Date(hiSec * 1000);
}

/**
 * Computes the next UTC occurrence of a DAILY schedule strictly after `afterInstant`.
 */
export function computeNextDailyOccurrence(
  localTime: string,
  timeZone: string,
  afterInstant: Date,
): Date {
  const baseLocalDate = formatCalendarDateFromParts(
    getLocalWallParts(afterInstant.getTime(), timeZone),
  );

  for (let dayOffset = 0; dayOffset <= 3; dayOffset += 1) {
    const candidateDate =
      dayOffset === 0 ? baseLocalDate : addDaysToCalendarDate(baseLocalDate, dayOffset);
    const candidateUtc = resolveLocalDateTimeToUtc(candidateDate, localTime, timeZone);
    if (candidateUtc.getTime() > afterInstant.getTime()) {
      return candidateUtc;
    }
  }

  throw new Error(
    `Unable to compute next daily occurrence for ${localTime} in timezone "${timeZone}"`,
  );
}

export function buildReminderIdempotencyKey(scheduleId: string, dueAt: Date): string {
  return `reminder:${scheduleId}:${dueAt.toISOString()}`;
}
