import type { Pool } from 'pg';
import { createTransactionManager } from '../data-access/tx.js';
import { GoalRepository } from './goal.repository.js';
import { RewardRepository } from './reward.repository.js';
import { RewardService } from './reward.service.js';

export { GoalNotFoundError, RewardNotFoundError } from './reward.errors.js';
export {
  PG_INTEGER_MAX,
  RewardService,
  type CreateGoalInput,
  type CreateRewardInput,
  type LongTermGoal,
  type Reward,
  type UpdateGoalInput,
  type UpdateRewardInput,
} from './reward.service.js';

export interface CreateRewardServiceOptions {
  pool: Pool;
}

/**
 * Factory keeping RewardRepository and GoalRepository internal to the reward module (AGENTS.md §7).
 */
export function createRewardService(options: CreateRewardServiceOptions): RewardService {
  const txManager = createTransactionManager(options.pool);
  const rewardRepository = new RewardRepository(options.pool);
  const goalRepository = new GoalRepository(options.pool);
  return new RewardService({
    txManager,
    rewardRepository,
    goalRepository,
  });
}
