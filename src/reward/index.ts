import type { Pool } from 'pg';
import { createTransactionManager } from '../data-access/tx.js';
import { RewardRepository } from './reward.repository.js';
import { RewardService } from './reward.service.js';

export { RewardNotFoundError } from './reward.errors.js';
export {
  PG_INTEGER_MAX,
  RewardService,
  type CreateRewardInput,
  type Reward,
  type UpdateRewardInput,
} from './reward.service.js';

export interface CreateRewardServiceOptions {
  pool: Pool;
}

/**
 * Factory keeping RewardRepository internal to the reward module (AGENTS.md §7).
 */
export function createRewardService(options: CreateRewardServiceOptions): RewardService {
  const txManager = createTransactionManager(options.pool);
  const rewardRepository = new RewardRepository(options.pool);
  return new RewardService({
    txManager,
    rewardRepository,
  });
}
