/**
 * Pure streak calculation (FR-005, BR-021, ADR-003).
 * Derives the current streak on read from Day totals and minimum-history rows.
 * No database, no clock — a plain function for easy unit testing.
 */

export interface MinimumHistoryEntry {
  effectiveFrom: string; // 'YYYY-MM-DD'
  minutes: number;
}

export type StreakEndsOn = 'today' | 'yesterday' | null;

export interface StreakResult {
  currentStreak: number;
  endsOn: StreakEndsOn;
}

/**
 * Computes the previous calendar day as a 'YYYY-MM-DD' string.
 * Uses UTC arithmetic on the parsed date parts to avoid timezone shifts (DATE pitfall).
 */
export function previousDay(dateStr: string): string {
  const [yearStr, monthStr, dayStr] = dateStr.split('-');
  // Build a UTC Date from parts, subtract one day, format back
  const utc = Date.UTC(Number(yearStr), Number(monthStr) - 1, Number(dayStr));
  const prev = new Date(utc - 86_400_000);
  const y = prev.getUTCFullYear();
  const m = String(prev.getUTCMonth() + 1).padStart(2, '0');
  const d = String(prev.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Calculates the current streak (BR-021).
 *
 * - minimumInForce(day) = entry with greatest effectiveFrom <= day, or none.
 * - dayMet(day) = minimumInForce(day) exists AND dayTotals[day] >= its minutes.
 * - endDay = dayMet(today) ? today : previousDay(today).
 * - Walk backwards from endDay counting consecutive met Days.
 * - Days before the first effectiveFrom have no minimum in force and are never met,
 *   so the loop always terminates.
 */
export function calculateCurrentStreak(
  dayTotals: ReadonlyMap<string, number>,
  minimumHistory: readonly MinimumHistoryEntry[],
  today: string,
): StreakResult {
  if (minimumHistory.length === 0) {
    return { currentStreak: 0, endsOn: null };
  }

  // Sort ascending by effectiveFrom so we can binary-search
  const sorted = [...minimumHistory].sort((a, b) =>
    a.effectiveFrom < b.effectiveFrom ? -1 : a.effectiveFrom > b.effectiveFrom ? 1 : 0,
  );

  function minimumInForce(day: string): number | null {
    // Find the entry with the greatest effectiveFrom <= day (binary search)
    let lo = 0;
    let hi = sorted.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid]!.effectiveFrom <= day) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best >= 0 ? sorted[best]!.minutes : null;
  }

  function dayMet(day: string): boolean {
    const min = minimumInForce(day);
    if (min === null) return false;
    // BR-021: "at least" the minimum — exactly the minimum meets it
    return (dayTotals.get(day) ?? 0) >= min;
  }

  const todayMet = dayMet(today);
  const endDay = todayMet ? today : previousDay(today);

  let count = 0;
  let day = endDay;
  while (dayMet(day)) {
    count += 1;
    day = previousDay(day);
  }

  let endsOn: StreakEndsOn;
  if (count === 0) {
    endsOn = null;
  } else if (todayMet) {
    endsOn = 'today';
  } else {
    // BR-021: today not yet met, streak ends yesterday
    endsOn = 'yesterday';
  }

  return { currentStreak: count, endsOn };
}
