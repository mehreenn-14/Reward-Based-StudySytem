import type { Pool } from 'pg';
import { createTransactionManager, type TransactionManager } from '../data-access/tx.js';
import { SystemClock, type Clock } from '../shared/clock.js';
import type { EmailService } from './email.interface.js';
import { ReminderRepository } from './reminder.repository.js';
import { PgReminderService } from './reminder.service.js';

export { BrevoEmailService, BREVO_SEND_ENDPOINT, type BrevoEmailConfig } from './brevo-email.adapter.js';
export { ConsoleEmailService, type ConsoleEmailLogger } from './console-email.adapter.js';
export {
  EmailSendError,
  maskEmailForLogs,
  type EmailMessage,
  type EmailSendErrorOptions,
  type EmailService,
} from './email.interface.js';
export { FakeEmailService, type FakeEmailSendHook } from './fake-email.adapter.js';
export { ReminderLimitReachedError, ReminderNotFoundError } from './reminder.errors.js';
export type {
  CreateReminderScheduleInput,
  ProcessRemindersResult,
  ReminderFailureNotice,
  ReminderKind,
  ReminderSchedule,
  ReminderService,
  ReminderState,
  SystemAlert,
} from './reminder.interface.js';
export { PgReminderService } from './reminder.service.js';
export { NoopReminderService } from './reminder.stub.js';
export {
  buildReminderIdempotencyKey,
  computeNextDailyOccurrence,
  isValidLocalDate,
  isValidLocalTime,
  resolveLocalDateTimeToUtc,
} from './reminder.time.js';

export interface CreateReminderServiceOptions {
  pool: Pool;
  emailService: EmailService;
  clock?: Clock;
  txManager?: TransactionManager;
}

/**
 * Factory keeping ReminderRepository internal to the reminder module (AGENTS.md §7).
 */
export function createReminderService(options: CreateReminderServiceOptions): PgReminderService {
  const txManager = options.txManager ?? createTransactionManager(options.pool);
  const reminderRepository = new ReminderRepository(options.pool);
  return new PgReminderService({
    txManager,
    reminderRepository,
    emailService: options.emailService,
    clock: options.clock ?? new SystemClock(),
  });
}
