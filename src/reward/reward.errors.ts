import { DomainError } from '../shared/errors.js';

export class GoalNotFoundError extends DomainError {
  constructor(message = 'Long-term goal not found') {
    super('GOAL_NOT_FOUND', message, 404);
  }
}
