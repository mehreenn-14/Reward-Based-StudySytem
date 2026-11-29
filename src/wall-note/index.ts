import type { Pool } from 'pg';
import { createTransactionManager } from '../data-access/tx.js';
import { SystemClock, type Clock } from '../shared/clock.js';
import { WallNoteRepository } from './wall-note.repository.js';
import { WallNoteService } from './wall-note.service.js';

export {
  WallNoteAccountUnavailableError,
  WallNoteLimitReachedError,
  WallNoteNotFoundError,
} from './wall-note.errors.js';
export {
  WallNoteService,
  type WallNote,
  type WallNoteInput,
} from './wall-note.service.js';

export function createWallNoteService(pool: Pool, clock: Clock = new SystemClock()): WallNoteService {
  const txManager = createTransactionManager(pool);
  const wallNoteRepository = new WallNoteRepository(pool);
  return new WallNoteService({ txManager, wallNoteRepository, clock });
}
