/**
 * Injected clock abstraction (AGENTS.md §7, ADR-003).
 * Business logic must read time through a Clock rather than calling Date.now() / new Date() directly.
 */
export interface Clock {
  now(): Date;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

export class FixedClock implements Clock {
  private current: Date;

  constructor(initial: Date | string) {
    this.current = new Date(initial);
    if (Number.isNaN(this.current.getTime())) {
      throw new Error(`Invalid initial date for FixedClock: ${String(initial)}`);
    }
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  set(next: Date | string): void {
    const parsed = new Date(next);
    if (Number.isNaN(parsed.getTime())) {
      throw new Error(`Invalid date for FixedClock.set: ${String(next)}`);
    }
    this.current = parsed;
  }

  advanceMs(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }

  advanceMinutes(minutes: number): void {
    this.advanceMs(minutes * 60_000);
  }
}
