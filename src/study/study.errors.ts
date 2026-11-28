import { DomainError } from '../shared/errors.js';

export class SessionAlreadyOpenError extends DomainError {
  constructor(message = 'An active or paused study session is already open') {
    super('SESSION_ALREADY_OPEN', message, 409);
  }
}

export class SessionNotFoundError extends DomainError {
  constructor(message = 'No open study session found') {
    super('SESSION_NOT_FOUND', message, 404);
  }
}

export class SessionStateInvalidError extends DomainError {
  constructor(message = 'Study session cannot perform that action in its current state') {
    super('SESSION_STATE_INVALID', message, 409);
  }
}

export class SessionDayEndedError extends DomainError {
  constructor(message = 'Paused study session cannot resume on a new local day and has been closed') {
    super('SESSION_DAY_ENDED', message, 409);
  }
}

export class ConfirmationNotDueError extends DomainError {
  constructor(message = 'Study session confirmation is not due yet') {
    super('CONFIRMATION_NOT_DUE', message, 409);
  }
}

export class ConfirmationTooLateError extends DomainError {
  constructor(message = 'Study session confirmation window expired and the session was stopped') {
    super('CONFIRMATION_TOO_LATE', message, 409);
  }
}
