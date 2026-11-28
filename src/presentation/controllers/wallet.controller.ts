import express, { type Request, type Response, type Router } from 'express';
import type { EconomyService, WalletBalances } from '../../economy/index.js';
import { UnauthorizedError } from '../../shared/errors.js';
import type { RequestContext } from '../../shared/types.js';

function requireContext(req: Request): RequestContext {
  if (!req.context) {
    throw new UnauthorizedError();
  }
  return req.context;
}

function toWalletResponse(balances: WalletBalances) {
  return {
    points: balances.points,
    stakedPoints: balances.stakedPoints,
    totalPoints: balances.totalPoints,
    coins: balances.coins,
  };
}

/**
 * Wallet routes (FR-006, Glossary 12-16, ADR-001, ADR-002, ADR-004):
 * GET /api/wallet
 *
 * Protected by the S1 auth middleware (401 unauthenticated, 409 PROFILE_INCOMPLETE before setup).
 * Reads only the signed-in Student's own balances via req.context.userId; another Student's
 * wallet is never reachable.
 */
export function createWalletRouter(economyService: EconomyService): Router {
  const router = express.Router();

  router.get('/', async (req: Request, res: Response) => {
    const ctx = requireContext(req);
    const balances = await economyService.getBalances(ctx.userId);
    res.status(200).json(toWalletResponse(balances));
  });

  return router;
}
