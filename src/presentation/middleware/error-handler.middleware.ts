import type { NextFunction, Request, Response } from 'express';
import { DomainError } from '../../shared/errors.js';

export function errorHandlerMiddleware(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof DomainError) {
    res.status(err.httpStatus).json({
      code: err.code,
      message: err.message,
    });
    return;
  }

  if (
    err instanceof SyntaxError &&
    'status' in err &&
    (err as SyntaxError & { status?: unknown }).status === 400
  ) {
    res.status(400).json({
      code: 'VALIDATION_ERROR',
      message: 'Invalid JSON request body',
    });
    return;
  }

  res.status(500).json({
    code: 'INTERNAL_ERROR',
    message: 'Internal server error',
  });
}
