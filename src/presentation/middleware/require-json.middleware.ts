import type { NextFunction, Request, Response } from 'express';
import { UnsupportedMediaTypeError } from '../../shared/errors.js';

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * CSRF mitigation (ADR-005): state-changing routes accept only JSON requests.
 */
export function requireJsonMiddleware(req: Request, _res: Response, next: NextFunction): void {
  if (STATE_CHANGING_METHODS.has(req.method.toUpperCase())) {
    if (!req.is('application/json')) {
      next(new UnsupportedMediaTypeError());
      return;
    }
  }
  next();
}
