import crypto from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT, type JWK, type JSONWebKeySet } from 'jose';
import { SystemClock, type Clock } from '../shared/clock.js';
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
  EmailAlreadyRegisteredError,
  InvalidCredentialsError,
  InvalidRecoveryTokenError,
} from './user.errors.js';

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

interface FakeAccount {
  authSubject: string;
  email: string;
  password: string;
}

interface FakeRecoveryRecord {
  authSubject: string;
  expiresAtMs: number;
  used: boolean;
}

export type FakeDeleteUserHook = (authSubject: string) => void | Promise<void>;

export interface FakeAuthGatewayOptions {
  clock?: Clock;
  issuer?: string;
  accessTokenTtlSeconds?: number;
  recoveryTokenTtlSeconds?: number;
  passwordPolicy?: (password: string) => string | null;
}

/**
 * Offline in-memory AuthGateway for automated tests (no network calls).
 * Signs real ES256 JWTs verifiable locally by jose against getJwks().
 */
export class FakeAuthGateway implements AuthGateway {
  private readonly clock: Clock;
  readonly issuer: string;
  private readonly accessTokenTtlSeconds: number;
  private readonly recoveryTokenTtlSeconds: number;
  private readonly passwordPolicy: ((password: string) => string | null) | undefined;

  private readonly privateKey: SigningKey;
  private readonly publicJwk: JWK;

  private readonly accountsByEmail = new Map<string, FakeAccount>();
  private readonly accountsBySubject = new Map<string, FakeAccount>();
  private readonly refreshTokens = new Map<string, string>(); // refreshToken -> authSubject
  private readonly recoveryTokens = new Map<string, FakeRecoveryRecord>();
  private readonly lastRecoveryByEmail = new Map<string, { token: string; redirectTo: string }>();
  readonly deletedSubjects: string[] = [];
  private deleteUserHook: FakeDeleteUserHook | undefined;

  private constructor(
    privateKey: SigningKey,
    publicJwk: JWK,
    options: FakeAuthGatewayOptions,
  ) {
    this.privateKey = privateKey;
    this.publicJwk = publicJwk;
    this.clock = options.clock ?? new SystemClock();
    this.issuer = options.issuer ?? 'https://test-project.supabase.co/auth/v1';
    this.accessTokenTtlSeconds = options.accessTokenTtlSeconds ?? 3600;
    this.recoveryTokenTtlSeconds = options.recoveryTokenTtlSeconds ?? 3600;
    this.passwordPolicy = options.passwordPolicy;
  }

  static async create(options: FakeAuthGatewayOptions = {}): Promise<FakeAuthGateway> {
    const { privateKey, publicKey } = await generateKeyPair('ES256');
    const publicJwk = await exportJWK(publicKey);
    publicJwk.kid = 'test-key-1';
    publicJwk.alg = 'ES256';
    publicJwk.use = 'sig';
    return new FakeAuthGateway(privateKey, publicJwk, options);
  }

  getJwks(): JSONWebKeySet {
    return { keys: [this.publicJwk] };
  }

  async signUp(email: string, password: string): Promise<AuthSignUpResult> {
    const normalizedEmail = email.trim().toLowerCase();
    if (this.accountsByEmail.has(normalizedEmail)) {
      throw new EmailAlreadyRegisteredError();
    }

    const policyMessage = this.passwordPolicy?.(password);
    if (policyMessage) {
      throw new AuthPolicyError(policyMessage);
    }

    const account: FakeAccount = {
      authSubject: crypto.randomUUID(),
      email: normalizedEmail,
      password,
    };

    this.accountsByEmail.set(normalizedEmail, account);
    this.accountsBySubject.set(account.authSubject, account);

    const tokens = await this.issueTokens(account);
    return {
      authSubject: account.authSubject,
      email: account.email,
      tokens,
    };
  }

  async signIn(email: string, password: string): Promise<AuthSignInResult> {
    const normalizedEmail = email.trim().toLowerCase();
    const account = this.accountsByEmail.get(normalizedEmail);
    if (!account || account.password !== password) {
      throw new InvalidCredentialsError();
    }

    const tokens = await this.issueTokens(account);
    return {
      authSubject: account.authSubject,
      email: account.email,
      tokens,
    };
  }

