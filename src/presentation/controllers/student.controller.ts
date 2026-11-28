import express, { type Request, type Response, type Router } from 'express';
import { DomainError, UnauthorizedError, ValidationError } from '../../shared/errors.js';
import type { RequestContext } from '../../shared/types.js';
import type { UserService } from '../../user/index.js';

function requireContext(req: Request): RequestContext {
  if (!req.context) {
    throw new UnauthorizedError();
  }
  return req.context;
}

/**
 * Read-only student lookup routes (FR-010, S14a):
 * GET /api/students/lookup?displayName=...
 * GET /api/students/display-names?ids=id1,id2
 *
 * Protected by auth middleware; never exposes email, timezone, or balances.
 */
export function createStudentRouter(userService: UserService): Router {
  const router = express.Router();

  router.get('/lookup', async (req: Request, res: Response) => {
    requireContext(req);
    const raw = req.query.displayName;
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new ValidationError('displayName query parameter is required');
    }
    const found = await userService.findActiveStudentByDisplayName(raw);
    if (!found) {
      throw new DomainError('STUDENT_NOT_FOUND', 'No Student with that display name', 404);
    }
    res.status(200).json(found);
  });

  router.get('/display-names', async (req: Request, res: Response) => {
    requireContext(req);
    const rawIds = req.query.ids;
    if (rawIds === undefined) {
      res.status(200).json({ names: {} });
      return;
    }
    if (typeof rawIds !== 'string') {
      throw new ValidationError('ids query parameter must be a comma-separated string');
    }
    const trimmed = rawIds.trim();
    if (trimmed.length === 0) {
      res.status(200).json({ names: {} });
      return;
    }
    const ids = trimmed.split(',').map((s) => s.trim());
    if (ids.some((s) => s.length === 0)) {
      throw new ValidationError('ids must not contain empty entries');
    }
    const names = await userService.getDisplayNames(ids);
    res.status(200).json({ names });
  });

  return router;
}
