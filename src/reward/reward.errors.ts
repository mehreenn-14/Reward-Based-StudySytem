import { DomainError } from '../shared/errors.js';

export class RewardNotFoundError extends DomainError {
  constructor(message = 'Reward not found') {
    super('REWARD_NOT_FOUND', message, 404);
  }
}
