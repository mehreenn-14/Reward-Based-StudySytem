import { DomainError } from '../shared/errors.js';

export class DisplayNameTakenError extends DomainError {
  constructor(message = 'Display name is already taken') {
    super('DISPLAY_NAME_TAKEN', message, 409);
  }
}

export class ProfileAlreadyCompleteError extends DomainError {
  constructor(message = 'Profile setup has already been completed') {
    super('PROFILE_ALREADY_COMPLETE', message, 409);
  }
}

export class TimezoneChangeTooSoonError extends DomainError {
  constructor(message = 'Timezone can only be changed once every 24 hours') {
    super('TIMEZONE_CHANGE_TOO_SOON', message, 409);
  }
}

export class InvalidCredentialsError extends DomainError {
  constructor(message = 'Invalid email or password') {
    super('INVALID_CREDENTIALS', message, 401);
  }
}

export class EmailAlreadyRegisteredError extends DomainError {
  constructor(message = 'An account with this email already exists') {
    super('EMAIL_ALREADY_REGISTERED', message, 409);
  }
}

export class InvalidRecoveryTokenError extends DomainError {
  constructor(message = 'Password recovery link is invalid, expired, or has already been used') {
    super('INVALID_RECOVERY_TOKEN', message, 400);
  }
}

export class AuthPolicyError extends DomainError {
  constructor(message: string) {
    super('AUTH_POLICY_ERROR', message, 400);
  }
}

export class AuthProviderError extends DomainError {
  constructor(message = 'Authentication service request failed') {
    super('AUTH_PROVIDER_ERROR', message, 502);
  }
}

export class UserNotFoundError extends DomainError {
  constructor(message = 'User profile not found') {
    super('USER_NOT_FOUND', message, 404);
  }
}
