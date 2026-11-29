import express, { type Request, type Response, type Router } from 'express';
import type { ChallengeService } from '../../challenge/index.js';
import { UnauthorizedError, ValidationError } from '../../shared/errors.js';
import type { RequestContext } from '../../shared/types.js';

function requireContext(req: Request): RequestContext {
  if (!req.context) {
    throw new UnauthorizedError();
  }
  return req.context;
}

function assertJsonObjectBody(req: Request): void {
  if (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body)) {
    throw new ValidationError('Request body must be a JSON object');
  }
}

/**
 * Challenge routes (FR-010, BR-007 to BR-010, BR-018, AC-010, AC-020):
 * GET  /api/challenges
 * POST /api/challenges
 * POST /api/challenges/:id/accept
 * POST /api/challenges/:id/reject
 * POST /api/challenges/:id/cancel
 *
 * Protected by auth middleware and requireJsonMiddleware.
 * Passes userId strictly from req.context (never from req.body).
 */
export function createChallengeRouter(challengeService: ChallengeService): Router {
  const router = express.Router();

  router.get('/', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const challenges = await challengeService.list(ctx.userId);
    res.status(200).json({ challenges });
  });

  router.post('/', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    assertJsonObjectBody(req);
    const body = req.body as { recipientId?: unknown; wager?: unknown; deadline?: unknown };
    const challenge = await challengeService.send(ctx.userId, {
      recipientId: body.recipientId,
      wager: body.wager,
      deadline: body.deadline,
    });
    res.status(201).json(challenge);
  });

  router.post('/:id/accept', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    assertJsonObjectBody(req);
    const challenge = await challengeService.accept(ctx.userId, String(req.params.id ?? ''));
    res.status(200).json(challenge);
  });

  router.post('/:id/reject', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    assertJsonObjectBody(req);
    const challenge = await challengeService.reject(ctx.userId, String(req.params.id ?? ''));
    res.status(200).json(challenge);
  });

  router.post('/:id/cancel', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    assertJsonObjectBody(req);
    const challenge = await challengeService.cancel(ctx.userId, String(req.params.id ?? ''));
    res.status(200).json(challenge);
  });

  return router;
}
