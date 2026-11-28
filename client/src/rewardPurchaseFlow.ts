/**
 * Client-side Buy confirmation state and requestId helper (FR-008, BR-012, BR-016, AC-008, ADR-002).
 *
 * Guarantees:
 * - Opening a confirmation shows title and cost without sending any network request.
 * - Cancelling a confirmation clears state and sends nothing.
 * - Confirming generates a UUID requestId once for that confirmation and reuses the exact
 *   same requestId if the same confirmation is retried after a failure.
 * - While a purchase request is in flight, duplicate confirm clicks are ignored.
 * - Starting a new confirmation after success or cancel produces a new requestId.
 */

export interface RewardSummary {
  id: string;
  title: string;
  cost: number;
}

export interface PurchaseConfirmationState {
  reward: RewardSummary;
  requestId: string | null;
  inFlight: boolean;
  error: string | null;
}

export interface PurchaseApiResult {
  status: 'PURCHASED';
  requestId: string;
}

export type BuyRewardFn = (rewardId: string, requestId: string) => Promise<PurchaseApiResult>;
export type UuidGenerator = () => string;

export function generatePurchaseRequestId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw new Error('Secure random UUID generation is unavailable');
}

export function formatBuyErrorMessage(err: unknown): string {
  if (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'INSUFFICIENT_COINS'
  ) {
    return 'Not enough Coins to buy this reward.';
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return 'Could not complete purchase. Please try again.';
}

export class RewardPurchaseFlow {
  private state: PurchaseConfirmationState | null = null;
  private readonly buyFn: BuyRewardFn;
  private readonly generateUuid: UuidGenerator;

  constructor(buyFn: BuyRewardFn, generateUuid: UuidGenerator = generatePurchaseRequestId) {
    this.buyFn = buyFn;
    this.generateUuid = generateUuid;
  }

  getState(): PurchaseConfirmationState | null {
    return this.state ? { ...this.state, reward: { ...this.state.reward } } : null;
  }

  open(reward: RewardSummary): PurchaseConfirmationState {
    if (this.state?.inFlight) {
      return this.getState()!;
    }
    this.state = {
      reward: { id: reward.id, title: reward.title, cost: reward.cost },
      requestId: null,
      inFlight: false,
      error: null,
    };
    return this.getState()!;
  }

  cancel(): PurchaseConfirmationState | null {
    if (this.state?.inFlight) {
      return this.getState();
    }
    this.state = null;
    return null;
  }

  async confirm(): Promise<
    | { outcome: 'IGNORED' }
    | { outcome: 'PURCHASED'; reward: RewardSummary; requestId: string }
    | { outcome: 'ERROR'; message: string; requestId: string }
  > {
    if (!this.state || this.state.inFlight) {
      return { outcome: 'IGNORED' };
    }

    // Generate requestId once on the first Confirm for this confirmation; reuse it on retry.
    const requestId = this.state.requestId ?? this.generateUuid();
    const reward = { ...this.state.reward };
    this.state = {
      ...this.state,
      requestId,
      inFlight: true,
      error: null,
    };

    try {
      const res = await this.buyFn(reward.id, requestId);
      this.state = null;
      return {
        outcome: 'PURCHASED',
        reward,
        requestId: res.requestId,
      };
    } catch (err) {
      const message = formatBuyErrorMessage(err);
      if (this.state) {
        this.state = {
          ...this.state,
          requestId,
          inFlight: false,
          error: message,
        };
      }
      return {
        outcome: 'ERROR',
        message,
        requestId,
      };
    }
  }
}
