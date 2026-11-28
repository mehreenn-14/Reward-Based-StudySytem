import type { TransactionManager } from '../data-access/tx.js';
import type { EconomyService } from '../economy/index.js';
import { DOMAIN_CONFIG } from '../shared/config.js';
import { ValidationError } from '../shared/errors.js';
import type { Tx } from '../shared/types.js';
import type { GoalRecord, GoalRepository } from './goal.repository.js';
import { GoalNotFoundError, RewardNotFoundError } from './reward.errors.js';
import type { RewardRecord, RewardRepository } from './reward.repository.js';

/**
 * Technical upper bound for PostgreSQL signed 32-bit INTEGER (2^31 - 1).
 * BR-016 sets no business maximum on Reward cost; values beyond INTEGER range are rejected with 400.
 */
export const PG_INTEGER_MAX = 2_147_483_647;

export interface Reward {
  id: string;
  title: string;
  cost: number;
  createdAt: string;
}

export interface CreateRewardInput {
  title: string;
  cost: number;
}

export interface UpdateRewardInput {
  title?: string;
  cost?: number;
}

export interface BuyRewardResult {
  status: 'PURCHASED';
  requestId: string;
}

export function buildPurchaseKey(userId: string, requestId: string): string {
  return `purchase:${userId}:${requestId}`;
}

export interface LongTermGoal {
  id: string;
  text: string;
  createdAt: string;
}

export interface CreateGoalInput {
  text: string;
}

export interface UpdateGoalInput {
  text: string;
}

export interface RewardServiceDependencies {
  txManager: TransactionManager;
  rewardRepository: RewardRepository;
  goalRepository: GoalRepository;
  economyService: EconomyService;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validateTitle(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  if (
    trimmed.length < DOMAIN_CONFIG.REWARD_TITLE_MIN_LENGTH ||
    trimmed.length > DOMAIN_CONFIG.REWARD_TITLE_MAX_LENGTH
  ) {
    throw new ValidationError(
      `Reward title must be between ${DOMAIN_CONFIG.REWARD_TITLE_MIN_LENGTH} and ${DOMAIN_CONFIG.REWARD_TITLE_MAX_LENGTH} characters`,
    );
  }
  return trimmed;
}

function validateCost(rawCost: number): number {
  if (typeof rawCost !== 'number' || !Number.isInteger(rawCost)) {
    throw new ValidationError('Reward cost must be a whole number');
  }
  if (rawCost < DOMAIN_CONFIG.REWARD_MIN_COST_COINS) {
    throw new ValidationError(
      `Reward cost must be at least ${DOMAIN_CONFIG.REWARD_MIN_COST_COINS} Coins`,
    );
  }
  if (rawCost > PG_INTEGER_MAX) {
    throw new ValidationError(`Reward cost must not exceed ${PG_INTEGER_MAX}`);
  }
  return rawCost;
}

function validateGoalText(rawText: string): string {
  const trimmed = rawText.trim();
  if (
    trimmed.length < DOMAIN_CONFIG.GOAL_TEXT_MIN_LENGTH ||
    trimmed.length > DOMAIN_CONFIG.GOAL_TEXT_MAX_LENGTH
  ) {
    throw new ValidationError(
      `Goal text must be between ${DOMAIN_CONFIG.GOAL_TEXT_MIN_LENGTH} and ${DOMAIN_CONFIG.GOAL_TEXT_MAX_LENGTH} characters`,
    );
  }
  return trimmed;
}

function toReward(record: RewardRecord): Reward {
  return {
    id: record.id,
    title: record.title,
    cost: record.cost,
    createdAt: record.createdAt.toISOString(),
  };
}

function toLongTermGoal(record: GoalRecord): LongTermGoal {
  return {
    id: record.id,
    text: record.text,
    createdAt: record.createdAt.toISOString(),
  };
}

/**
 * RewardService (FR-008, FR-013, FR-014, BR-012, BR-016, AC-008, AC-016, AC-017, Glossary 4 & 16-18, ADR-001, ADR-002).
 * Owns rewards (each Student's Reward Store) and long_term_goals exclusively.
 * Calls EconomyService only for Reward purchase idempotency check (isProcessed) and Coin deduction (spendCoins).
 */
export class RewardService {
  private readonly txManager: TransactionManager;
  private readonly rewardRepository: RewardRepository;
  private readonly goalRepository: GoalRepository;
  private readonly economyService: EconomyService;

  constructor(deps: RewardServiceDependencies) {
    this.txManager = deps.txManager;
    this.rewardRepository = deps.rewardRepository;
    this.goalRepository = deps.goalRepository;
    this.economyService = deps.economyService;
  }

  async createReward(userId: string, input: CreateRewardInput): Promise<Reward> {
    const title = validateTitle(input.title);
    const cost = validateCost(input.cost);

    const record = await this.txManager.run((tx) =>
      this.rewardRepository.create(tx, {
        userId,
        title,
        cost,
      }),
    );

    return toReward(record);
  }

  async listRewards(userId: string): Promise<Reward[]> {
    const records = await this.rewardRepository.findAllByUserId(userId);
    return records.map(toReward);
  }

