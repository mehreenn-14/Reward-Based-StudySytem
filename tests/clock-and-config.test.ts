import { describe, expect, it } from 'vitest';
import { FixedClock, SystemClock } from '../src/shared/clock.js';
import { DOMAIN_CONFIG, getAppConfig } from '../src/shared/config.js';

describe('Clock and named configuration constants', () => {
  it('FixedClock returns deterministic copies and advances predictably', () => {
    const clock = new FixedClock('2026-11-25T00:00:00.000Z');
    const t0 = clock.now();
    t0.setUTCFullYear(2000); // mutating returned Date must not mutate clock
    expect(clock.now().toISOString()).toBe('2026-11-25T00:00:00.000Z');

    clock.advanceMinutes(45);
    expect(clock.now().toISOString()).toBe('2026-11-25T00:45:00.000Z');

    clock.set('2026-12-01T00:00:00.000Z');
    expect(clock.now().toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });

  it('SystemClock returns a valid current Date', () => {
    const clock = new SystemClock();
    expect(clock.now()).toBeInstanceOf(Date);
    expect(Number.isNaN(clock.now().getTime())).toBe(false);
  });

  it('DOMAIN_CONFIG preserves AGENTS.md §9 values', () => {
    expect(DOMAIN_CONFIG.TASK_POINTS).toBe(5);
    expect(DOMAIN_CONFIG.TASK_COINS_BY_PRIORITY).toEqual({ HIGH: 30, MEDIUM: 20, LOW: 10 });
    expect(DOMAIN_CONFIG.STUDY_MINUTES_PER_COIN).toBe(3);
    expect(DOMAIN_CONFIG.STUDY_MINUTES_PER_POINT).toBe(6);
    expect(DOMAIN_CONFIG.REWARD_MIN_COST_COINS).toBe(10);
    expect(DOMAIN_CONFIG.DISPLAY_NAME_MIN_LENGTH).toBe(3);
    expect(DOMAIN_CONFIG.DISPLAY_NAME_MAX_LENGTH).toBe(20);
    expect(DOMAIN_CONFIG.REMINDER_MAX_SCHEDULES_PER_STUDENT).toBe(10);
    expect(DOMAIN_CONFIG.LEADERBOARD_TOP_ROWS).toBe(10);
    expect(DOMAIN_CONFIG.LEADERBOARD_TICK_MS).toBe(1000);
    expect(DOMAIN_CONFIG.LEADERBOARD_MAX_UPDATE_MS).toBe(5000);
    expect(DOMAIN_CONFIG.LEADERBOARD_HEARTBEAT_MS).toBe(30000);
    expect(DOMAIN_CONFIG.LEADERBOARD_MAX_CONNECTIONS).toBe(500);
    expect(DOMAIN_CONFIG.STUDY_CONFIRMATION_MINUTES).toBe(180);
    expect(DOMAIN_CONFIG.STUDY_CONFIRMATION_TIMEOUT_MINUTES).toBe(5);
    expect(DOMAIN_CONFIG.STUDY_HEARTBEAT_INTERVAL_SECONDS).toBe(60);
    expect(DOMAIN_CONFIG.STUDY_INTERRUPTED_THRESHOLD_MINUTES).toBe(3);
    expect(DOMAIN_CONFIG.STREAK_MIN_MINUTES).toBe(1);
    expect(DOMAIN_CONFIG.STREAK_MAX_MINUTES).toBe(1440);
    expect(DOMAIN_CONFIG.TIMEZONE_CHANGE_MIN_INTERVAL_HOURS).toBe(24);
    expect(DOMAIN_CONFIG.SCHEDULER_TICK_SECONDS).toBe(60);
    expect(DOMAIN_CONFIG.REMINDER_LEASE_MINUTES).toBe(2);
    expect(DOMAIN_CONFIG.REMINDER_RETRY_BACKOFF_MINUTES).toEqual([1, 5, 30]);
    expect(DOMAIN_CONFIG.REMINDER_LATE_TOLERANCE_MINUTES).toBe(60);
    expect(DOMAIN_CONFIG.REMINDER_WORKER_TICK_SECONDS).toBe(60);
    expect(DOMAIN_CONFIG.REMINDER_WORKER_BATCH_SIZE).toBe(50);
    expect(DOMAIN_CONFIG.BREVO_TIMEOUT_MS).toBe(15_000);
  });

  it('getAppConfig defaults port to 3000, authMode to supabase, and emailAdapter to console when unset', () => {
    const cfg = getAppConfig({});
    expect(cfg.port).toBe(3000);
    expect(cfg.authMode).toBe('supabase');
    expect(cfg.cookieSecure).toBe(false);
    expect(cfg.emailAdapter).toBe('console');
    expect(cfg.brevoApiKey).toBeUndefined();
    expect(cfg.brevoSenderEmail).toBeUndefined();
    expect(cfg.brevoSenderName).toBe('Study Platform');
  });
});
