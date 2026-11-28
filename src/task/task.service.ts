import type { TransactionManager } from '../data-access/tx.js';
import type { EconomyService } from '../economy/index.js';
import type { Clock } from '../shared/clock.js';
import { DOMAIN_CONFIG } from '../shared/config.js';
import { ValidationError } from '../shared/errors.js';
import type { Tx } from '../shared/types.js';
import {
  TaskCompletedError,
  TaskNotFoundError,
  TaskNotPendingError,
} from './task.errors.js';
import type { TaskRecord, TaskRepository } from './task.repository.js';
import {
  deriveTaskStatus,
  formatLocalDate,
  isTaskPriority,
  isValidCalendarDate,
  TASK_PRIORITIES,
  type TaskPriority,
  type TaskStatus,
} from './task.status.js';

export interface Task {
  id: string;
  title: string;
  priority: TaskPriority;
  targetDate: string;
  isCompleted: boolean;
  status: TaskStatus;
  createdAt: string;
}

export interface CreateTaskInput {
  title: string;
  targetDate: string;
  priority: string;
}

export interface TaskServiceDependencies {
  txManager: TransactionManager;
  taskRepository: TaskRepository;
  economyService: EconomyService;
  clock: Clock;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validateTitle(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  if (
    trimmed.length < DOMAIN_CONFIG.TASK_TITLE_MIN_LENGTH ||
    trimmed.length > DOMAIN_CONFIG.TASK_TITLE_MAX_LENGTH
  ) {
    throw new ValidationError(
      `Task title must be between ${DOMAIN_CONFIG.TASK_TITLE_MIN_LENGTH} and ${DOMAIN_CONFIG.TASK_TITLE_MAX_LENGTH} characters`,
    );
  }
  return trimmed;
}

function validateTargetDate(rawDate: string): string {
  if (!isValidCalendarDate(rawDate)) {
    throw new ValidationError('targetDate must be a valid calendar date in YYYY-MM-DD format');
  }
  return rawDate;
}

function validatePriority(rawPriority: string): TaskPriority {
  if (!isTaskPriority(rawPriority)) {
    throw new ValidationError(`priority must be one of ${TASK_PRIORITIES.join(', ')}`);
  }
  return rawPriority;
}

function toTask(record: TaskRecord, localToday: string): Task {
  return {
    id: record.id,
    title: record.title,
    priority: record.priority,
    targetDate: record.targetDate,
    isCompleted: record.isCompleted,
    status: deriveTaskStatus(record.isCompleted, record.targetDate, localToday),
    createdAt: record.createdAt.toISOString(),
  };
}

/**
 * TaskService (FR-001, FR-002, FR-003, FR-006, FR-012, BR-002 to BR-004, BR-006, BR-013, BR-014,
 * BR-022, ADR-001, ADR-002, ADR-003).
 * Owns tasks exclusively. Receives userId and userTimezone from the request context
 * and never calls UserService. Calls only EconomyService.award inside its own transaction.
 */
export class TaskService {
  private readonly txManager: TransactionManager;
  private readonly taskRepository: TaskRepository;
  private readonly economyService: EconomyService;
  private readonly clock: Clock;

  constructor(deps: TaskServiceDependencies) {
    this.txManager = deps.txManager;
    this.taskRepository = deps.taskRepository;
    this.economyService = deps.economyService;
    this.clock = deps.clock;
  }

  async createTask(
    userId: string,
    userTimezone: string,
    input: CreateTaskInput,
  ): Promise<Task> {
    const title = validateTitle(input.title);
    const targetDate = validateTargetDate(input.targetDate);
    const priority = validatePriority(input.priority);
    const localToday = formatLocalDate(this.clock.now(), userTimezone);

    const record = await this.txManager.run((tx) =>
      this.taskRepository.create(tx, {
        userId,
        title,
        priority,
        targetDate,
      }),
    );

    return toTask(record, localToday);
  }

  async listTasks(userId: string, userTimezone: string): Promise<Task[]> {
    const localToday = formatLocalDate(this.clock.now(), userTimezone);
    const records = await this.taskRepository.findAllByUserId(userId);
    return records.map((record) => toTask(record, localToday));
  }

