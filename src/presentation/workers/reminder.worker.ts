import type { ProcessRemindersResult, ReminderService } from '../../reminder/index.js';
import { DOMAIN_CONFIG } from '../../shared/config.js';

export interface ReminderWorkerTickResult extends ProcessRemindersResult {
  reaped: number;
}

export interface ReminderWorkerHandle {
  stop(): void;
}

/**
 * Presentation-layer startup sweep helper (ADR-001, ADR-005).
 * Delegates exclusively to ReminderService (never opens transactions or writes SQL).
 */
export async function runReminderWorkerStartup(reminderService: ReminderService): Promise<number> {
  return reminderService.runStartupSweep();
}

/**
 * Presentation-layer reminder worker tick (ADR-001, ADR-005).
 * Callable directly in tests without starting any background interval timer.
 */
export async function runReminderWorkerTick(
  reminderService: ReminderService,
): Promise<ReminderWorkerTickResult> {
  const reaped = await reminderService.reapExpiredLeases();
  const processed = await reminderService.processDueReminders();
  return {
    reaped,
    ...processed,
  };
}

/**
 * Starts the periodic reminder worker (started only from src/index.ts, never in tests).
 */
export function startReminderWorker(
  reminderService: ReminderService,
  tickIntervalMs: number = DOMAIN_CONFIG.REMINDER_WORKER_TICK_SECONDS * 1000,
): ReminderWorkerHandle {
  let stopped = false;
  let running = false;

  const executeTick = async (): Promise<void> => {
    if (stopped || running) {
      return;
    }
    running = true;
    try {
      await runReminderWorkerTick(reminderService);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      console.error(`[ReminderWorker] Tick failed: ${message}`);
    } finally {
      running = false;
    }
  };

  void (async () => {
    try {
      await runReminderWorkerStartup(reminderService);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      console.error(`[ReminderWorker] Startup sweep failed: ${message}`);
    }
    await executeTick();
  })();

  const timer = setInterval(() => {
    void executeTick();
  }, tickIntervalMs);
  timer.unref?.();

  return {
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}
