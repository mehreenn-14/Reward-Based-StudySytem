import { DomainError } from '../shared/errors.js';
import { DOMAIN_CONFIG } from '../shared/config.js';

export class WallNoteNotFoundError extends DomainError {
  constructor() {
    super('WALL_NOTE_NOT_FOUND', 'Wall note not found', 404);
  }
}

export class WallNoteLimitReachedError extends DomainError {
  constructor() {
    super(
      'WALL_NOTE_LIMIT_REACHED',
      `You can keep up to ${DOMAIN_CONFIG.WALL_NOTE_MAX_PER_STUDENT} wall notes`,
      409,
    );
  }
}

export class WallNoteAccountUnavailableError extends DomainError {
  constructor() {
    super('WALL_NOTE_ACCOUNT_UNAVAILABLE', 'Active account not found', 404);
  }
}
