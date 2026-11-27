/**
 * Service-layer EmailService boundary (ADR-001, ADR-005, ADR-006).
 * Only ReminderService may call EmailService.
 */

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  idempotencyKey: string;
}

export interface EmailSendErrorOptions {
  permanent: boolean;
  statusCode?: number;
}

/**
 * Typed delivery failure used by EmailService adapters so ReminderService can
 * distinguish retryable failures from permanent provider rejections (ADR-005).
 */
export class EmailSendError extends Error {
  readonly permanent: boolean;
  readonly statusCode?: number;

  constructor(message: string, options: EmailSendErrorOptions) {
    super(message);
    this.name = 'EmailSendError';
    this.permanent = options.permanent;
    this.statusCode = options.statusCode;
  }
}

export interface EmailService {
  send(message: EmailMessage): Promise<void>;
}

/**
 * Masks an email address so raw addresses are never printed in logs (AGENTS.md §5).
 */
export function maskEmailForLogs(email: string): string {
  const trimmed = email.trim();
  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0) {
    return '***';
  }
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  const visible = local.length > 1 ? local[0] : '*';
  return `${visible}***@${domain}`;
}
