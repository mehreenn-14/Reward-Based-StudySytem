import type { TransactionManager } from '../data-access/tx.js';
import { DOMAIN_CONFIG } from '../shared/config.js';
import { ValidationError } from '../shared/errors.js';
import type { GoalRecord, GoalRepository } from './goal.repository.js';
import { GoalNotFoundError } from './reward.errors.js';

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
  goalRepository: GoalRepository;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function toLongTermGoal(record: GoalRecord): LongTermGoal {
  return {
    id: record.id,
    text: record.text,
    createdAt: record.createdAt.toISOString(),
  };
}

/**
 * RewardService (FR-014, AC-017, Glossary 4, ADR-001).
 * Owns rewards and long_term_goals exclusively.
 * Long-Term Goals are free text with no completion state, no Points, no Coins, and no Economy calls.
 */
export class RewardService {
  private readonly txManager: TransactionManager;
  private readonly goalRepository: GoalRepository;

  constructor(deps: RewardServiceDependencies) {
    this.txManager = deps.txManager;
    this.goalRepository = deps.goalRepository;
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
}
