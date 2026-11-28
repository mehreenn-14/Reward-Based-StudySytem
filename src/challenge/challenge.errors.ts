import { DomainError } from '../shared/errors.js';

export class CannotChallengeSelfError extends DomainError {
  constructor(message = 'You cannot send a challenge to yourself') {
    super('CANNOT_CHALLENGE_SELF', message, 409);
  }
}

export class OpenChallengeExistsError extends DomainError {
  constructor(message = 'An open challenge already exists between you and this student') {
    super('OPEN_CHALLENGE_EXISTS', message, 409);
  }
}

export class StudentNotFoundError extends DomainError {
  constructor(message = 'No student found with that display name') {
    super('STUDENT_NOT_FOUND', message, 404);
  }
}

export class ChallengeNotFoundError extends DomainError {
  constructor(message = 'Challenge not found') {
    super('CHALLENGE_NOT_FOUND', message, 404);
  }
}

export class ChallengeStateInvalidError extends DomainError {
  constructor(message = 'Challenge cannot perform that action in its current state') {
    super('CHALLENGE_STATE_INVALID', message, 409);
  }
}

export class ChallengeExpiredError extends DomainError {
  constructor(message = 'Challenge deadline has already passed') {
    super('CHALLENGE_EXPIRED', message, 409);
  }
}
