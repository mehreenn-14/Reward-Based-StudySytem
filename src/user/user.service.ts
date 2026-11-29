import type { ChallengeAccountDeletion } from '../challenge/index.js';
import type { TransactionManager } from '../data-access/tx.js';
import type { EconomyService } from '../economy/index.js';
import type { ReminderService } from '../reminder/index.js';
import type { RewardService } from '../reward/index.js';
import type { Clock } from '../shared/clock.js';
import { DOMAIN_CONFIG } from '../shared/config.js';
import { DomainError, ProfileIncompleteError, ValidationError } from '../shared/errors.js';
import type { StudyService } from '../study/index.js';
import type { TaskService } from '../task/index.js';
import type { WallNoteService } from '../wall-note/index.js';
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
  taskService?: TaskService;
  studyService?: StudyService;
  rewardService?: RewardService;
  challengeService?: ChallengeAccountDeletion;
  wallNoteService?: WallNoteService;
  onAccountDeleted?: () => void;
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
  private readonly taskService: TaskService | undefined;
  private readonly studyService: StudyService | undefined;
  private readonly rewardService: RewardService | undefined;
  private readonly challengeService: ChallengeAccountDeletion | undefined;
  private readonly wallNoteService: WallNoteService | undefined;
  private readonly onAccountDeleted: (() => void) | undefined;
  private readonly authGateway: AuthGateway;
  private readonly clock: Clock;
  private readonly appBaseUrl: string;

  constructor(deps: UserServiceDependencies) {
    this.txManager = deps.txManager;
    this.userRepository = deps.userRepository;
    this.economyService = deps.economyService;
    this.reminderService = deps.reminderService;
    this.taskService = deps.taskService;
    this.studyService = deps.studyService;
    this.rewardService = deps.rewardService;
    this.challengeService = deps.challengeService;
    this.wallNoteService = deps.wallNoteService;
    this.onAccountDeleted = deps.onAccountDeleted;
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
    const result = await this.authGateway.signUp(trimmedEmail, password);
    await this.provisionUser(result.authSubject, result.email);
    return result;
  }

  async signIn(email: string, password: string): Promise<AuthSignInResult> {
    const trimmedEmail = email.trim();
    if (trimmedEmail.length === 0 || password.length === 0) {
      throw new ValidationError('Email and password are required');
    }
    // External call strictly outside any DB transaction (ADR-001, ADR-005)
    const result = await this.authGateway.signIn(trimmedEmail, password);
    await this.provisionUser(result.authSubject, result.email);
    return result;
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

  /**
   * Resolves an existing active (non-deleted) profile by auth_subject without auto-provisioning
   * unknown subjects (AC-024, ADR-005). Because deleteAccount clears auth_subject to NULL,
   * refusing to auto-create here guarantees an old unexpired JWT cookie returns 401 instead of
   * resurrecting a deleted account. Still calls idempotent createWallet to cover pre-S4 profiles.
   */
  async getActiveByAuthSubject(authSubject: string): Promise<UserProfile | null> {
    const record = await this.txManager.run(async (tx) => {
      const existing = await this.userRepository.findByAuthSubject(authSubject, tx);
      if (!existing || existing.deletedAt !== null) {
        return null;
      }
      await this.economyService.createWallet(tx, existing.id);
      return existing;
    });

    return record ? toUserProfile(record) : null;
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

  /**
   * Permanently deletes and anonymises a Student's account (AC-024, BR-010, ADR-001, ADR-002, ADR-004, ADR-005).
   *
   * Order inside ONE database transaction:
   * 1. Lock user_profiles row FOR UPDATE; abort if missing or already deleted.
   * 2. ChallengeService cancels open challenges and refunds wagers via EconomyService.
   * 3. Each owning service deletes its own tables: TaskService, StudyService, RewardService,
   *    ReminderService and WallNoteService.
   * 4. Anonymise user_profiles (email, display_name, auth_subject -> NULL; deleted_at -> now).
   *    Wallets and economy_transactions remain untouched for balance/audit integrity.
   * 5. COMMIT (and notify leaderboard broadcaster via tx.afterCommit).
   *
   * Strictly after COMMIT (no transaction open):
   * 6. Call AuthGateway.deleteUser(authSubject). If it fails, record a non-PII operator alert via
   *    ReminderService.recordAlert; the database deletion stays committed.
   */
  async deleteAccount(userId: string): Promise<void> {
    if (
      !this.taskService ||
      !this.studyService ||
      !this.rewardService ||
      !this.challengeService ||
      !this.wallNoteService
    ) {
      throw new Error(
        'Account deletion dependencies (taskService, studyService, rewardService, challengeService, wallNoteService) must be wired',
      );
    }

    const taskService = this.taskService;
    const studyService = this.studyService;
    const rewardService = this.rewardService;
    const challengeService = this.challengeService;
    const wallNoteService = this.wallNoteService;
    const now = this.clock.now();

    const authSubject = await this.txManager.run(async (tx) => {
      const current = await this.userRepository.findByIdForUpdate(tx, userId);
      if (!current || current.deletedAt !== null) {
        throw new UserNotFoundError();
      }

      await challengeService.cancelOpenChallengesForUser(tx, userId);
      await taskService.deleteAllForUser(tx, userId);
      await studyService.deleteAllForUser(tx, userId);
      await rewardService.deleteAllForUser(tx, userId);
      await this.reminderService.deleteAllForUser(tx, userId);
      await wallNoteService.deleteAllForUser(tx, userId);

      const anonymised = await this.userRepository.anonymiseProfile(tx, userId, now);
      if (!anonymised) {
        throw new UserNotFoundError();
      }

      if (this.onAccountDeleted) {
        const notify = this.onAccountDeleted;
        tx.afterCommit(() => {
          notify();
        });
      }

      return current.authSubject;
    });

    // External auth-provider call strictly AFTER COMMIT (outside any DB transaction; ADR-001, ADR-005).
    if (authSubject !== null) {
      try {
        await this.authGateway.deleteUser(authSubject);
      } catch (err) {
        const errorCode = err instanceof DomainError ? err.code : 'UNKNOWN_ERROR';
        try {
          await this.reminderService.recordAlert('ACCOUNT_DELETION_PROVIDER_FAILED', {
            userId,
            errorCode,
          });
        } catch {
          console.error('[UserService] Failed to record ACCOUNT_DELETION_PROVIDER_FAILED alert');
        }
      }
    }
  }

  /**
   * Read-only exact, case-insensitive lookup of an active Student by display name (FR-010, S14a).
   * Returns only studentId and displayName (never email, timezone, or balances).
   */
  async findActiveStudentByDisplayName(
    rawDisplayName: string,
  ): Promise<{ studentId: string; displayName: string } | null> {
    const trimmed = rawDisplayName.trim();
    if (
      trimmed.length < DOMAIN_CONFIG.DISPLAY_NAME_MIN_LENGTH ||
      trimmed.length > DOMAIN_CONFIG.DISPLAY_NAME_MAX_LENGTH
    ) {
      return null;
    }
    return this.userRepository.findActiveStudentByDisplayName(trimmed);
  }

  /**
   * Read-only display-name resolution for up to STUDENT_DISPLAY_NAMES_MAX_IDS (50) ids (S14a).
   * Rejects malformed UUIDs or >50 ids with ValidationError.
   */
  async getDisplayNames(rawIds: readonly string[]): Promise<Record<string, string>> {
    if (rawIds.length > DOMAIN_CONFIG.STUDENT_DISPLAY_NAMES_MAX_IDS) {
      throw new ValidationError(
        `At most ${DOMAIN_CONFIG.STUDENT_DISPLAY_NAMES_MAX_IDS} student ids may be requested at once`,
      );
    }

    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of rawIds) {
      const id = rawId.trim();
      if (!uuidPattern.test(id)) {
        throw new ValidationError('All student ids must be valid UUIDs');
      }
      if (!seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }

    return this.userRepository.findActiveDisplayNamesByIds(uniqueIds);
  }
}
