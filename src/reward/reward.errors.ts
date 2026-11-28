import { DomainError } from '../shared/errors.js';

export class RewardNotFoundError extends DomainError {
  constructor(message = 'Reward not found') {
    super('REWARD_NOT_FOUND', message, 404);
  }
}

export class GoalNotFoundError extends DomainError {
  constructor(message = 'Long-term goal not found') {
    super('GOAL_NOT_FOUND', message, 404);
  }
}
