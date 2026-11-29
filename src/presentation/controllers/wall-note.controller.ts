import express, { type Request, type Response, type Router } from 'express';
import type { WallNote, WallNoteService } from '../../wall-note/index.js';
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

function readNoteIdParam(req: Request): string {
  const raw = req.params.id;
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new ValidationError('Wall note id is required');
  }
  return raw;
}

function toNoteResponse(note: WallNote) {
  return {
    id: note.id,
    text: note.text,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
  };
}

export function createWallNoteRouter(wallNoteService: WallNoteService): Router {
  const router = express.Router();

  router.get('/', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const notes = await wallNoteService.listNotes(ctx.userId);
    res.status(200).json({ notes: notes.map(toNoteResponse) });
  });

  router.post('/', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const body = readBodyObject(req);
    assertAllowedFields(body, ['text']);
    const text = readRequiredString(body, 'text');
    const note = await wallNoteService.createNote(ctx.userId, { text });
    res.status(201).json(toNoteResponse(note));
  });

  router.patch('/:id', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const noteId = readNoteIdParam(req);
    const body = readBodyObject(req);
    assertAllowedFields(body, ['text']);
    const text = readRequiredString(body, 'text');
    const note = await wallNoteService.updateNote(ctx.userId, noteId, { text });
    res.status(200).json(toNoteResponse(note));
  });

  router.delete('/:id', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const noteId = readNoteIdParam(req);
    if (req.body !== undefined) {
      const body = readBodyObject(req);
      assertAllowedFields(body, []);
    }
    await wallNoteService.deleteNote(ctx.userId, noteId);
    res.status(204).send();
  });

  return router;
}
