import path from 'node:path';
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

loadEnvFileIfExists();
const config = getAppConfig();
const pool = createPool(config.databaseUrl);
const clock = new SystemClock();

// TODO(S4): replace InMemoryEconomyService stub with the real PostgreSQL EconomyService when S4 merges.
const economyService = new InMemoryEconomyService(clock);
const reminderService = new NoopReminderService();
const taskService = createTaskService({ pool, clock });
const studyService = createStudyService({ pool, clock });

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
  jwtVerifier,
  leaderboardBroadcaster: broadcaster,
  clock,
  clientDistDir: path.resolve(process.cwd(), 'dist/client'),
});

const reminderWorker = startReminderWorker(reminderService);

const server = app.listen(config.port, () => {
  console.log(`Server listening on http://localhost:${config.port}`);
});

async function shutdown(): Promise<void> {
  broadcaster?.shutdown();
  reminderWorker.stop();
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
