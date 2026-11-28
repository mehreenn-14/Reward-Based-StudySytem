import express, { type Request, type Response, type Router } from 'express';
import { UnauthorizedError, ValidationError } from '../../shared/errors.js';
import type { RequestContext } from '../../shared/types.js';
import type { StudyService } from '../../study/index.js';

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
 * Study timer & streak routes (FR-004, FR-005, NFR-003, BR-019, BR-021, ADR-001, ADR-003):
 * GET  /api/study/sessions/current
 * POST /api/study/sessions
 * POST /api/study/sessions/current/pause
 * POST /api/study/sessions/current/resume
 * POST /api/study/sessions/current/stop
 * POST /api/study/sessions/current/heartbeat
 * POST /api/study/sessions/current/confirm
 * GET  /api/study/streak
 * PUT  /api/study/streak/minimum
 *
 * Protected by auth middleware and requireJsonMiddleware.
 * Passes userId and userTimezone strictly from req.context (ignoring any user_id in body).
 */
export function createStudyRouter(studyService: StudyService): Router {
  const router = express.Router();

  router.get('/sessions/current', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const state = await studyService.getCurrentSession(ctx.userId, ctx.userTimezone);
    res.status(200).json(state);
  });

  router.post('/sessions', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    assertJsonObjectBody(req);
    const state = await studyService.start(ctx.userId, ctx.userTimezone);
    res.status(201).json(state);
  });

  router.post('/sessions/current/pause', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    assertJsonObjectBody(req);
    const state = await studyService.pause(ctx.userId, ctx.userTimezone);
    res.status(200).json(state);
  });

  router.post('/sessions/current/resume', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    assertJsonObjectBody(req);
    const state = await studyService.resume(ctx.userId, ctx.userTimezone);
    res.status(200).json(state);
  });

  router.post('/sessions/current/stop', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    assertJsonObjectBody(req);
    const state = await studyService.stop(ctx.userId, ctx.userTimezone);
    res.status(200).json(state);
  });

  router.post('/sessions/current/heartbeat', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    assertJsonObjectBody(req);
    const state = await studyService.heartbeat(ctx.userId, ctx.userTimezone);
    res.status(200).json(state);
  });

  router.post('/sessions/current/confirm', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    assertJsonObjectBody(req);
    const state = await studyService.confirm(ctx.userId, ctx.userTimezone);
    res.status(200).json(state);
  });

  router.get('/streak', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const streak = await studyService.getStreak(ctx.userId, ctx.userTimezone);
    res.status(200).json(streak);
  });

  router.put('/streak/minimum', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    assertJsonObjectBody(req);
    const body = req.body as { minimumMinutes?: unknown };
    const streak = await studyService.setStreakMinimum(
      ctx.userId,
      ctx.userTimezone,
      body.minimumMinutes,
    );
    res.status(200).json(streak);
  });

  return router;
}
