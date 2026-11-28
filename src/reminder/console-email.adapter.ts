import {
  maskEmailForLogs,
  type EmailMessage,
  type EmailService,
} from './email.interface.js';

export type ConsoleEmailLogger = (line: string) => void;

/**
 * Development/demonstration EmailService adapter (ADR-005, ADR-006).
 * Default when EMAIL_ADAPTER=console. Never logs raw email addresses or secrets (AGENTS.md §5).
 */
export class ConsoleEmailService implements EmailService {
  private readonly log: ConsoleEmailLogger;

  constructor(log: ConsoleEmailLogger = (line) => console.info(line)) {
    this.log = log;
  }

  async send(message: EmailMessage): Promise<void> {
    const maskedTo = maskEmailForLogs(message.to);
    this.log(
      `[EmailService:console] Reminder sent to=${maskedTo} key=${message.idempotencyKey} subject="${message.subject}"`,
    );
  }
}