  async refreshSession(refreshToken: string): Promise<AuthTokens> {
    const authSubject = this.refreshTokens.get(refreshToken);
    if (!authSubject) {
      throw new UnauthorizedError('Session refresh failed');
    }

    const account = this.accountsBySubject.get(authSubject);
    if (!account) {
      throw new UnauthorizedError('Session refresh failed');
    }

    this.refreshTokens.delete(refreshToken);
    return this.issueTokens(account);
  }

  async sendPasswordRecovery(email: string, redirectTo: string): Promise<void> {
    const normalizedEmail = email.trim().toLowerCase();
    const account = this.accountsByEmail.get(normalizedEmail);
    if (!account) {
      // Do not reveal whether an email is registered
      return;
    }

    const token = `recovery_${crypto.randomBytes(24).toString('hex')}`;
    const expiresAtMs = this.clock.now().getTime() + this.recoveryTokenTtlSeconds * 1000;
    this.recoveryTokens.set(token, {
      authSubject: account.authSubject,
      expiresAtMs,
      used: false,
    });
    this.lastRecoveryByEmail.set(normalizedEmail, { token, redirectTo });
  }

  async updatePasswordWithRecovery(input: UpdatePasswordInput): Promise<void> {
    const token = input.tokenHash ?? input.recoveryToken;
    if (!token) {
      throw new InvalidRecoveryTokenError();
    }

    const record = this.recoveryTokens.get(token);
    if (!record || record.used || this.clock.now().getTime() >= record.expiresAtMs) {
      throw new InvalidRecoveryTokenError();
    }

    const policyMessage = this.passwordPolicy?.(input.newPassword);
    if (policyMessage) {
      throw new AuthPolicyError(policyMessage);
    }

    const account = this.accountsBySubject.get(record.authSubject);
    if (!account) {
      throw new InvalidRecoveryTokenError();
    }

    record.used = true;
    account.password = input.newPassword;
  }

  /** Test helper to observe or inject failures when deleteUser is called. */
  setDeleteUserHook(hook: FakeDeleteUserHook | undefined): void {
    this.deleteUserHook = hook;
  }

  async deleteUser(authSubject: string): Promise<void> {
    this.deletedSubjects.push(authSubject);
    if (this.deleteUserHook) {
      await this.deleteUserHook(authSubject);
    }

    const account = this.accountsBySubject.get(authSubject);
    if (account) {
      this.accountsBySubject.delete(authSubject);
      this.accountsByEmail.delete(account.email);
      this.lastRecoveryByEmail.delete(account.email);
    }

    for (const [token, sub] of this.refreshTokens.entries()) {
      if (sub === authSubject) {
        this.refreshTokens.delete(token);
      }
    }
    for (const [token, rec] of this.recoveryTokens.entries()) {
      if (rec.authSubject === authSubject) {
        this.recoveryTokens.delete(token);
      }
    }
  }

  /** Test helper to inspect the latest issued recovery token for an email. */
  getLastRecovery(email: string): { token: string; redirectTo: string } | undefined {
    return this.lastRecoveryByEmail.get(email.trim().toLowerCase());
  }

  /** Test helper to mint a custom JWT (e.g., wrong audience or custom expiry) signed by this key. */
  async mintToken(claims: {
    sub: string;
    email: string;
    aud?: string;
    iss?: string;
    expiresInSeconds?: number;
  }): Promise<string> {
    const nowSeconds = Math.floor(this.clock.now().getTime() / 1000);
    const exp = nowSeconds + (claims.expiresInSeconds ?? this.accessTokenTtlSeconds);

    return new SignJWT({ email: claims.email })
      .setProtectedHeader({ alg: 'ES256', kid: 'test-key-1' })
      .setSubject(claims.sub)
      .setAudience(claims.aud ?? 'authenticated')
      .setIssuer(claims.iss ?? this.issuer)
      .setIssuedAt(nowSeconds)
      .setExpirationTime(exp)
      .sign(this.privateKey);
  }

  private async issueTokens(account: FakeAccount): Promise<AuthTokens> {
    const accessToken = await this.mintToken({
      sub: account.authSubject,
      email: account.email,
    });
    const refreshToken = `rt_${crypto.randomBytes(24).toString('hex')}`;
    this.refreshTokens.set(refreshToken, account.authSubject);

    return {
      accessToken,
      refreshToken,
      expiresInSeconds: this.accessTokenTtlSeconds,
    };
  }
}
