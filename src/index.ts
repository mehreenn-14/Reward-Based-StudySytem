import path from 'node:path';
import { createChallengeService, PendingChallengeAccountDeletion } from './challenge/index.js';
import { checkDatabaseHealth, createPool } from './data-access/db.js';
import {
  PgEconomyService,
  type EconomyService,
  type PointsChangedHandler,
} from './economy/index.js';
import { createApp } from './presentation/app.js';
import { createJoseJwksVerifier } from './presentation/middleware/jwt-verifier.js';
import { LeaderboardBroadcaster } from './presentation/sse/leaderboard-broadcaster.js';
import { startReminderWorker } from './presentation/workers/reminder.worker.js';
import { startSchedulerWorker } from './presentation/workers/scheduler.worker.js';
import {
  BrevoEmailService,
  ConsoleEmailService,
  createReminderService,
  type EmailService,
} from './reminder/index.js';
import { createRewardService } from './reward/index.js';
import { SystemClock } from './shared/clock.js';
import { getAppConfig, loadEnvFileIfExists } from './shared/config.js';
import { createStudyService } from './study/index.js';
import { createTaskService } from './task/index.js';
import { createUserService, SupabaseAuthGateway } from './user/index.js';
import { createWallNoteService } from './wall-note/index.js';

loadEnvFileIfExists();
const config = getAppConfig();
const pool = createPool(config.databaseUrl);
const clock = new SystemClock();

let emailService: EmailService;
if (config.emailAdapter === 'brevo') {
  if (!config.brevoApiKey || !config.brevoSenderEmail) {
    throw new Error(
      'Brevo email configuration is incomplete: set BREVO_API_KEY and BREVO_SENDER_EMAIL in .env',
    );
  }
  emailService = new BrevoEmailService({
    apiKey: config.brevoApiKey,
    senderEmail: config.brevoSenderEmail,
    senderName: config.brevoSenderName,
  });
} else {
  emailService = new ConsoleEmailService();
}

// S11: LeaderboardBroadcaster wired through EconomyService's PointsChanged hook (ADR-004).
// The broadcaster never imports repositories directly (ADR-001 presentation rule).
let broadcaster: LeaderboardBroadcaster | undefined;
const onPointsChanged: PointsChangedHandler = () => {
  broadcaster?.markDirty(clock.now());
};
const economyService: EconomyService = new PgEconomyService(pool, clock, onPointsChanged);
broadcaster = new LeaderboardBroadcaster(
  (connectedUserIds) => economyService.getLeaderboard(connectedUserIds),
  clock,
);

const reminderService = createReminderService({ pool, emailService, clock });
const taskService = createTaskService({ pool, economyService, clock });
const studyService = createStudyService({ pool, clock, economyService, reminderService });
const rewardService = createRewardService({ pool, economyService });
const wallNoteService = createWallNoteService(pool, clock);
const challengeService = createChallengeService({ pool, economyService, clock });
// TODO(S14b/S15): replace PendingChallengeAccountDeletion with real ChallengeService once settleEscrow lands.
const challengeDeletionService = new PendingChallengeAccountDeletion();

let userService;
let jwtVerifier;

if (config.authMode === 'supabase') {
  if (!config.supabaseUrl || !config.supabaseAnonKey || !config.supabaseServiceRoleKey) {
    throw new Error(
      'Supabase auth configuration is incomplete: set SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY in .env',
    );
  }

  const authGateway = new SupabaseAuthGateway({
    supabaseUrl: config.supabaseUrl,
    supabaseAnonKey: config.supabaseAnonKey,
    supabaseServiceRoleKey: config.supabaseServiceRoleKey,
  });

  userService = createUserService({
    pool,
    economyService,
    reminderService,
    taskService,
    studyService,
    rewardService,
    challengeService: challengeDeletionService,
    wallNoteService,
    onAccountDeleted: () => {
      broadcaster?.markDirty(clock.now());
    },
    authGateway,
    clock,
    appBaseUrl: config.appBaseUrl,
  });

  jwtVerifier = createJoseJwksVerifier({
    supabaseUrl: config.supabaseUrl,
    clock,
  });
}

const app = createApp({
  checkHealth: () => checkDatabaseHealth(pool),
  authMode: config.authMode,
  cookieSecure: config.cookieSecure,
  userService,
  economyService,
  taskService,
  studyService,
  rewardService,
  reminderService,
  challengeService,
  wallNoteService,
  jwtVerifier,
  leaderboardBroadcaster: broadcaster,
  clock,
  clientDistDir: path.resolve(process.cwd(), 'dist/client'),
});

const reminderWorker = startReminderWorker(reminderService);
const schedulerWorker = startSchedulerWorker({
  economyService,
  reminderService,
  clock,
  settleDue: async () => {
    await challengeService.settleDue();
  },
  finalizeTimedOut: async () => {
    await studyService.finalizeTimedOut();
  },
});

const server = app.listen(config.port, () => {
  console.log(`Server listening on http://localhost:${config.port}`);
});

async function shutdown(): Promise<void> {
  broadcaster?.shutdown();
  reminderWorker.stop();
  schedulerWorker.stop();
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', () => {
  void shutdown();
});

process.on('SIGTERM', () => {
  void shutdown();
});
