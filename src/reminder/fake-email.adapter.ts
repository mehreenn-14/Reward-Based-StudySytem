import type { EmailMessage, EmailService } from './email.interface.js';

export type FakeEmailSendHook = (message: EmailMessage) => void | Promise<void>;

/**
 * Deterministic in-memory EmailService for automated tests (no network calls).
 */
export class FakeEmailService implements EmailService {
  readonly sent: EmailMessage[] = [];
  private readonly queuedOutcomes: Array<Error | null> = [];
  private onSendHook: FakeEmailSendHook | null = null;

  setOnSendHook(hook: FakeEmailSendHook | null): void {
    this.onSendHook = hook;
  }

  queueError(error: Error): void {
    this.queuedOutcomes.push(error);
  }

  queueSuccess(): void {
    this.queuedOutcomes.push(null);
  }

  async send(message: EmailMessage): Promise<void> {
    if (this.onSendHook) {
      await this.onSendHook(message);
    }

    if (this.queuedOutcomes.length > 0) {
      const next = this.queuedOutcomes.shift() ?? null;
      if (next !== null) {
        throw next;
      }
    }

    this.sent.push({ ...message });
  }
}
