import express, { type Request, type Response, type Router } from 'express';
import { UnauthorizedError, ValidationError } from '../../shared/errors.js';
import type { UserService } from '../../user/index.js';
import {
  clearAuthCookies,
  parseCookies,
  REFRESH_TOKEN_COOKIE,
  setAuthCookies,
} from '../middleware/cookies.js';

function readBodyObject(req: Request): Record<string, unknown> {
  if (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body)) {
    throw new ValidationError('Request body must be a JSON object');
  }
  return req.body as Record<string, unknown>;
}

function readRequiredString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string') {
    throw new ValidationError(`${field} must be a string`);
  }
  return value;
}

function readOptionalString(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new ValidationError(`${field} must be a string`);
  }
  return value;
}

/**
 * Server-mediated authentication routes (ADR-005):
 * POST /api/auth/sign-up
 * POST /api/auth/sign-in
 * POST /api/auth/refresh
 * POST /api/auth/sign-out
 * POST /api/auth/recover
 * POST /api/auth/update-password
 *
 * Tokens are placed strictly in HttpOnly cookies and never returned in JSON bodies.
 */
export function createAuthRouter(userService: UserService, cookieSecure: boolean): Router {
  const router = express.Router();

  router.post('/sign-up', async (req: Request, res: Response) => {
    const body = readBodyObject(req);
    const email = readRequiredString(body, 'email');
    const password = readRequiredString(body, 'password');

    const result = await userService.signUp(email, password);
    if (result.tokens) {
      setAuthCookies(res, result.tokens, cookieSecure);
    }

    res.status(201).json({
      authenticated: result.tokens !== null,
    });
  });

  router.post('/sign-in', async (req: Request, res: Response) => {
    const body = readBodyObject(req);
    const email = readRequiredString(body, 'email');
    const password = readRequiredString(body, 'password');

    const result = await userService.signIn(email, password);
    setAuthCookies(res, result.tokens, cookieSecure);

    res.status(200).json({ authenticated: true });
  });

  router.post('/refresh', async (req: Request, res: Response) => {
    const cookies = parseCookies(req.header('cookie'));
    const refreshToken = cookies[REFRESH_TOKEN_COOKIE];
    if (!refreshToken) {
      throw new UnauthorizedError('Refresh token cookie is missing');
    }

    const tokens = await userService.refreshSession(refreshToken);
    setAuthCookies(res, tokens, cookieSecure);

    res.status(200).json({ authenticated: true });
  });

  router.post('/sign-out', (_req: Request, res: Response) => {
    clearAuthCookies(res, cookieSecure);
    res.status(200).json({ authenticated: false });
  });

  router.post('/recover', async (req: Request, res: Response) => {
    const body = readBodyObject(req);
    const email = readRequiredString(body, 'email');

    await userService.requestPasswordRecovery(email);
    res.status(200).json({ sent: true });
  });

  router.post('/update-password', async (req: Request, res: Response) => {
    const body = readBodyObject(req);
    const newPassword = readRequiredString(body, 'newPassword');
    const recoveryToken =
      readOptionalString(body, 'recoveryToken') ?? readOptionalString(body, 'token');
    const refreshToken = readOptionalString(body, 'refreshToken');
    const tokenHash = readOptionalString(body, 'tokenHash');

    await userService.updatePasswordWithRecovery({
      recoveryToken,
      refreshToken,
      tokenHash,
      newPassword,
    });

    res.status(200).json({ updated: true });
  });

  return router;
}