  /**
   * Edits a Reward's title and/or cost at any time (FR-013, BR-016, AC-016).
   * A cost change applies only to later purchases (S9 reads the stored cost at purchase time).
   */
  async updateReward(
    userId: string,
    rewardId: string,
    input: UpdateRewardInput,
  ): Promise<Reward> {
    if (input.title === undefined && input.cost === undefined) {
      throw new ValidationError('At least one of title or cost must be provided');
    }

    const nextTitle = input.title !== undefined ? validateTitle(input.title) : undefined;
    const nextCost = input.cost !== undefined ? validateCost(input.cost) : undefined;

    if (!UUID_PATTERN.test(rewardId)) {
      throw new RewardNotFoundError();
    }

    const updated = await this.txManager.run(async (tx) => {
      const existing = await this.rewardRepository.findByIdForUserForUpdate(tx, rewardId, userId);
      if (!existing) {
        throw new RewardNotFoundError();
      }

      const saved = await this.rewardRepository.update(tx, rewardId, userId, {
        title: nextTitle ?? existing.title,
        cost: nextCost ?? existing.cost,
      });
      if (!saved) {
        throw new RewardNotFoundError();
      }
      return saved;
    });

    return toReward(updated);
  }

  /**
   * Deletes a Reward from the Student's Reward Store at any time (FR-013, BR-016, AC-016).
   */
  async deleteReward(userId: string, rewardId: string): Promise<void> {
    if (!UUID_PATTERN.test(rewardId)) {
      throw new RewardNotFoundError();
    }

    await this.txManager.run(async (tx) => {
      const deleted = await this.rewardRepository.delete(tx, rewardId, userId);
      if (!deleted) {
        throw new RewardNotFoundError();
      }
    });
  }

  /**
   * Buys a Reward from the Student's own Reward Store (FR-008, BR-012, BR-016, AC-008, ADR-001, ADR-002 ASR 3).
   * Orchestrates one transaction in exact ADR-002 order:
   * 1. Check EconomyService.isProcessed(tx, purchase_key) before reading rewards (repeat-safe even after delete).
   * 2. Read cost from the Student's own rewards row (never from client).
   * 3. Call EconomyService.spendCoins(tx, ...) with refType 'REWARD' and refId reward.id.
   * The Reward stays in the store and can be bought again with a new requestId.
   */
  async buyReward(
    userId: string,
    rewardId: string,
    rawRequestId: string,
  ): Promise<BuyRewardResult> {
    if (typeof rawRequestId !== 'string' || !UUID_PATTERN.test(rawRequestId)) {
      throw new ValidationError('requestId must be a valid UUID');
    }
    const requestId = rawRequestId.toLowerCase();

    if (!UUID_PATTERN.test(rewardId)) {
      throw new RewardNotFoundError();
    }

    const purchaseKey = buildPurchaseKey(userId, requestId);

    return this.txManager.run(async (tx) => {
      if (await this.economyService.isProcessed(tx, purchaseKey)) {
        return { status: 'PURCHASED', requestId };
      }

      const reward = await this.rewardRepository.findByIdForUser(tx, rewardId, userId);
      if (!reward) {
        throw new RewardNotFoundError();
      }

      await this.economyService.spendCoins(tx, {
        userId,
        key: purchaseKey,
        coins: reward.cost,
        refType: 'REWARD',
        refId: reward.id,
      });

      return { status: 'PURCHASED', requestId };
    });
  }

  async createGoal(userId: string, input: CreateGoalInput): Promise<LongTermGoal> {
    const text = validateGoalText(input.text);

    const record = await this.txManager.run((tx) =>
      this.goalRepository.create(tx, {
        userId,
        text,
      }),
    );

    return toLongTermGoal(record);
  }

  async listGoals(userId: string): Promise<LongTermGoal[]> {
    const records = await this.goalRepository.findAllByUserId(userId);
    return records.map(toLongTermGoal);
  }

  async updateGoal(
    userId: string,
    goalId: string,
    input: UpdateGoalInput,
  ): Promise<LongTermGoal> {
    const text = validateGoalText(input.text);

    if (!UUID_PATTERN.test(goalId)) {
      throw new GoalNotFoundError();
    }

    const updated = await this.txManager.run(async (tx) => {
      const existing = await this.goalRepository.findByIdForUserForUpdate(tx, goalId, userId);
      if (!existing) {
        throw new GoalNotFoundError();
      }

      const saved = await this.goalRepository.update(tx, goalId, userId, text);
      if (!saved) {
        throw new GoalNotFoundError();
      }
      return saved;
    });

    return toLongTermGoal(updated);
  }

  async deleteGoal(userId: string, goalId: string): Promise<void> {
    if (!UUID_PATTERN.test(goalId)) {
      throw new GoalNotFoundError();
    }

    await this.txManager.run(async (tx) => {
      const deleted = await this.goalRepository.delete(tx, goalId, userId);
      if (!deleted) {
        throw new GoalNotFoundError();
      }
    });
  }

  /**
   * Removes all Reward Store items and Long-Term Goals belonging to the Student inside
   * UserService's account-deletion transaction (AC-024, ADR-001, ADR-005).
   */
  async deleteAllForUser(tx: Tx, userId: string): Promise<void> {
    await this.rewardRepository.deleteAllByUserId(tx, userId);
    await this.goalRepository.deleteAllByUserId(tx, userId);
  }
}
