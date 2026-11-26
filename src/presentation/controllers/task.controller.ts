import express, { type Request, type Response, type Router } from 'express';
import { UnauthorizedError, ValidationError } from '../../shared/errors.js';
import type { RequestContext } from '../../shared/types.js';
import type { Task, TaskService } from '../../task/index.js';

function requireContext(req: Request): RequestContext {
  if (!req.context) {
    throw new UnauthorizedError();
  }
  return req.context;
}

function readBodyObject(req: Request): Record<string, unknown> {
  if (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body)) {
    throw new ValidationError('Request body must be a JSON object');
  }
  return req.body as Record<string, unknown>;
}

function assertAllowedFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(body)) {
    if (!allowedSet.has(key)) {
      throw new ValidationError(`Field "${key}" is not allowed`);
    }
  }
}

function readRequiredString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string') {
    throw new ValidationError(`${field} must be a string`);
  }
  return value;
}

function readTargetDate(body: Record<string, unknown>): string {
  const hasCamel = Object.prototype.hasOwnProperty.call(body, 'targetDate');
  const hasSnake = Object.prototype.hasOwnProperty.call(body, 'target_date');

  if (hasCamel && hasSnake) {
    throw new ValidationError('Provide either targetDate or target_date, not both');
  }
  if (hasCamel) {
    return readRequiredString(body, 'targetDate');
  }
  if (hasSnake) {
    return readRequiredString(body, 'target_date');
  }
  throw new ValidationError('targetDate must be a string');
}

function readTaskIdParam(req: Request): string {
  const raw = req.params.id;
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new ValidationError('Task id is required');
  }
  return raw;
}

function toTaskResponse(task: Task) {
  return {
    id: task.id,
    title: task.title,
    priority: task.priority,
    targetDate: task.targetDate,
    isCompleted: task.isCompleted,
    status: task.status,
    createdAt: task.createdAt,
  };
}

/**
 * Task routes (FR-001, FR-002, FR-003, FR-006, FR-012, BR-006, BR-013, BR-014, BR-022, ADR-001, ADR-002, ADR-003):
 * POST  /api/tasks
 * GET   /api/tasks
 * PATCH /api/tasks/:id/priority
 * PATCH /api/tasks/:id/target-date
 * POST  /api/tasks/:id/complete
 *
 * Protected by the S1 auth middleware and requireJsonMiddleware.
 * Passes userId and userTimezone from req.context into TaskService as explicit parameters.
 */
export function createTaskRouter(taskService: TaskService): Router {
  const router = express.Router();

  router.post('/', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const body = readBodyObject(req);
    assertAllowedFields(body, ['title', 'targetDate', 'target_date', 'priority']);

    const title = readRequiredString(body, 'title');
    const targetDate = readTargetDate(body);
    const priority = readRequiredString(body, 'priority');

    const created = await taskService.createTask(ctx.userId, ctx.userTimezone, {
      title,
      targetDate,
      priority,
    });
    res.status(201).json(toTaskResponse(created));
  });

  router.get('/', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const tasks = await taskService.listTasks(ctx.userId, ctx.userTimezone);
    res.status(200).json({
      tasks: tasks.map(toTaskResponse),
    });
  });

  router.patch('/:id/priority', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const taskId = readTaskIdParam(req);
    const body = readBodyObject(req);
    assertAllowedFields(body, ['priority']);

    const priority = readRequiredString(body, 'priority');
    const updated = await taskService.changePriority(
      ctx.userId,
      ctx.userTimezone,
      taskId,
      priority,
    );
    res.status(200).json(toTaskResponse(updated));
  });

  router.patch('/:id/target-date', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const taskId = readTaskIdParam(req);
    const body = readBodyObject(req);
    assertAllowedFields(body, ['targetDate', 'target_date']);

    const targetDate = readTargetDate(body);
    const updated = await taskService.changeTargetDate(
      ctx.userId,
      ctx.userTimezone,
      taskId,
      targetDate,
    );
    res.status(200).json(toTaskResponse(updated));
  });

  router.post('/:id/complete', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const taskId = readTaskIdParam(req);
    if (req.body !== undefined) {
      const body = readBodyObject(req);
      assertAllowedFields(body, []);
    }

    const completed = await taskService.completeTask(ctx.userId, ctx.userTimezone, taskId);
    res.status(200).json(toTaskResponse(completed));
  });

  return router;
}
