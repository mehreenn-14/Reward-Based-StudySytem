import { DOMAIN_CONFIG } from '../shared/config.js';
import { DomainError } from '../shared/errors.js';

export class ReminderNotFoundError extends DomainError {
  constructor(message = 'Reminder schedule not found') {
    super('REMINDER_NOT_FOUND', message, 404);
  }
}

export class ReminderLimitReachedError extends DomainError {
  constructor(
    message = `At most ${DOMAIN_CONFIG.REMINDER_MAX_SCHEDULES_PER_STUDENT} reminder schedules are allowed per student`,
  ) {
    super('REMINDER_LIMIT_REACHED', message, 409);
  }
}
