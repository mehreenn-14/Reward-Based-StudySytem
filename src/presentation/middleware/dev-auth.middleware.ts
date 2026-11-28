import type { NextFunction, Request, Response } from 'express';
import type { AuthMode } from '../../shared/config.js';
import { ProfileIncompleteError, UnauthorizedError } from '../../shared/errors.js';
import type { RequestContext } from '../../shared/types.js';

declare global {
  namespace Express {
    interface Request {
      context?: RequestContext;
      authTokenExpiresAt?: Date;
    }
  }
}

export const DEV_AUTH_DEFAULT_USER_ID = '00000000-0000-0000-0000-000000000001';
export const DEV_AUTH_DEFAULT_TIMEZONE = 'UTC';
export const DEV_AUTH_DEFAULT_EMAIL = 'dev@example.com';

const PUBLIC_PATHS = new Set(['/api/health']);
const INCOMPLETE_PROFILE_ALLOWED_PATHS = new Set(['/api/me', '/api/profile/setup']);

export interface DevAuthOptions {
  defaultUserId?: string;
  defaultTimezone?: string;
  defaultEmail?: string;
  defaultProfileIncomplete?: boolean;
}

function isPublicPath(path: string): boolean {
  return PUBLIC_PATHS.has(path) || path.startsWith('/api/auth/');
}

function isAllowedWhenProfileIncomplete(path: string): boolean {
  return INCOMPLETE_PROFILE_ALLOWED_PATHS.has(path);
}

/**
 * S0 development authentication stub (ADR-001, ADR-005).
 * Active ONLY when AUTH_MODE=dev. Replaced by Supabase Auth + jose verification in S1.
 *
 * Headers supported in dev mode (for local testing and S5 before S1 merges):
 * - x-dev-user-id: overrides injected userId
 * - x-dev-user-timezone: overrides injected userTimezone
 * - x-dev-profile-incomplete: "true" simulates a profile with no display_name yet
 */
export function createDevAuthMiddleware(authMode: AuthMode, options: DevAuthOptions = {}) {
  const defaultUserId = options.defaultUserId ?? DEV_AUTH_DEFAULT_USER_ID;
  const defaultTimezone = options.defaultTimezone ?? DEV_AUTH_DEFAULT_TIMEZONE;
  const defaultEmail = options.defaultEmail ?? DEV_AUTH_DEFAULT_EMAIL;
  const defaultProfileIncomplete = options.defaultProfileIncomplete ?? false;

  return function devAuthMiddleware(req: Request, _res: Response, next: NextFunction): void {
    const fullPath = `${req.baseUrl}${req.path}`;
    if (isPublicPath(fullPath)) {
      next();
      return;
    }

    if (authMode !== 'dev') {
      next(new UnauthorizedError('Authentication is not configured (set AUTH_MODE=dev in S0)'));
      return;
    }

    const headerUserId = req.header('x-dev-user-id')?.trim();
    const headerTimezone = req.header('x-dev-user-timezone')?.trim();
    const headerEmail = req.header('x-dev-user-email')?.trim();
    const headerIncomplete = req.header('x-dev-profile-incomplete')?.trim().toLowerCase();

    const profileIncomplete =
      headerIncomplete !== undefined ? headerIncomplete === 'true' : defaultProfileIncomplete;

    req.context = {
      userId: headerUserId && headerUserId.length > 0 ? headerUserId : defaultUserId,
      userTimezone: headerTimezone && headerTimezone.length > 0 ? headerTimezone : defaultTimezone,
      userEmail: headerEmail && headerEmail.length > 0 ? headerEmail : defaultEmail,
      profileComplete: !profileIncomplete,
    };

    if (!req.context.profileComplete && !isAllowedWhenProfileIncomplete(fullPath)) {
      next(new ProfileIncompleteError());
      return;
    }

    next();
  };
}
