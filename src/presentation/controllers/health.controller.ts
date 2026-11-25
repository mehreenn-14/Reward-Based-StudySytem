import type { Request, Response } from 'express';

export type HealthChecker = () => Promise<boolean>;

/**
 * Health check controller.
 * Receives its health-check dependency via injection and never imports data-access or pg directly (ADR-001).
 */
export function createHealthController(checkHealth: HealthChecker) {
  return async function getHealth(_req: Request, res: Response): Promise<void> {
    const dbOk = await checkHealth();
    if (!dbOk) {
      res.status(503).json({ status: 'error', db: 'unreachable' });
      return;
    }
    res.status(200).json({ status: 'ok', db: 'ok' });
  };
}
