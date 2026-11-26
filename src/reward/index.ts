import type { Pool } from 'pg';
import { createTransactionManager } from '../data-access/tx.js';
import { GoalRepository } from './goal.repository.js';
import { RewardService } from './reward.service.js';

export { GoalNotFoundError } from './reward.errors.js';
export {
  RewardService,
  type CreateGoalInput,
  type LongTermGoal,
  type UpdateGoalInput,
} from './reward.service.js';

export interface CreateRewardServiceOptions {
  pool: Pool;
}

/**
 * Factory keeping GoalRepository internal to the reward module (AGENTS.md §7).
 */
export function createRewardService(options: CreateRewardServiceOptions): RewardService {
  const txManager = createTransactionManager(options.pool);
  const goalRepository = new GoalRepository(options.pool);
  return new RewardService({
    txManager,
    goalRepository,
  });
}
