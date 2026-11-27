import express, { type Request, type Response, type Router } from 'express';
import { SystemClock, type Clock } from '../../shared/clock.js';
import { DOMAIN_CONFIG } from '../../shared/config.js';
import type { LeaderboardBroadcaster } from '../sse/leaderboard-broadcaster.js';

export function createLeaderboardRouter(
  broadcaster: LeaderboardBroadcaster,
  clock: Clock = new SystemClock(),
): Router {
  const router = express.Router();

  router.get('/', (req: Request, res: Response) => {
    const context = req.context;
    if (!context) {
      res.status(401).json({ error: 'UNAUTHORIZED', message: 'Authentication required' });
      return;
    }

    if (broadcaster.clientCount >= DOMAIN_CONFIG.LEADERBOARD_MAX_CONNECTIONS) {
      res.status(503).json({
        error: 'SERVICE_UNAVAILABLE',
        message: 'Too many leaderboard connections; please retry later',
      });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const client = { userId: context.userId, res };
    const heartbeatTimer = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.write(': heartbeat\n\n');
      }
    }, DOMAIN_CONFIG.LEADERBOARD_HEARTBEAT_MS);

    const cleanup = () => {
      clearInterval(heartbeatTimer);
      clearTimeout(expiryTimer);
      broadcaster.removeClient(client);
    };
    const expiryDelay = req.authTokenExpiresAt
      ? Math.max(0, req.authTokenExpiresAt.getTime() - clock.now().getTime())
      : null;
    const expiryTimer =
      expiryDelay === null
        ? undefined
        : setTimeout(() => {
            if (!res.destroyed && !res.writableEnded) {
              res.write('event: auth-expired\n\n');
              res.end();
            }
          }, expiryDelay);

    res.once('close', cleanup);
    req.once('aborted', cleanup);
    broadcaster.addClient(client);
  });

  return router;
}
