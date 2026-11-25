import type { Response } from 'express';
import type { AuthTokens } from '../../user/index.js';

export const ACCESS_TOKEN_COOKIE = 'sb_access_token';
export const REFRESH_TOKEN_COOKIE = 'sb_refresh_token';
export const REFRESH_COOKIE_PATH = '/api/auth/refresh';

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) {
    return cookies;
  }

  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = part.slice(0, eqIndex).trim();
    const rawValue = part.slice(eqIndex + 1).trim();
    if (!name) {
      continue;
    }
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }

  return cookies;
}

/**
 * Sets access and refresh cookies (ADR-005):
 * HttpOnly, SameSite=Lax, Secure from config, refresh cookie scoped to /api/auth/refresh.
 */
export function setAuthCookies(
  res: Response,
  tokens: AuthTokens,
  cookieSecure: boolean,
): void {
  res.cookie(ACCESS_TOKEN_COOKIE, tokens.accessToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecure,
    path: '/',
    maxAge: tokens.expiresInSeconds * 1000,
  });

  res.cookie(REFRESH_TOKEN_COOKIE, tokens.refreshToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecure,
    path: REFRESH_COOKIE_PATH,
  });
}

/**
 * Clears both access and refresh cookies using their exact paths (ADR-005).
 */
export function clearAuthCookies(res: Response, cookieSecure: boolean): void {
  res.clearCookie(ACCESS_TOKEN_COOKIE, {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecure,
    path: '/',
  });

  res.clearCookie(REFRESH_TOKEN_COOKIE, {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecure,
    path: REFRESH_COOKIE_PATH,
  });
}
