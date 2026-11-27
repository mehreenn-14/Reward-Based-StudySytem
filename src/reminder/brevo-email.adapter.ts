import { DOMAIN_CONFIG } from '../shared/config.js';
import {
  EmailSendError,
  type EmailMessage,
  type EmailService,
} from './email.interface.js';

export const BREVO_SEND_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';

const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404, 422]);

export interface BrevoEmailConfig {
  apiKey: string;
  senderEmail: string;
  senderName: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Brevo REST API adapter for EmailService (ADR-005, ADR-006).
 * Uses Node's built-in fetch with an AbortSignal timeout (no third-party email SDK).
 * Never logs or exposes API keys, headers, or recipient email addresses (AGENTS.md §5).
 */
export class BrevoEmailService implements EmailService {
  private readonly apiKey: string;
  private readonly senderEmail: string;
  private readonly senderName: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: BrevoEmailConfig) {
    if (!config.apiKey.trim()) {
      throw new Error('BrevoEmailService requires a non-empty BREVO_API_KEY');
    }
    if (!config.senderEmail.trim()) {
      throw new Error('BrevoEmailService requires a non-empty BREVO_SENDER_EMAIL');
    }

    this.apiKey = config.apiKey.trim();
    this.senderEmail = config.senderEmail.trim();
    this.senderName = config.senderName.trim() || 'Study Platform';
    this.timeoutMs = config.timeoutMs ?? DOMAIN_CONFIG.BREVO_TIMEOUT_MS;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async send(message: EmailMessage): Promise<void> {
    const payload = {
      sender: {
        email: this.senderEmail,
        name: this.senderName,
      },
      to: [{ email: message.to }],
      subject: message.subject,
      textContent: message.text,
      headers: {
        'X-Idempotency-Key': message.idempotencyKey,
      },
    };

    let response: Response;
    try {
      response = await this.fetchImpl(BREVO_SEND_ENDPOINT, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'api-key': this.apiKey,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new EmailSendError(
        isTimeout ? 'Email provider request timed out' : 'Email provider network failure',
        { permanent: false },
      );
    }

    if (response.ok) {
      return;
    }

    const status = response.status;
    let errorCode: string | undefined;
    try {
      const body = (await response.json()) as { code?: unknown };
      if (typeof body.code === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(body.code)) {
        errorCode = body.code;
      }
    } catch {
      // Ignore unparseable error bodies; never echo raw provider responses that could contain PII.
    }

    const suffix = errorCode ? ` (${errorCode})` : '';
    if (PERMANENT_HTTP_STATUSES.has(status)) {
      throw new EmailSendError(`Email provider rejected delivery: HTTP ${status}${suffix}`, {
        permanent: true,
        statusCode: status,
      });
    }

    throw new EmailSendError(`Email provider temporary error: HTTP ${status}${suffix}`, {
      permanent: false,
      statusCode: status,
    });
  }
}
