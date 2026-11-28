import express, { type Request, type Response, type Router } from 'express';
import { UnauthorizedError, ValidationError } from '../../shared/errors.js';
import type { UserService } from '../../user/index.js';
import { clearAuthCookies } from '../middleware/cookies.js';

function requireUserId(req: Request): string {
  if (!req.context) {
    throw new UnauthorizedError();
  }
  return req.context.userId;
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

/**
 * Profile routes (ADR-001, ADR-003, ADR-005, AC-024):
 * GET    /api/me
 * POST   /api/profile/setup
 * PATCH  /api/profile/timezone
 * DELETE /api/profile
 */
export function createProfileRouter(userService: UserService, cookieSecure = false): Router {
  const router = express.Router();

  router.get('/me', async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    const profile = await userService.getProfile(userId);
    res.status(200).json({
      id: profile.id,
      email: profile.email,
      displayName: profile.displayName,
      userTimezone: profile.userTimezone,
      profileComplete: profile.profileComplete,
      timezoneChangedAt: profile.timezoneChangedAt,
    });
  });

  router.post('/profile/setup', async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    const body = readBodyObject(req);
    const displayName = readRequiredString(body, 'displayName');
    const timezone = readRequiredString(body, 'timezone');

    const profile = await userService.completeProfileSetup(userId, { displayName, timezone });
    res.status(200).json({
      id: profile.id,
      email: profile.email,
      displayName: profile.displayName,
      userTimezone: profile.userTimezone,
      profileComplete: profile.profileComplete,
      timezoneChangedAt: profile.timezoneChangedAt,
    });
  });

  router.patch('/profile/timezone', async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    const body = readBodyObject(req);
    const timezone = readRequiredString(body, 'timezone');

    const profile = await userService.changeTimezone(userId, timezone);
    res.status(200).json({
      id: profile.id,
      email: profile.email,
      displayName: profile.displayName,
      userTimezone: profile.userTimezone,
      profileComplete: profile.profileComplete,
      timezoneChangedAt: profile.timezoneChangedAt,
    });
  });

  router.delete('/profile', async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    if (req.body !== undefined) {
      const body = readBodyObject(req);
      assertAllowedFields(body, []);
    }

    await userService.deleteAccount(userId);
    clearAuthCookies(res, cookieSecure);
    res.status(200).json({ deleted: true });
  });

  return router;
}
