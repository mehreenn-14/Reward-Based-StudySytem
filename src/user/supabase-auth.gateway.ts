import { createClient, type AuthError, type SupabaseClient } from '@supabase/supabase-js';
import { UnauthorizedError } from '../shared/errors.js';
import type {
  AuthGateway,
  AuthSignInResult,
  AuthSignUpResult,
  AuthTokens,
  UpdatePasswordInput,
} from './auth-gateway.interface.js';
import {
  AuthPolicyError,
  AuthProviderError,
  EmailAlreadyRegisteredError,
  InvalidCredentialsError,
  InvalidRecoveryTokenError,
} from './user.errors.js';

export interface SupabaseAuthGatewayConfig {
  supabaseUrl: string;
  supabaseAnonKey: string;
  supabaseServiceRoleKey: string;
}

const STATELESS_CLIENT_OPTIONS = {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
} as const;

function isAlreadyRegisteredError(err: AuthError): boolean {
  return (
    err.code === 'user_already_exists' ||
    err.code === 'email_exists' ||
    /already\s+(been\s+)?registered/i.test(err.message)
  );
}

function isTokenOrSessionError(err: AuthError): boolean {
  return (
    err.code === 'otp_expired' ||
    err.code === 'bad_jwt' ||
    err.code === 'session_not_found' ||
    err.code === 'session_expired' ||
    err.status === 401 ||
    err.status === 403 ||
    /expired|invalid.*token|session/i.test(err.message)
  );
}

function isPolicyOrValidationError(err: AuthError): boolean {
  return err.status === 400 || err.status === 422;
}

/**
 * Server-side Supabase Auth adapter (ADR-005, ADR-006).
 * Uses stateless per-request clients so user sessions never bleed across requests,
 * and keeps the service_role key strictly on the server.
 */
export class SupabaseAuthGateway implements AuthGateway {
  private readonly config: SupabaseAuthGatewayConfig;

  constructor(config: SupabaseAuthGatewayConfig) {
    this.config = config;
  }

  private createAnonClient(): SupabaseClient {
    return createClient(
      this.config.supabaseUrl,
      this.config.supabaseAnonKey,
      STATELESS_CLIENT_OPTIONS,
    );
  }

  private createAdminClient(): SupabaseClient {
    return createClient(
      this.config.supabaseUrl,
      this.config.supabaseServiceRoleKey,
      STATELESS_CLIENT_OPTIONS,
    );
  }

  async signUp(email: string, password: string): Promise<AuthSignUpResult> {
    const client = this.createAnonClient();
    const { data, error } = await client.auth.signUp({ email, password });

    if (error) {
      if (isAlreadyRegisteredError(error)) {
        throw new EmailAlreadyRegisteredError();
      }
      if (isPolicyOrValidationError(error)) {
        throw new AuthPolicyError(error.message);
      }
      throw new AuthProviderError();
    }

    if (!data.user) {
      throw new AuthProviderError();
    }

    // Supabase returns an empty identities array for duplicate sign-ups when email confirmation is enabled
    if (Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      throw new EmailAlreadyRegisteredError();
    }

    const tokens: AuthTokens | null = data.session
      ? {
          accessToken: data.session.access_token,
          refreshToken: data.session.refresh_token,
          expiresInSeconds: data.session.expires_in,
        }
      : null;

    return {
      authSubject: data.user.id,
      email: data.user.email ?? email,
      tokens,
    };
  }

  async signIn(email: string, password: string): Promise<AuthSignInResult> {
    const client = this.createAnonClient();
    const { data, error } = await client.auth.signInWithPassword({ email, password });

    if (error) {
      if (error.status === 400 || error.code === 'invalid_credentials') {
        throw new InvalidCredentialsError();
      }
      throw new AuthProviderError();
    }

    if (!data.session || !data.user) {
      throw new InvalidCredentialsError();
    }

    return {
      authSubject: data.user.id,
      email: data.user.email ?? email,
      tokens: {
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token,
        expiresInSeconds: data.session.expires_in,
      },
    };
  }

  async refreshSession(refreshToken: string): Promise<AuthTokens> {
    const client = this.createAnonClient();
    const { data, error } = await client.auth.refreshSession({ refresh_token: refreshToken });

    if (error || !data.session) {
      throw new UnauthorizedError('Session refresh failed');
    }

    return {
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token,
      expiresInSeconds: data.session.expires_in,
    };
  }

  async sendPasswordRecovery(email: string, redirectTo: string): Promise<void> {
    const client = this.createAnonClient();
    const { error } = await client.auth.resetPasswordForEmail(email, { redirectTo });

    if (error) {
      if (isPolicyOrValidationError(error)) {
        throw new AuthPolicyError(error.message);
      }
      throw new AuthProviderError();
    }
  }

  async updatePasswordWithRecovery(input: UpdatePasswordInput): Promise<void> {
    const client = this.createAnonClient();
    const adminClient = this.createAdminClient();

    if (input.tokenHash) {
      const { data: verifyData, error: verifyError } = await client.auth.verifyOtp({
        token_hash: input.tokenHash,
        type: 'recovery',
      });

      if (verifyError || !verifyData.session) {
        throw new InvalidRecoveryTokenError();
      }

      const { error: updateError } = await client.auth.updateUser({
        password: input.newPassword,
      });

      if (updateError) {
        if (isTokenOrSessionError(updateError)) {
          throw new InvalidRecoveryTokenError();
        }
        if (isPolicyOrValidationError(updateError)) {
          throw new AuthPolicyError(updateError.message);
        }
        throw new AuthProviderError();
      }

      // Revoke recovery session so it cannot be reused (AC-023)
      await adminClient.auth.admin
        .signOut(verifyData.session.access_token, 'global')
        .catch(() => undefined);
      return;
    }

    if (!input.recoveryToken) {
      throw new InvalidRecoveryTokenError();
    }

    // Verify recovery JWT is still valid and not revoked on Supabase
    const { data: userData, error: userError } = await client.auth.getUser(input.recoveryToken);
    if (userError || !userData.user) {
      throw new InvalidRecoveryTokenError();
    }

    if (input.refreshToken) {
      const { error: sessionError } = await client.auth.setSession({
        access_token: input.recoveryToken,
        refresh_token: input.refreshToken,
      });
      if (sessionError) {
        throw new InvalidRecoveryTokenError();
      }

      const { error: updateError } = await client.auth.updateUser({
        password: input.newPassword,
      });

      if (updateError) {
        if (isTokenOrSessionError(updateError)) {
          throw new InvalidRecoveryTokenError();
        }
        if (isPolicyOrValidationError(updateError)) {
          throw new AuthPolicyError(updateError.message);
        }
        throw new AuthProviderError();
      }
    } else {
      const { error: updateError } = await adminClient.auth.admin.updateUserById(
        userData.user.id,
        { password: input.newPassword },
      );

      if (updateError) {
        if (isPolicyOrValidationError(updateError)) {
          throw new AuthPolicyError(updateError.message);
        }
        throw new AuthProviderError();
      }
    }

    // Revoke recovery session immediately after successful password update (AC-023)
    await adminClient.auth.admin.signOut(input.recoveryToken, 'global').catch(() => undefined);
  }

  /**
   * Deletes the user at Supabase Auth using the server-side service_role key (ADR-005, AC-024).
   * Must only be called outside any database transaction, after the DB deletion has committed.
   */
  async deleteUser(authSubject: string): Promise<void> {
    const adminClient = this.createAdminClient();
    const { error } = await adminClient.auth.admin.deleteUser(authSubject);
    if (error) {
      throw new AuthProviderError('Failed to delete account at authentication provider');
    }
  }
}
