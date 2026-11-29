import fs from 'node:fs';
import path from 'node:path';

/**
 * Named domain configuration constants (AGENTS.md §9).
 * Business logic must read these values rather than hardcoding magic numbers.
 */
export const DOMAIN_CONFIG = {
  // Task awards (BR-014)
  TASK_POINTS: 5,
  TASK_COINS_BY_PRIORITY: {
    HIGH: 30,
    MEDIUM: 20,
    LOW: 10,
  },

  // Study awards (BR-015)
  STUDY_MINUTES_PER_COIN: 3,
  STUDY_MINUTES_PER_POINT: 6,

  // Reward Store (BR-016)
  REWARD_MIN_COST_COINS: 10,

  // Text length bounds (FR-002, FR-014, BR-016, BR-017, BR-020)
  TASK_TITLE_MIN_LENGTH: 1,
  TASK_TITLE_MAX_LENGTH: 100,
  REWARD_TITLE_MIN_LENGTH: 1,
  REWARD_TITLE_MAX_LENGTH: 100,
  // Technical safeguard (PRD FR-014 specifies "free text" with no stated upper limit)
  GOAL_TEXT_MIN_LENGTH: 1,
  GOAL_TEXT_MAX_LENGTH: 500,
  WALL_NOTE_TEXT_MIN_LENGTH: 1,
  WALL_NOTE_TEXT_MAX_LENGTH: 500,
  DISPLAY_NAME_MIN_LENGTH: 3,
  DISPLAY_NAME_MAX_LENGTH: 20,
  REMINDER_MESSAGE_MIN_LENGTH: 1,
  REMINDER_MESSAGE_MAX_LENGTH: 100,

  // Reminders (BR-020, ADR-005)
  REMINDER_MAX_SCHEDULES_PER_STUDENT: 10,
  WALL_NOTE_MAX_PER_STUDENT: 10,
  REMINDER_LEASE_MINUTES: 2,
  REMINDER_RETRY_BACKOFF_MINUTES: [1, 5, 30] as const,
  REMINDER_LATE_TOLERANCE_MINUTES: 60,
  REMINDER_WORKER_TICK_SECONDS: 60,
  REMINDER_WORKER_BATCH_SIZE: 50,
  BREVO_TIMEOUT_MS: 15_000,

  // Leaderboard (FR-007, ADR-004)
  LEADERBOARD_TOP_ROWS: 10,
  LEADERBOARD_TIE_ORDER: ['lower(display_name)', 'user_id'] as const,
  /** Coalescing tick: at most one ranking query per second (ADR-004). */
  LEADERBOARD_TICK_MS: 1000,
  /** Maximum committed-change to SSE-write delay (NFR-004). */
  LEADERBOARD_MAX_UPDATE_MS: 5000,
  /** SSE heartbeat interval in milliseconds to keep proxies from closing idle streams (ADR-004). */
  LEADERBOARD_HEARTBEAT_MS: 30000,
  /** Maximum concurrent SSE connections supported (ADR-004). */
  LEADERBOARD_MAX_CONNECTIONS: 500,

  // Study timer & confirmation (NFR-003, BR-019, ADR-003)
  STUDY_CONFIRMATION_MINUTES: 180,
  STUDY_CONFIRMATION_TIMEOUT_MINUTES: 5,
  STUDY_HEARTBEAT_INTERVAL_SECONDS: 60,
  STUDY_INTERRUPTED_THRESHOLD_MINUTES: 3,

  // Streaks (BR-021)
  STREAK_MIN_MINUTES: 1,
  STREAK_MAX_MINUTES: 1440,

  // Challenges (BR-008, S14a)
  CHALLENGE_MIN_WAGER: 1,
  CHALLENGE_MAX_WAGER: 2_147_483_647,
  CHALLENGE_LIST_LIMIT: 50,
  STUDENT_DISPLAY_NAMES_MAX_IDS: 50,

  // Timezone & scheduler (ADR-003)
  TIMEZONE_CHANGE_MIN_INTERVAL_HOURS: 24,
  SCHEDULER_TICK_SECONDS: 60,
  ECONOMY_RESET_BATCH_SIZE: 1000,
  ECONOMY_RESET_ALERT_DELAY_MINUTES: 60,
} as const;

export type AuthMode = 'dev' | 'supabase';
export type EmailAdapterMode = 'console' | 'brevo';

export interface AppConfig {
  port: number;
  appBaseUrl: string;
  databaseUrl: string | undefined;
  testDatabaseUrl: string | undefined;
  authMode: AuthMode;
  cookieSecure: boolean;
  supabaseUrl: string | undefined;
  supabaseAnonKey: string | undefined;
  supabaseServiceRoleKey: string | undefined;
  emailAdapter: EmailAdapterMode;
  brevoApiKey: string | undefined;
  brevoSenderEmail: string | undefined;
  brevoSenderName: string;
}

export function loadEnvFileIfExists(cwd: string = process.cwd()): void {
  const envPath = path.join(cwd, '.env');
  if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function getAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const rawPort = env.PORT ?? '3000';
  const port = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid PORT value: ${rawPort}`);
  }

  const appBaseUrl = (nonEmpty(env.APP_BASE_URL) ?? `http://localhost:${port}`).replace(/\/+$/, '');
  const authMode: AuthMode = env.AUTH_MODE === 'dev' ? 'dev' : 'supabase';
  const emailAdapter: EmailAdapterMode = env.EMAIL_ADAPTER === 'brevo' ? 'brevo' : 'console';
  const cookieSecure = env.COOKIE_SECURE === 'true';

  return {
    port,
    appBaseUrl,
    databaseUrl: nonEmpty(env.DATABASE_URL),
    testDatabaseUrl: nonEmpty(env.TEST_DATABASE_URL),
    authMode,
    cookieSecure,
    supabaseUrl: nonEmpty(env.SUPABASE_URL)?.replace(/\/+$/, ''),
    supabaseAnonKey: nonEmpty(env.SUPABASE_ANON_KEY),
    supabaseServiceRoleKey: nonEmpty(env.SUPABASE_SERVICE_ROLE_KEY),
    emailAdapter,
    brevoApiKey: nonEmpty(env.BREVO_API_KEY),
    brevoSenderEmail: nonEmpty(env.BREVO_SENDER_EMAIL),
    brevoSenderName: nonEmpty(env.BREVO_SENDER_NAME) ?? 'Study Platform',
  };
}
