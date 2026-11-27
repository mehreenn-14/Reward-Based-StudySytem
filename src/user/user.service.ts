import type { TransactionManager } from '../data-access/tx.js';
import type { EconomyService } from '../economy/index.js';
import type { ReminderService } from '../reminder/index.js';
import type { Clock } from '../shared/clock.js';
import { DOMAIN_CONFIG } from '../shared/config.js';
import { ProfileIncompleteError, ValidationError } from '../shared/errors.js';
import type {
  AuthGateway,
  AuthSignInResult,
  AuthSignUpResult,
  AuthTokens,
  UpdatePasswordInput,
} from './auth-gateway.interface.js';
import {
  DisplayNameTakenError,
  ProfileAlreadyCompleteError,
  TimezoneChangeTooSoonError,
  UserNotFoundError,
} from './user.errors.js';
import type { UserProfileRecord, UserRepository } from './user.repository.js';

export interface UserProfile {
  id: string;
  email: string | null;
  displayName: string | null;
  userTimezone: string;
  profileComplete: boolean;
  timezoneChangedAt: string | null;
  deletedAt: string | null;
}

export interface ProfileSetupInput {
  displayName: string;
  timezone: string;
}

export interface UserServiceDependencies {
  txManager: TransactionManager;
  userRepository: UserRepository;
  economyService: EconomyService;
  reminderService: ReminderService;
  authGateway: AuthGateway;
  clock: Clock;
  appBaseUrl: string;
}

const VALID_IANA_TIMEZONES: ReadonlySet<string> = (() => {
  const zones = new Set<string>(['UTC']);
  if (typeof Intl.supportedValuesOf === 'function') {
    for (const tz of Intl.supportedValuesOf('timeZone')) {
      zones.add(tz);
    }
  }
  return zones;
})();

export function isValidIanaTimezone(timezone: string): boolean {
  if (typeof timezone !== 'string' || timezone.length === 0) {
    return false;
  }
  return VALID_IANA_TIMEZONES.has(timezone);
}

function toUserProfile(record: UserProfileRecord): UserProfile {
  return {
    id: record.id,
    email: record.email,
    displayName: record.displayName,
    userTimezone: record.userTimezone,
    profileComplete: record.displayName !== null,
    timezoneChangedAt: record.timezoneChangedAt ? record.timezoneChangedAt.toISOString() : null,
    deletedAt: record.deletedAt ? record.deletedAt.toISOString() : null,
  };
}

function isUniqueDisplayNameViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const pgErr = err as { code?: string; constraint?: string };
  return pgErr.code === '23505' && pgErr.constraint === 'user_profiles_display_name_uq';
}

/**
 * UserService (ADR-001, ADR-003, ADR-005).
 * Owns user_profiles; delegates external auth calls to AuthGateway (never inside a transaction);
 * orchestrates wallet creation with EconomyService and timezone rescheduling with ReminderService.
 */
export class UserService {
  private readonly txManager: TransactionManager;
  private readonly userRepository: UserRepository;
  private readonly economyService: EconomyService;
  private readonly reminderService: ReminderService;
  private readonly authGateway: AuthGateway;
  private readonly clock: Clock;
  private readonly appBaseUrl: string;

  constructor(deps: UserServiceDependencies) {
    this.txManager = deps.txManager;
    this.userRepository = deps.userRepository;
    this.economyService = deps.economyService;
    this.reminderService = deps.reminderService;
    this.authGateway = deps.authGateway;
    this.clock = deps.clock;
    this.appBaseUrl = deps.appBaseUrl.replace(/\/+$/, '');
  }

  async signUp(email: string, password: string): Promise<AuthSignUpResult> {
    const trimmedEmail = email.trim();
    if (trimmedEmail.length === 0) {
      throw new ValidationError('Email is required');
    }
    if (password.length === 0) {
      throw new ValidationError('Password is required');
    }
    // External call strictly outside any DB transaction (ADR-001, ADR-005)
    return this.authGateway.signUp(trimmedEmail, password);
  }

  async signIn(email: string, password: string): Promise<AuthSignInResult> {
    const trimmedEmail = email.trim();
    if (trimmedEmail.length === 0 || password.length === 0) {
      throw new ValidationError('Email and password are required');
    }
    return this.authGateway.signIn(trimmedEmail, password);
  }

  async refreshSession(refreshToken: string): Promise<AuthTokens> {
    return this.authGateway.refreshSession(refreshToken);
  }

  async requestPasswordRecovery(email: string): Promise<void> {
    const trimmedEmail = email.trim();
    if (trimmedEmail.length === 0) {
      throw new ValidationError('Email is required');
    }
    const redirectTo = `${this.appBaseUrl}/reset-password`;
    await this.authGateway.sendPasswordRecovery(trimmedEmail, redirectTo);
  }

