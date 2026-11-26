import type { TransactionManager } from '../data-access/tx.js';
import { DOMAIN_CONFIG } from '../shared/config.js';
import { ValidationError } from '../shared/errors.js';
import { RewardNotFoundError } from './reward.errors.js';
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

export interface RewardServiceDependencies {
  txManager: TransactionManager;
  rewardRepository: RewardRepository;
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

function toReward(record: RewardRecord): Reward {
  return {
    id: record.id,
    title: record.title,
    cost: record.cost,
    createdAt: record.createdAt.toISOString(),
  };
}

/**
 * RewardService (FR-013, BR-016, AC-016, ADR-001).
 * Owns rewards (each Student's Reward Store) exclusively.
 * S8 implements Reward Store management only (no purchase logic or Economy calls).
 */
export class RewardService {
  private readonly txManager: TransactionManager;
  private readonly rewardRepository: RewardRepository;

  constructor(deps: RewardServiceDependencies) {
    this.txManager = deps.txManager;
    this.rewardRepository = deps.rewardRepository;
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
}
