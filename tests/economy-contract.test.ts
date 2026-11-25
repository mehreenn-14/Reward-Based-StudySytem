import { describe, expect, it } from 'vitest';
import {
  InMemoryEconomyService,
  InsufficientCoins,
  InsufficientPoints,
  type EconomyService,
} from '../src/economy/index.js';
import { FixedClock } from '../src/shared/clock.js';
import type { Tx } from '../src/shared/types.js';

const noopTx: Tx = {
  async query() {
    throw new Error('Stub does not execute SQL queries');
  },
  afterCommit() {
    // No-op in unit stub tests
  },
};

/**
 * Shared contract test suite for EconomyService (Key Check 3, ADR-002).
 * Both the S0 in-memory stub and the real S4 PostgreSQL EconomyService satisfy this interface.
 */
function runEconomyContractTests(
  label: string,
  createSubject: (clock: FixedClock) => {
    service: EconomyService;
    getBalances: (userId: string) => Promise<{
      pointsBalance: number;
      reservedPoints: number;
      coinsBalance: number;
    }>;
  },
) {
  describe(`EconomyService contract: ${label}`, () => {
    it('createWallet is idempotent on userId', async () => {
      const clock = new FixedClock('2026-11-25T10:00:00Z');
      const { service, getBalances } = createSubject(clock);

      await service.createWallet(noopTx, 'user-1');
      await service.createWallet(noopTx, 'user-1');

      expect(await getBalances('user-1')).toEqual({
        pointsBalance: 0,
        reservedPoints: 0,
        coinsBalance: 0,
      });
    });

    it('award credits balances once and duplicate key returns applied:false without error', async () => {
      const clock = new FixedClock('2026-11-25T10:00:00Z');
      const { service, getBalances } = createSubject(clock);
      await service.createWallet(noopTx, 'user-1');

      expect(await service.isProcessed(noopTx, 'task:user-1:t1')).toBe(false);

      const first = await service.award(noopTx, {
        userId: 'user-1',
        key: 'task:user-1:t1',
        points: 5,
        coins: 30,
        refType: 'TASK',
        refId: 't1',
      });
      expect(first).toEqual({ applied: true });
      expect(await service.isProcessed(noopTx, 'task:user-1:t1')).toBe(true);

      const duplicate = await service.award(noopTx, {
        userId: 'user-1',
        key: 'task:user-1:t1',
        points: 5,
        coins: 30,
        refType: 'TASK',
        refId: 't1',
      });
      expect(duplicate).toEqual({ applied: false });

      expect(await getBalances('user-1')).toEqual({
        pointsBalance: 5,
        reservedPoints: 0,
        coinsBalance: 30,
      });
    });

    it('spendCoins deducts once, rejects insufficient Coins with InsufficientCoins, and is idempotent per key', async () => {
      const clock = new FixedClock('2026-11-25T10:00:00Z');
      const { service, getBalances } = createSubject(clock);
      await service.createWallet(noopTx, 'user-1');
      await service.award(noopTx, {
        userId: 'user-1',
        key: 'task:user-1:seed',
        points: 5,
        coins: 20,
      });

      const firstSpend = await service.spendCoins(noopTx, {
        userId: 'user-1',
        key: 'purchase:user-1:req-1',
        coins: 15,
        refType: 'REWARD',
        refId: 'reward-1',
      });
      expect(firstSpend).toEqual({ applied: true });
      expect(await service.isProcessed(noopTx, 'purchase:user-1:req-1')).toBe(true);

      // Repeat with same request key changes nothing and does not throw even though only 5 Coins remain
      const repeatSpend = await service.spendCoins(noopTx, {
        userId: 'user-1',
        key: 'purchase:user-1:req-1',
        coins: 15,
        refType: 'REWARD',
        refId: 'reward-1',
      });
      expect(repeatSpend).toEqual({ applied: false });
      expect((await getBalances('user-1')).coinsBalance).toBe(5);

      // New request key with insufficient Coins throws InsufficientCoins
      await expect(
        service.spendCoins(noopTx, {
          userId: 'user-1',
          key: 'purchase:user-1:req-2',
          coins: 10,
          refType: 'REWARD',
          refId: 'reward-1',
        }),
      ).rejects.toThrow(InsufficientCoins);
      expect((await getBalances('user-1')).coinsBalance).toBe(5);
    });

    it('escrow, settleEscrow (winner and tie/cancel), earnedPoints, and resetDue obey the contract', async () => {
      const clock = new FixedClock('2026-11-25T10:00:00Z');
      const { service, getBalances } = createSubject(clock);
      await service.createWallet(noopTx, 'alice');
      await service.createWallet(noopTx, 'bob');

      await service.award(noopTx, {
        userId: 'alice',
        key: 'task:alice:1',
        points: 20,
        coins: 10,
      });
      await service.award(noopTx, {
        userId: 'bob',
        key: 'task:bob:1',
        points: 10,
        coins: 10,
      });

      const challenge = {
        challengeId: 'ch-1',
        senderId: 'alice',
        recipientId: 'bob',
        wager: 15,
      };
      await expect(service.escrow(noopTx, challenge)).rejects.toThrow(InsufficientPoints);

      const validChallenge = { ...challenge, wager: 10 };
      await service.escrow(noopTx, validChallenge);
      expect(await getBalances('alice')).toEqual({
        pointsBalance: 10,
        reservedPoints: 10,
        coinsBalance: 10,
      });

      // Reset skips wallets with reserved Points
      const resetWithStake = await service.resetDue();
      expect(resetWithStake.skippedUserIds.sort()).toEqual(['alice', 'bob']);

      // Award inside [from, to) window for earnedPoints
      const from = new Date('2026-11-25T10:30:00Z');
      clock.set('2026-11-25T11:00:00Z');
      await service.award(noopTx, {
        userId: 'alice',
        key: 'task:alice:2',
        points: 5,
        coins: 30,
      });
      const to = new Date('2026-11-25T12:00:00Z');
      expect(await service.earnedPoints(noopTx, 'alice', from, to)).toBe(5);

      // Settle with winner: winner receives 2x wager, loser reserve cleared
      await service.settleEscrow(noopTx, validChallenge, { type: 'WINNER', winnerId: 'alice' });
      expect(await getBalances('alice')).toEqual({
        pointsBalance: 35,
        reservedPoints: 0,
        coinsBalance: 40,
      });
      expect(await getBalances('bob')).toEqual({
        pointsBalance: 0,
        reservedPoints: 0,
        coinsBalance: 10,
      });

      // Tie/cancel refund check
      await service.award(noopTx, { userId: 'bob', key: 'task:bob:2', points: 10, coins: 0 });
      const ch2 = { challengeId: 'ch-2', senderId: 'alice', recipientId: 'bob', wager: 5 };
      await service.escrow(noopTx, ch2);
      await service.settleEscrow(noopTx, ch2, { type: 'TIE' });
      expect((await getBalances('alice')).pointsBalance).toBe(35);
      expect((await getBalances('bob')).pointsBalance).toBe(10);

      // Reset now clears points and preserves Coins
      const resetAfterSettle = await service.resetDue();
      expect(resetAfterSettle.skippedUserIds).toEqual([]);
      expect(await getBalances('alice')).toEqual({
        pointsBalance: 0,
        reservedPoints: 0,
        coinsBalance: 40,
      });
    });
  });
}

runEconomyContractTests('InMemoryEconomyService (S0 stub)', (clock) => {
  const stub = new InMemoryEconomyService(clock);
  return {
    service: stub,
    async getBalances(userId: string) {
      const state = stub.getWalletState(userId);
      if (!state) {
        throw new Error(`Missing wallet for ${userId}`);
      }
      return state;
    },
  };
});