  async updatePasswordWithRecovery(input: UpdatePasswordInput): Promise<void> {
    if (input.newPassword.length === 0) {
      throw new ValidationError('New password is required');
    }
    await this.authGateway.updatePasswordWithRecovery(input);
  }

  /**
   * Provisions user_profiles (display_name unset, timezone 'UTC') and creates the wallet
   * in one atomic transaction (ADR-001, ADR-005). Idempotent on auth_subject.
   */
  async provisionUser(authSubject: string, email: string): Promise<UserProfile> {
    const record = await this.txManager.run(async (tx) => {
      const profile = await this.userRepository.insertIfAbsent(tx, authSubject, email);
      await this.economyService.createWallet(tx, profile.id);
      return profile;
    });

    return toUserProfile(record);
  }

  /**
   * Loads or provisions the Student's profile and guarantees a wallet exists via the idempotent
   * EconomyService.createWallet in the same transaction (ADR-001, ADR-002, ADR-005).
   * Covers both first-time sign-ins and existing profiles created before S4 that lack a wallet.
   */
  async getOrProvisionByAuthSubject(authSubject: string, email: string): Promise<UserProfile> {
    const record = await this.txManager.run(async (tx) => {
      const existing = await this.userRepository.findByAuthSubject(authSubject, tx);
      const profile =
        existing ?? (await this.userRepository.insertIfAbsent(tx, authSubject, email));
      if (profile.deletedAt === null) {
        await this.economyService.createWallet(tx, profile.id);
      }
      return profile;
    });

    return toUserProfile(record);
  }

  async getProfile(userId: string): Promise<UserProfile> {
    const record = await this.userRepository.findById(userId);
    if (!record || record.deletedAt !== null) {
      throw new UserNotFoundError();
    }
    return toUserProfile(record);
  }

  /**
   * Completes first-time profile setup (BR-017, ADR-003, ADR-005).
   * Does not set timezone_changed_at so the 24-hour cooldown applies starting from
   * the first explicit timezone change.
   */
  async completeProfileSetup(userId: string, input: ProfileSetupInput): Promise<UserProfile> {
    const trimmedName = input.displayName.trim();
    if (
      trimmedName.length < DOMAIN_CONFIG.DISPLAY_NAME_MIN_LENGTH ||
      trimmedName.length > DOMAIN_CONFIG.DISPLAY_NAME_MAX_LENGTH
    ) {
      throw new ValidationError(
        `Display name must be between ${DOMAIN_CONFIG.DISPLAY_NAME_MIN_LENGTH} and ${DOMAIN_CONFIG.DISPLAY_NAME_MAX_LENGTH} characters`,
      );
    }

    const trimmedTimezone = input.timezone.trim();
    if (!isValidIanaTimezone(trimmedTimezone)) {
      throw new ValidationError('Invalid IANA timezone');
    }

    try {
      const updated = await this.txManager.run(async (tx) => {
        const result = await this.userRepository.completeSetup(
          tx,
          userId,
          trimmedName,
          trimmedTimezone,
        );
        if (!result) {
          const existing = await this.userRepository.findById(userId, tx);
          if (!existing || existing.deletedAt !== null) {
            throw new UserNotFoundError();
          }
          throw new ProfileAlreadyCompleteError();
        }
        return result;
      });
      return toUserProfile(updated);
    } catch (err) {
      if (isUniqueDisplayNameViolation(err)) {
        throw new DisplayNameTakenError();
      }
      throw err;
    }
  }

  /**
   * Changes the Student's IANA timezone at most once every TIMEZONE_CHANGE_MIN_INTERVAL_HOURS
   * (ADR-003) and reschedules reminders via ReminderService in the same transaction (ADR-005).
   */
  async changeTimezone(userId: string, newTimezone: string): Promise<UserProfile> {
    const trimmedTimezone = newTimezone.trim();
    if (!isValidIanaTimezone(trimmedTimezone)) {
      throw new ValidationError('Invalid IANA timezone');
    }

    const now = this.clock.now();
    const minIntervalMs = DOMAIN_CONFIG.TIMEZONE_CHANGE_MIN_INTERVAL_HOURS * 60 * 60 * 1000;

    const updated = await this.txManager.run(async (tx) => {
      const current = await this.userRepository.findByIdForUpdate(tx, userId);
      if (!current || current.deletedAt !== null) {
        throw new UserNotFoundError();
      }
      if (current.displayName === null) {
        throw new ProfileIncompleteError();
      }

      if (
        current.timezoneChangedAt !== null &&
        now.getTime() - current.timezoneChangedAt.getTime() < minIntervalMs
      ) {
        throw new TimezoneChangeTooSoonError();
      }

      const next = await this.userRepository.updateTimezone(tx, userId, trimmedTimezone, now);
      if (!next) {
        throw new UserNotFoundError();
      }

      await this.reminderService.rescheduleForTimezoneChange(tx, userId, trimmedTimezone);
      return next;
    });

    return toUserProfile(updated);
  }
}
