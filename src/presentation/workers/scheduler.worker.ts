import type { EconomyService } from '../../economy/index.js';
import type { ReminderService } from '../../reminder/index.js';
import type { Clock } from '../../shared/clock.js';
import { DOMAIN_CONFIG } from '../../shared/config.js';

export interface SchedulerDependencies {
  economyService: Pick<EconomyService, 'resetDue'>;
  reminderService: Pick<ReminderService, 'recordAlert'>;
  clock: Clock;
  settleDue?: () => Promise<void>;
  finalizeTimedOut?: () => Promise<void>;
}

export interface SchedulerWorkerHandle {
  stop(): void;
}

const noOpStep = async (): Promise<void> => undefined;

function logStepFailure(step: string): void {
  console.error(`[Scheduler] ${step} failed`);
}

/**
 * Builds an idempotent scheduler tick. Challenge settlement and study finalization remain
 * injectable extension points until their slices are available.
 */
export function createSchedulerTick(deps: SchedulerDependencies): () => Promise<void> {
  let alertedMonth = '';
  const alertedWallets = new Set<string>();

  const runStep = async (name: string, step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch {
      logStepFailure(name);
    }
  };

  return async (): Promise<void> => {
    await runStep('settleDue', deps.settleDue ?? noOpStep);

    await runStep('resetDue', async () => {
      const { skippedUserIds } = await deps.economyService.resetDue();
      const now = deps.clock.now();
      const monthStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
      const monthStart = new Date(monthStartMs).toISOString().slice(0, 10);
      const alertAfterMs =
        monthStartMs + DOMAIN_CONFIG.ECONOMY_RESET_ALERT_DELAY_MINUTES * 60_000;

      if (now.getTime() < alertAfterMs || skippedUserIds.length === 0) {
        return;
      }

      if (alertedMonth !== monthStart) {
        alertedMonth = monthStart;
        alertedWallets.clear();
      }

      for (const userId of skippedUserIds) {
        if (alertedWallets.has(userId)) {
          continue;
        }

        try {
          await deps.reminderService.recordAlert('SCHEDULER_WALLET_SKIPPED', {
            userId,
            monthStart,
          });
          alertedWallets.add(userId);
        } catch {
          logStepFailure('recordAlert');
        }
      }
    });

    await runStep('finalizeTimedOut', deps.finalizeTimedOut ?? noOpStep);
  };
}

/** Starts the scheduler with an immediate catch-up tick and non-overlapping minute ticks. */
export function startSchedulerWorker(
  deps: SchedulerDependencies,
  tickIntervalMs: number = DOMAIN_CONFIG.SCHEDULER_TICK_SECONDS * 1000,
): SchedulerWorkerHandle {
  let stopped = false;
  let running = false;
  const runTick = createSchedulerTick(deps);

  const executeTick = async (): Promise<void> => {
    if (stopped || running) {
      return;
    }

    running = true;
    try {
      await runTick();
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void executeTick();
  }, tickIntervalMs);
  timer.unref?.();
  void executeTick();

  return {
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}
