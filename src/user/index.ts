import type { Pool } from 'pg';
import type { ChallengeAccountDeletion } from '../challenge/index.js';
import { createTransactionManager } from '../data-access/tx.js';
import type { EconomyService } from '../economy/index.js';
import type { ReminderService } from '../reminder/index.js';
import type { RewardService } from '../reward/index.js';
import { SystemClock, type Clock } from '../shared/clock.js';
import type { StudyService } from '../study/index.js';
import type { TaskService } from '../task/index.js';
import type { WallNoteService } from '../wall-note/index.js';
import type { AuthGateway } from './auth-gateway.interface.js';
import { UserRepository } from './user.repository.js';
import { UserService } from './user.service.js';

export type {
  AuthGateway,
  AuthSignInResult,
  AuthSignUpResult,
  AuthTokens,
  UpdatePasswordInput,
} from './auth-gateway.interface.js';
export {
  FakeAuthGateway,
  type FakeAuthGatewayOptions,
  type FakeDeleteUserHook,
} from './fake-auth.gateway.js';
export {
  SupabaseAuthGateway,
  type SupabaseAuthGatewayConfig,
} from './supabase-auth.gateway.js';
export {
  AuthPolicyError,
  AuthProviderError,
  DisplayNameTakenError,
  EmailAlreadyRegisteredError,
  InvalidCredentialsError,
  InvalidRecoveryTokenError,
  ProfileAlreadyCompleteError,
  TimezoneChangeTooSoonError,
  UserNotFoundError,
} from './user.errors.js';
export {
  isValidIanaTimezone,
  UserService,
  type ProfileSetupInput,
  type UserProfile,
} from './user.service.js';

export interface CreateUserServiceOptions {
  pool: Pool;
  economyService: EconomyService;
  reminderService: ReminderService;
  taskService?: TaskService;
  studyService?: StudyService;
  rewardService?: RewardService;
  challengeService?: ChallengeAccountDeletion;
  wallNoteService?: WallNoteService;
  onAccountDeleted?: () => void;
  authGateway: AuthGateway;
  clock?: Clock;
  appBaseUrl: string;
}

/**
 * Factory keeping UserRepository internal to the user module (AGENTS.md §7).
 */
export function createUserService(options: CreateUserServiceOptions): UserService {
  const txManager = createTransactionManager(options.pool);
  const userRepository = new UserRepository(options.pool);
  return new UserService({
    txManager,
    userRepository,
    economyService: options.economyService,
    reminderService: options.reminderService,
    taskService: options.taskService,
    studyService: options.studyService,
    rewardService: options.rewardService,
    challengeService: options.challengeService,
    wallNoteService: options.wallNoteService,
    onAccountDeleted: options.onAccountDeleted,
    authGateway: options.authGateway,
    clock: options.clock ?? new SystemClock(),
    appBaseUrl: options.appBaseUrl,
  });
}
