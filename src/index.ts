import path from 'node:path';
import { checkDatabaseHealth, createPool } from './data-access/db.js';
import { PgEconomyService } from './economy/index.js';
import { createApp } from './presentation/app.js';
import { createJoseJwksVerifier } from './presentation/middleware/jwt-verifier.js';
import { LeaderboardBroadcaster } from './presentation/sse/leaderboard-broadcaster.js';
import { NoopReminderService } from './reminder/index.js';
import { createRewardService } from './reward/index.js';
import { SystemClock } from './shared/clock.js';
import { getAppConfig, loadEnvFileIfExists } from './shared/config.js';
import { createTaskService } from './task/index.js';
import { createUserService, SupabaseAuthGateway } from './user/index.js';

loadEnvFileIfExists();
const config = getAppConfig();
const pool = createPool(config.databaseUrl);
const clock = new SystemClock();

// S11: LeaderboardBroadcaster wired with an internal query callback (ADR-004).
// The broadcaster never imports the repository directly (ADR-001 presentation rule).
// The queryFn is created below after economyService is instantiated.
let broadcaster: LeaderboardBroadcaster | undefined;

// Real PostgreSQL EconomyService (S4). The PointsChangedHandler calls broadcaster.markDirty()
// after every committed award so the leaderboard is refreshed within 1 second (ADR-004, NFR-004).
const economyService = new PgEconomyService(
  clock,
  () => broadcaster?.markDirty(clock.now()),
  pool,
);

// Wire the broadcaster's query function to the internal method on PgEconomyService.
// This keeps the presentation layer free of repository imports (ADR-001).
broadcaster = new LeaderboardBroadcaster(
  (connectedUserIds) => economyService.getLeaderboard(connectedUserIds),
  clock,
);

const reminderService = new NoopReminderService();
const taskService = createTaskService({ pool, economyService, clock });
const rewardService = createRewardService({ pool });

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
  taskService,
  rewardService,
  jwtVerifier,
  leaderboardBroadcaster: broadcaster,
  clock,
  clientDistDir: path.resolve(process.cwd(), 'dist/client'),
});

const server = app.listen(config.port, () => {
  console.log(`Server listening on http://localhost:${config.port}`);
});

async function shutdown(): Promise<void> {
  broadcaster?.shutdown();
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
