import type { NextFunction, Request, Response } from 'express';
import { ProfileIncompleteError, UnauthorizedError } from '../../shared/errors.js';
import type { UserService } from '../../user/index.js';
import { ACCESS_TOKEN_COOKIE, parseCookies } from './cookies.js';
import type { JwtVerifier } from './jwt-verifier.js';

const PUBLIC_PATHS = new Set(['/api/health']);
const INCOMPLETE_PROFILE_ALLOWED_PATHS = new Set(['/api/me', '/api/profile/setup']);

function isPublicPath(fullPath: string): boolean {
  return PUBLIC_PATHS.has(fullPath) || fullPath.startsWith('/api/auth/');
}

function isAllowedWhenProfileIncomplete(fullPath: string): boolean {
  return INCOMPLETE_PROFILE_ALLOWED_PATHS.has(fullPath);
}

/**
 * Default authentication middleware (ADR-001, ADR-005).
 * 1. Verifies the HttpOnly access-token cookie locally via jose.
 * 2. Loads or atomically provisions the user profile + wallet on first request.
 * 3. Populates req.context (userId, userTimezone, profileComplete).
 * 4. Blocks incomplete profiles with 409 PROFILE_INCOMPLETE everywhere except /api/me and /api/profile/setup.
 */
export function createAuthMiddleware(userService: UserService, jwtVerifier: JwtVerifier) {
  return async function authMiddleware(
    req: Request,
    _res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const fullPath = `${req.baseUrl}${req.path}`;
      if (isPublicPath(fullPath)) {
        next();
        return;
      }

      const cookies = parseCookies(req.header('cookie'));
      const accessToken = cookies[ACCESS_TOKEN_COOKIE];
      if (!accessToken) {
        next(new UnauthorizedError());
        return;
      }

      const claims = await jwtVerifier.verifyAccessToken(accessToken);
      const profile = await userService.getOrProvisionByAuthSubject(
        claims.authSubject,
        claims.email,
      );

      if (profile.deletedAt !== null) {
        next(new UnauthorizedError());
        return;
      }

      req.context = {
        userId: profile.id,
        userTimezone: profile.userTimezone,
        userEmail: profile.email,
        profileComplete: profile.profileComplete,
      };
      req.authTokenExpiresAt = claims.expiresAt;

      if (!req.context.profileComplete && !isAllowedWhenProfileIncomplete(fullPath)) {
        next(new ProfileIncompleteError());
        return;
      }

      next();
    } catch (err) {
      next(err);
    }
  };
}
