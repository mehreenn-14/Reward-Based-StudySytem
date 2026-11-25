import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type Router } from 'express';
import type { AuthMode } from '../shared/config.js';
import {
  createHealthController,
  type HealthChecker,
} from './controllers/health.controller.js';
import {
  createDevAuthMiddleware,
  type DevAuthOptions,
} from './middleware/dev-auth.middleware.js';
import { errorHandlerMiddleware } from './middleware/error-handler.middleware.js';

export interface AppDependencies {
  checkHealth: HealthChecker;
  authMode: AuthMode;
  devAuthOptions?: DevAuthOptions;
  clientDistDir?: string;
  mountApiRoutes?: (router: Router) => void;
}

export function createApp(deps: AppDependencies): Express {
  const app = express();
  app.use(express.json());

  const apiRouter = express.Router();
  apiRouter.get('/health', createHealthController(deps.checkHealth));
  apiRouter.use(createDevAuthMiddleware(deps.authMode, deps.devAuthOptions));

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
