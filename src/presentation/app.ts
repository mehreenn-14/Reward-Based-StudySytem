import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type Router } from 'express';
import type { EconomyService } from '../economy/index.js';
import type { ReminderService } from '../reminder/index.js';
import { SystemClock, type Clock } from '../shared/clock.js';
import type { RewardService } from '../reward/index.js';
import type { AuthMode } from '../shared/config.js';
import type { ChallengeService } from '../challenge/index.js';
import type { StudyService } from '../study/index.js';
import type { TaskService } from '../task/index.js';
import type { UserService } from '../user/index.js';
import type { WallNoteService } from '../wall-note/index.js';
import { createAuthRouter } from './controllers/auth.controller.js';
import { createChallengeRouter } from './controllers/challenge.controller.js';
import { createGoalRouter } from './controllers/goal.controller.js';
import {
  createHealthController,
  type HealthChecker,
} from './controllers/health.controller.js';
import { createLeaderboardRouter } from './controllers/leaderboard.controller.js';
import { createProfileRouter } from './controllers/profile.controller.js';
import { createReminderRouter } from './controllers/reminder.controller.js';
import { createRewardRouter } from './controllers/reward.controller.js';
import { createStudentRouter } from './controllers/student.controller.js';
import { createStudyRouter } from './controllers/study.controller.js';
import { createTaskRouter } from './controllers/task.controller.js';
import { createWalletRouter } from './controllers/wallet.controller.js';
import { createWallNoteRouter } from './controllers/wall-note.controller.js';
import { createAuthMiddleware } from './middleware/auth.middleware.js';
import {
  createDevAuthMiddleware,
  type DevAuthOptions,
} from './middleware/dev-auth.middleware.js';
import { errorHandlerMiddleware } from './middleware/error-handler.middleware.js';
import type { JwtVerifier } from './middleware/jwt-verifier.js';
import { requireJsonMiddleware } from './middleware/require-json.middleware.js';
import type { LeaderboardBroadcaster } from './sse/leaderboard-broadcaster.js';

export interface AppDependencies {
  checkHealth: HealthChecker;
  authMode: AuthMode;
  cookieSecure?: boolean;
  userService?: UserService;
  economyService?: EconomyService;
  taskService?: TaskService;
  studyService?: StudyService;
  rewardService?: RewardService;
  reminderService?: ReminderService;
  challengeService?: ChallengeService;
  wallNoteService?: WallNoteService;
  jwtVerifier?: JwtVerifier;
  devAuthOptions?: DevAuthOptions;
  clientDistDir?: string;
  mountApiRoutes?: (router: Router) => void;
  leaderboardBroadcaster?: LeaderboardBroadcaster;
  clock?: Clock;
}

export function createApp(deps: AppDependencies): Express {
  const app = express();
  app.use(express.json());

  const apiRouter = express.Router();
  apiRouter.use(requireJsonMiddleware);
  apiRouter.get('/health', createHealthController(deps.checkHealth));

  if (deps.userService) {
    apiRouter.use('/auth', createAuthRouter(deps.userService, deps.cookieSecure ?? false));
  }

  if (deps.authMode === 'dev') {
    apiRouter.use(createDevAuthMiddleware('dev', deps.devAuthOptions));
  } else if (deps.userService && deps.jwtVerifier) {
    apiRouter.use(createAuthMiddleware(deps.userService, deps.jwtVerifier));
  } else {
    // Rejects all protected routes with 401 UNAUTHORIZED when auth is not wired
    apiRouter.use(createDevAuthMiddleware('supabase', deps.devAuthOptions));
  }

  if (deps.userService) {
    apiRouter.use(createProfileRouter(deps.userService, deps.cookieSecure ?? false));
    apiRouter.use('/students', createStudentRouter(deps.userService));
  }

  if (deps.economyService) {
    apiRouter.use('/wallet', createWalletRouter(deps.economyService));
  }

  if (deps.taskService) {
    apiRouter.use('/tasks', createTaskRouter(deps.taskService));
  }

  if (deps.studyService) {
    apiRouter.use('/study', createStudyRouter(deps.studyService));
  }

  if (deps.rewardService) {
    apiRouter.use('/rewards', createRewardRouter(deps.rewardService));
    apiRouter.use('/goals', createGoalRouter(deps.rewardService));
  }

  if (deps.reminderService) {
    apiRouter.use('/reminders', createReminderRouter(deps.reminderService));
  }

  if (deps.challengeService) {
    apiRouter.use('/challenges', createChallengeRouter(deps.challengeService));
  }

  if (deps.wallNoteService) {
    apiRouter.use('/wall-notes', createWallNoteRouter(deps.wallNoteService));
  }

  if (deps.leaderboardBroadcaster) {
    apiRouter.use(
      '/leaderboard',
      createLeaderboardRouter(deps.leaderboardBroadcaster, deps.clock ?? new SystemClock()),
    );
  }

  if (deps.mountApiRoutes) {
    deps.mountApiRoutes(apiRouter);
  }

  app.use('/api', apiRouter);

  if (deps.clientDistDir && fs.existsSync(deps.clientDistDir)) {
    const indexHtmlPath = path.join(deps.clientDistDir, 'index.html');
    app.use(express.static(deps.clientDistDir));
    app.use((req, res, next) => {
      if (req.method === 'GET' && !req.path.startsWith('/api') && fs.existsSync(indexHtmlPath)) {
        res.sendFile(indexHtmlPath);
        return;
      }
      next();
    });
  }

  app.use(errorHandlerMiddleware);
  return app;
}
