import type { Response } from 'express';
import type { LeaderboardSnapshots } from '../../economy/index.js';
import { SystemClock, type Clock } from '../../shared/clock.js';
import { DOMAIN_CONFIG } from '../../shared/config.js';

export type LeaderboardQueryFn = (
  connectedUserIds: string[],
) => Promise<LeaderboardSnapshots>;

export interface SseClient {
  readonly userId: string;
  readonly res: Response;
}

/**
 * Coalesces committed Points changes into one READ COMMITTED query per tick.
 * The service returns a full, DTO-only snapshot for every connected viewer.
 */
export class LeaderboardBroadcaster {
  private readonly queryFn: LeaderboardQueryFn;
  private readonly clock: Clock;
  private readonly clients = new Set<SseClient>();
  private dirty = false;
  private dirtySince: Date | null = null;
  private queryRunning = false;
  private readonly tickInterval: ReturnType<typeof setInterval>;
  private _rankingQueryCount = 0;
  private _lastDeliveryLatencyMs: number | null = null;

  constructor(queryFn: LeaderboardQueryFn, clock: Clock = new SystemClock()) {
    this.queryFn = queryFn;
    this.clock = clock;
    this.tickInterval = setInterval(
      () => void this.tick(),
      DOMAIN_CONFIG.LEADERBOARD_TICK_MS,
    );
  }

  markDirty(committedAt: Date = this.clock.now()): void {
    if (!this.dirtySince || committedAt < this.dirtySince) {
      this.dirtySince = committedAt;
    }
    this.dirty = true;
  }

  addClient(client: SseClient): void {
    this.clients.add(client);
    this.markDirty();
  }

  removeClient(client: SseClient): void {
    this.clients.delete(client);
  }

  get clientCount(): number {
    return this.clients.size;
  }

  get rankingQueryCount(): number {
    return this._rankingQueryCount;
  }

  /** Server-side measurement from the first coalesced commit to the last SSE write. */
  get lastDeliveryLatencyMs(): number | null {
    return this._lastDeliveryLatencyMs;
  }

  shutdown(): void {
    clearInterval(this.tickInterval);
    for (const client of this.clients) {
      if (!client.res.destroyed && !client.res.writableEnded) {
        client.res.end();
      }
    }
    this.clients.clear();
  }

  private async tick(): Promise<void> {
    if (!this.dirty || this.queryRunning || this.clients.size === 0) {
      return;
    }

    const clients = Array.from(this.clients);
    const connectedUserIds = [...new Set(clients.map((client) => client.userId))];
    const dirtySince = this.dirtySince ?? this.clock.now();
    this.dirty = false;
    this.dirtySince = null;
    this.queryRunning = true;
    this._rankingQueryCount += 1;

    try {
      const snapshots = await this.queryFn(connectedUserIds);
      for (const client of clients) {
        if (
          this.clients.has(client) &&
          !client.res.destroyed &&
          !client.res.writableEnded
        ) {
          client.res.write(
            `data: ${JSON.stringify({ rows: snapshots[client.userId] ?? [] })}\n\n`,
          );
          this._lastDeliveryLatencyMs = Math.max(
            0,
            this.clock.now().getTime() - dirtySince.getTime(),
          );
        }
      }
    } catch (error) {
      this.markDirty(dirtySince);
      console.error('[LeaderboardBroadcaster] snapshot failed:', error);
    } finally {
      this.queryRunning = false;
    }
  }
}
