import express, { type Request, type Response, type Router } from 'express';
import type { Reward, RewardService } from '../../reward/index.js';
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

function readRequiredNumber(body: Record<string, unknown>, field: string): number {
  const value = body[field];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ValidationError(`${field} must be a whole number`);
  }
  return value;
}

function readRewardIdParam(req: Request): string {
  const raw = req.params.id;
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new ValidationError('Reward id is required');
  }
  return raw;
}

function toRewardResponse(reward: Reward) {
  return {
    id: reward.id,
    title: reward.title,
    cost: reward.cost,
    createdAt: reward.createdAt,
  };
}

/**
 * Reward Store routes (FR-008, FR-013, BR-012, BR-016, AC-008, AC-016, ADR-001, ADR-002, ADR-005):
 * POST   /api/rewards
 * GET    /api/rewards
 * PATCH  /api/rewards/:id
 * DELETE /api/rewards/:id
 * POST   /api/rewards/:id/buy
 *
 * Protected by the S1 auth middleware and requireJsonMiddleware.
 * Passes userId from req.context into RewardService as an explicit parameter.
 * No purchase history route exists (BR-016).
 */
export function createRewardRouter(rewardService: RewardService): Router {
  const router = express.Router();

  router.post('/', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const body = readBodyObject(req);
    assertAllowedFields(body, ['title', 'cost']);

    const title = readRequiredString(body, 'title');
    const cost = readRequiredNumber(body, 'cost');

    const created = await rewardService.createReward(ctx.userId, { title, cost });
    res.status(201).json(toRewardResponse(created));
  });

  router.get('/', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const rewards = await rewardService.listRewards(ctx.userId);
    res.status(200).json({
      rewards: rewards.map(toRewardResponse),
    });
  });

  router.patch('/:id', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const rewardId = readRewardIdParam(req);
    const body = readBodyObject(req);
    assertAllowedFields(body, ['title', 'cost']);

    const hasTitle = Object.prototype.hasOwnProperty.call(body, 'title');
    const hasCost = Object.prototype.hasOwnProperty.call(body, 'cost');

    if (!hasTitle && !hasCost) {
      throw new ValidationError('At least one of title or cost must be provided');
    }

    const title = hasTitle ? readRequiredString(body, 'title') : undefined;
    const cost = hasCost ? readRequiredNumber(body, 'cost') : undefined;

    const updated = await rewardService.updateReward(ctx.userId, rewardId, { title, cost });
    res.status(200).json(toRewardResponse(updated));
  });

  router.delete('/:id', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const rewardId = readRewardIdParam(req);
    if (req.body !== undefined) {
      const body = readBodyObject(req);
      assertAllowedFields(body, []);
    }

    await rewardService.deleteReward(ctx.userId, rewardId);
    res.status(204).send();
  });

  router.post('/:id/buy', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const rewardId = readRewardIdParam(req);
    const body = readBodyObject(req);
    assertAllowedFields(body, ['requestId']);

    const requestId = readRequiredString(body, 'requestId');
    const purchased = await rewardService.buyReward(ctx.userId, rewardId, requestId);
    res.status(200).json({
      status: purchased.status,
      requestId: purchased.requestId,
    });
  });

  return router;
}
