import express, { type Request, type Response, type Router } from 'express';
import type { LongTermGoal, RewardService } from '../../reward/index.js';
import { UnauthorizedError, ValidationError } from '../../shared/errors.js';
import type { RequestContext } from '../../shared/types.js';

function requireContext(req: Request): RequestContext {
  if (!req.context) {
    throw new UnauthorizedError();
  }
  return req.context;
}

function readBodyObject(req: Request): Record<string, unknown> {
  if (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body)) {
    throw new ValidationError('Request body must be a JSON object');
  }
  return req.body as Record<string, unknown>;
}

function assertAllowedFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(body)) {
    if (!allowedSet.has(key)) {
      throw new ValidationError(`Field "${key}" is not allowed`);
    }
  }
}

function readRequiredString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string') {
    throw new ValidationError(`${field} must be a string`);
  }
  return value;
}

function readGoalIdParam(req: Request): string {
  const raw = req.params.id;
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new ValidationError('Goal id is required');
  }
  return raw;
}

function toGoalResponse(goal: LongTermGoal) {
  return {
    id: goal.id,
    text: goal.text,
    createdAt: goal.createdAt,
  };
}

/**
 * Long-Term Goals routes (FR-014, AC-017, Glossary 4, ADR-001, ADR-005):
 * POST   /api/goals
 * GET    /api/goals
 * PATCH  /api/goals/:id
 * DELETE /api/goals/:id
 *
 * Protected by the S1 auth middleware and requireJsonMiddleware.
 * Passes userId from req.context into RewardService as an explicit parameter.
 */
export function createGoalRouter(rewardService: RewardService): Router {
  const router = express.Router();

  router.post('/', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const body = readBodyObject(req);
    assertAllowedFields(body, ['text']);

    const text = readRequiredString(body, 'text');
    const created = await rewardService.createGoal(ctx.userId, { text });
    res.status(201).json(toGoalResponse(created));
  });

  router.get('/', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const goals = await rewardService.listGoals(ctx.userId);
    res.status(200).json({
      goals: goals.map(toGoalResponse),
    });
  });

  router.patch('/:id', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const goalId = readGoalIdParam(req);
    const body = readBodyObject(req);
    assertAllowedFields(body, ['text']);

    const text = readRequiredString(body, 'text');
    const updated = await rewardService.updateGoal(ctx.userId, goalId, { text });
    res.status(200).json(toGoalResponse(updated));
  });

  router.delete('/:id', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const goalId = readGoalIdParam(req);
    if (req.body !== undefined) {
      const body = readBodyObject(req);
      assertAllowedFields(body, []);
    }

    await rewardService.deleteGoal(ctx.userId, goalId);
    res.status(204).send();
  });

  return router;
}
