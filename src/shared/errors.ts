/**
 * Base typed domain error mapped to HTTP status codes by Presentation error middleware.
 */
export class DomainError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus: number) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export class UnauthorizedError extends DomainError {
  constructor(message = 'Authentication required') {
    super('UNAUTHORIZED', message, 401);
  }
}

export class ProfileIncompleteError extends DomainError {
  constructor(message = 'Profile setup must be completed before accessing this resource') {
    super('PROFILE_INCOMPLETE', message, 409);
  }
}

export class ValidationError extends DomainError {
  constructor(message: string) {
    super('VALIDATION_ERROR', message, 400);
  }
}

export class UnsupportedMediaTypeError extends DomainError {
  constructor(message = 'Content-Type must be application/json') {
    super('UNSUPPORTED_MEDIA_TYPE', message, 415);
  }
}
