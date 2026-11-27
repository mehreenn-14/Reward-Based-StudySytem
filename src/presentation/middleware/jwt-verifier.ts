import {
  createLocalJWKSet,
  createRemoteJWKSet,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
} from 'jose';
import type { Clock } from '../../shared/clock.js';
import { UnauthorizedError } from '../../shared/errors.js';

export interface VerifiedTokenClaims {
  authSubject: string;
  email: string;
  expiresAt: Date;
}

export interface JwtVerifier {
  verifyAccessToken(token: string): Promise<VerifiedTokenClaims>;
}

const SUPABASE_JWT_AUDIENCE = 'authenticated';

function extractClaims(payload: JWTPayload): VerifiedTokenClaims {
  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  const email = typeof payload.email === 'string' ? payload.email.trim() : '';
  if (!sub || !email || typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    throw new UnauthorizedError('Invalid token claims');
  }
  return { authSubject: sub, email, expiresAt: new Date(payload.exp * 1000) };
}

/**
 * Verifies Supabase JWTs locally against the project's JWKS endpoint using jose (ADR-005, ADR-006).
 * Checks signature, expiry, audience ('authenticated'), and issuer.
 */
export function createJoseJwksVerifier(options: {
  supabaseUrl: string;
  clock?: Clock;
}): JwtVerifier {
  const baseUrl = options.supabaseUrl.replace(/\/+$/, '');
  const issuer = `${baseUrl}/auth/v1`;
  const jwks = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));

  return {
    async verifyAccessToken(token: string): Promise<VerifiedTokenClaims> {
      try {
        const { payload } = await jwtVerify(token, jwks, {
          audience: SUPABASE_JWT_AUDIENCE,
          issuer,
          currentDate: options.clock?.now(),
        });
        return extractClaims(payload);
      } catch (err) {
        if (err instanceof UnauthorizedError) {
          throw err;
        }
        throw new UnauthorizedError('Invalid or expired session token');
      }
    },
  };
}

/**
 * Offline jose verifier using a local JWK set and optional injected Clock for automated tests.
 * Runs the same jose signature, expiry, audience, and issuer verification without network access.
 */
export function createLocalJoseJwtVerifier(options: {
  jwks: JSONWebKeySet;
  issuer: string;
  clock?: Clock;
}): JwtVerifier {
  const jwks = createLocalJWKSet(options.jwks);

  return {
    async verifyAccessToken(token: string): Promise<VerifiedTokenClaims> {
      try {
        const { payload } = await jwtVerify(token, jwks, {
          audience: SUPABASE_JWT_AUDIENCE,
          issuer: options.issuer,
          currentDate: options.clock?.now(),
        });
        return extractClaims(payload);
      } catch (err) {
        if (err instanceof UnauthorizedError) {
          throw err;
        }
        throw new UnauthorizedError('Invalid or expired session token');
      }
    },
  };
}
