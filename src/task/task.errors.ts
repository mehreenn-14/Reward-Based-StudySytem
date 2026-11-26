import { DomainError } from '../shared/errors.js';

export class TaskNotFoundError extends DomainError {
  constructor(message = 'Task not found') {
    super('TASK_NOT_FOUND', message, 404);
  }
}

export class TaskCompletedError extends DomainError {
  constructor(message = 'Completed tasks cannot be edited') {
    super('TASK_COMPLETED', message, 409);
  }
}

export class TaskNotPendingError extends DomainError {
  constructor(message = 'Task priority can only be changed while the task is Pending') {
    super('TASK_NOT_PENDING', message, 409);
  }
}
