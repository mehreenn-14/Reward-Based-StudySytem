import express, { type Request, type Response, type Router } from 'express';
import type {
  ReminderFailureNotice,
  ReminderKind,
  ReminderSchedule,
  ReminderService,
} from '../../reminder/index.js';
import { UnauthorizedError, ValidationError } from '../../shared/errors.js';
import type { RequestContext } from '../../shared/types.js';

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

function readOptionalNullableString(
  body: Record<string, unknown>,
  field: string,
): string | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(body, field)) {
    return undefined;
  }
  const value = body[field];
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new ValidationError(`${field} must be a string`);
  }
  return value;
}

function readReminderIdParam(req: Request): string {
  const raw = req.params.id;
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new ValidationError('Reminder schedule id is required');
  }
  return raw;
}

function toScheduleResponse(schedule: ReminderSchedule) {
  return {
    id: schedule.id,
    kind: schedule.kind,
    localDate: schedule.localDate,
    localTime: schedule.localTime,
    timezone: schedule.timezone,
    message: schedule.message,
    active: schedule.active,
    nextDueAt: schedule.nextDueAt,
    createdAt: schedule.createdAt,
  };
}

function toNoticeResponse(notice: ReminderFailureNotice) {
  return {
    id: notice.id,
    scheduleId: notice.scheduleId,
    message: notice.message,
    dueAt: notice.dueAt,
    lastError: notice.lastError,
  };
}

/**
 * Email Reminder routes (FR-011, BR-020, AC-011, AC-021, ADR-001, ADR-005):
 * POST   /api/reminders
 * GET    /api/reminders
 * DELETE /api/reminders/:id
 * POST   /api/reminders/notices
 *
 * Protected by the S1 auth middleware and requireJsonMiddleware.
 * Passes userId, userTimezone, and userEmail from req.context into ReminderService.
 */
export function createReminderRouter(reminderService: ReminderService): Router {
  const router = express.Router();

  router.post('/', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const body = readBodyObject(req);
    assertAllowedFields(body, ['kind', 'localDate', 'localTime', 'message']);

    const rawKind = readRequiredString(body, 'kind');
    if (rawKind !== 'ONE_OFF' && rawKind !== 'DAILY') {
      throw new ValidationError('kind must be ONE_OFF or DAILY');
    }
    const kind: ReminderKind = rawKind;
    const localDate = readOptionalNullableString(body, 'localDate');
    const localTime = readRequiredString(body, 'localTime');
    const message = readRequiredString(body, 'message');

    const created = await reminderService.createSchedule(
      ctx.userId,
      ctx.userTimezone,
      ctx.userEmail,
      {
        kind,
        localDate,
        localTime,
        message,
      },
    );
    res.status(201).json(toScheduleResponse(created));
  });

  router.get('/', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const schedules = await reminderService.listSchedules(ctx.userId);
    res.status(200).json({
      reminders: schedules.map(toScheduleResponse),
    });
  });

  router.post('/notices', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const body = readBodyObject(req);
    assertAllowedFields(body, []);

    const notices = await reminderService.consumeFailureNotices(ctx.userId);
    res.status(200).json({
      notices: notices.map(toNoticeResponse),
    });
  });

  router.delete('/:id', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const scheduleId = readReminderIdParam(req);
    if (req.body !== undefined) {
      const body = readBodyObject(req);
      assertAllowedFields(body, []);
    }

    await reminderService.deleteSchedule(ctx.userId, scheduleId);
    res.status(204).send();
  });

  return router;
}
