import type { TransactionManager } from '../data-access/tx.js';
import type { Clock } from '../shared/clock.js';
import { DOMAIN_CONFIG } from '../shared/config.js';
import { ValidationError } from '../shared/errors.js';
import type { Tx } from '../shared/types.js';
import {
  WallNoteAccountUnavailableError,
  WallNoteLimitReachedError,
  WallNoteNotFoundError,
} from './wall-note.errors.js';
import type { WallNoteRecord, WallNoteRepository } from './wall-note.repository.js';

export interface WallNote {
  id: string;
  text: string;
  createdAt: string;
  updatedAt: string;
}

export interface WallNoteInput {
  text: string;
}

export interface WallNoteServiceDependencies {
  txManager: TransactionManager;
  wallNoteRepository: WallNoteRepository;
  clock: Clock;
}

function validateText(rawText: string): string {
  const text = rawText.trim();
  const length = Array.from(text).length;
  if (
    length < DOMAIN_CONFIG.WALL_NOTE_TEXT_MIN_LENGTH ||
    length > DOMAIN_CONFIG.WALL_NOTE_TEXT_MAX_LENGTH
  ) {
    throw new ValidationError(
      `Wall note text must be between ${DOMAIN_CONFIG.WALL_NOTE_TEXT_MIN_LENGTH} and ${DOMAIN_CONFIG.WALL_NOTE_TEXT_MAX_LENGTH} characters`,
    );
  }
  return text;
}

function toWallNote(record: WallNoteRecord): WallNote {
  return {
    id: record.id,
    text: record.text,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

export class WallNoteService {
  private readonly txManager: TransactionManager;
  private readonly wallNoteRepository: WallNoteRepository;
  private readonly clock: Clock;

  constructor(deps: WallNoteServiceDependencies) {
    this.txManager = deps.txManager;
    this.wallNoteRepository = deps.wallNoteRepository;
    this.clock = deps.clock;
  }

  async listNotes(userId: string): Promise<WallNote[]> {
    const notes = await this.wallNoteRepository.findAllByUserId(userId);
    return notes.map(toWallNote);
  }

  async createNote(userId: string, input: WallNoteInput): Promise<WallNote> {
    const text = validateText(input.text);
    const note = await this.txManager.run(async (tx) => {
      await this.requireActiveUser(tx, userId);
      await this.wallNoteRepository.lockNotesForUser(tx, userId);
      const count = await this.wallNoteRepository.countByUserId(tx, userId);
      if (count >= DOMAIN_CONFIG.WALL_NOTE_MAX_PER_STUDENT) {
        throw new WallNoteLimitReachedError();
      }
      return this.wallNoteRepository.create(tx, userId, text);
    });
    return toWallNote(note);
  }

  async updateNote(userId: string, noteId: string, input: WallNoteInput): Promise<WallNote> {
    const text = validateText(input.text);
    const note = await this.txManager.run(async (tx) => {
      await this.requireActiveUser(tx, userId);
      const updated = await this.wallNoteRepository.update(
        tx,
        noteId,
        userId,
        text,
        this.clock.now(),
      );
      if (!updated) {
        throw new WallNoteNotFoundError();
      }
      return updated;
    });
    return toWallNote(note);
  }

  async deleteNote(userId: string, noteId: string): Promise<void> {
    await this.txManager.run(async (tx) => {
      await this.requireActiveUser(tx, userId);
      const deleted = await this.wallNoteRepository.delete(tx, noteId, userId);
      if (!deleted) {
        throw new WallNoteNotFoundError();
      }
    });
  }

  async deleteAllForUser(tx: Tx, userId: string): Promise<void> {
    await this.wallNoteRepository.deleteAllForUser(tx, userId);
  }

  private async requireActiveUser(tx: Tx, userId: string): Promise<void> {
    const active = await this.wallNoteRepository.lockActiveUser(tx, userId);
    if (!active) {
      throw new WallNoteAccountUnavailableError();
    }
  }
}
