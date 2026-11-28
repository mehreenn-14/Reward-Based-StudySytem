export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
}

export interface AuthSignUpResult {
  authSubject: string;
  email: string;
  tokens: AuthTokens | null;
}

export interface AuthSignInResult {
  authSubject: string;
  email: string;
  tokens: AuthTokens;
}

export interface UpdatePasswordInput {
  recoveryToken?: string;
  refreshToken?: string;
  tokenHash?: string;
  newPassword: string;
}

/**
 * Abstraction over the managed authentication provider (ADR-005).
 * Implemented by SupabaseAuthGateway in production and FakeAuthGateway in offline tests.
 */
export interface AuthGateway {
  signUp(email: string, password: string): Promise<AuthSignUpResult>;
  signIn(email: string, password: string): Promise<AuthSignInResult>;
  refreshSession(refreshToken: string): Promise<AuthTokens>;
  sendPasswordRecovery(email: string, redirectTo: string): Promise<void>;
  updatePasswordWithRecovery(input: UpdatePasswordInput): Promise<void>;
  deleteUser(authSubject: string): Promise<void>;
}