  /**
   * Changes the priority of a Task while it is Pending (FR-003, BR-014, BR-022).
   * Rejected for Overdue and completed Tasks.
   */
  async changePriority(
    userId: string,
    userTimezone: string,
    taskId: string,
    rawPriority: string,
  ): Promise<Task> {
    const priority = validatePriority(rawPriority);
    if (!UUID_PATTERN.test(taskId)) {
      throw new TaskNotFoundError();
    }

    const localToday = formatLocalDate(this.clock.now(), userTimezone);

    const updated = await this.txManager.run(async (tx) => {
      const existing = await this.taskRepository.findByIdForUserForUpdate(tx, taskId, userId);
      if (!existing) {
        throw new TaskNotFoundError();
      }
      if (existing.isCompleted) {
        throw new TaskCompletedError();
      }

      const status = deriveTaskStatus(existing.isCompleted, existing.targetDate, localToday);
      if (status !== 'Pending') {
        throw new TaskNotPendingError();
      }

      const next = await this.taskRepository.updatePriority(tx, taskId, userId, priority);
      if (!next) {
        throw new TaskCompletedError();
      }
      return next;
    });

    return toTask(updated, localToday);
  }

  /**
   * Changes the target date of any Task that is not completed (FR-003, BR-006, BR-022).
   * Moving an Overdue Task to today or later reverts its derived status to Pending.
   */
  async changeTargetDate(
    userId: string,
    userTimezone: string,
    taskId: string,
    rawTargetDate: string,
  ): Promise<Task> {
    const targetDate = validateTargetDate(rawTargetDate);
    if (!UUID_PATTERN.test(taskId)) {
      throw new TaskNotFoundError();
    }

    const localToday = formatLocalDate(this.clock.now(), userTimezone);

    const updated = await this.txManager.run(async (tx) => {
      const existing = await this.taskRepository.findByIdForUserForUpdate(tx, taskId, userId);
      if (!existing) {
        throw new TaskNotFoundError();
      }
      if (existing.isCompleted) {
        throw new TaskCompletedError();
      }

      const next = await this.taskRepository.updateTargetDate(tx, taskId, userId, targetDate);
      if (!next) {
        throw new TaskCompletedError();
      }
      return next;
    });

    return toTask(updated, localToday);
  }

  /**
   * Marks a Task as completed and awards Points and Coins in one atomic transaction
   * (FR-001, FR-006, BR-004, BR-013, BR-014, ADR-001, ADR-002).
   * Overdue Tasks can still be completed and earn the same amounts under the same award key.
   * Completion is irreversible; repeating completion is rejected with 409 without calling award.
   */
  async completeTask(userId: string, userTimezone: string, taskId: string): Promise<Task> {
    if (!UUID_PATTERN.test(taskId)) {
      throw new TaskNotFoundError();
    }

    const localToday = formatLocalDate(this.clock.now(), userTimezone);

    const completed = await this.txManager.run(async (tx) => {
      const existing = await this.taskRepository.findByIdForUserForUpdate(tx, taskId, userId);
      if (!existing) {
        throw new TaskNotFoundError();
      }
      if (existing.isCompleted) {
        throw new TaskCompletedError('Task is already completed');
      }

      const updated = await this.taskRepository.markCompleted(tx, taskId, userId);
      if (!updated) {
        throw new TaskCompletedError('Task is already completed');
      }

      const awardKey = `task:${userId}:${updated.id}`;
      const points = DOMAIN_CONFIG.TASK_POINTS;
      const coins = DOMAIN_CONFIG.TASK_COINS_BY_PRIORITY[updated.priority];

      await this.economyService.award(tx, {
        userId,
        key: awardKey,
        points,
        coins,
        refType: 'TASK',
        refId: updated.id,
      });

      return updated;
    });

    return toTask(completed, localToday);
  }

  /**
   * Removes all Tasks belonging to the Student inside UserService's account-deletion transaction
   * (AC-024, ADR-001, ADR-005).
   */
  async deleteAllForUser(tx: Tx, userId: string): Promise<void> {
    await this.taskRepository.deleteAllByUserId(tx, userId);
  }
}
