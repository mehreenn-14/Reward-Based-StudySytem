import type { Pool } from 'pg';
import { createTransactionManager } from '../data-access/tx.js';
import type { EconomyService } from '../economy/index.js';
import { SystemClock, type Clock } from '../shared/clock.js';
import { TaskRepository } from './task.repository.js';
import { TaskService } from './task.service.js';

export {
  TaskCompletedError,
  TaskNotFoundError,
  TaskNotPendingError,
} from './task.errors.js';
export {
  TaskService,
  type CreateTaskInput,
  type Task,
} from './task.service.js';
export {
  deriveTaskStatus,
  formatLocalDate,
  isTaskPriority,
  isValidCalendarDate,
  TASK_PRIORITIES,
  type TaskPriority,
  type TaskStatus,
} from './task.status.js';

export interface CreateTaskServiceOptions {
  pool: Pool;
  economyService: EconomyService;
  clock?: Clock;
}

/**
 * Factory keeping TaskRepository internal to the task module (AGENTS.md §7).
 */
export function createTaskService(options: CreateTaskServiceOptions): TaskService {
  const txManager = createTransactionManager(options.pool);
  const taskRepository = new TaskRepository(options.pool);
  return new TaskService({
    txManager,
    taskRepository,
    economyService: options.economyService,
    clock: options.clock ?? new SystemClock(),
  });
}
