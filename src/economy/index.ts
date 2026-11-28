export {
  InsufficientCoins,
  InsufficientPoints,
  InvalidEconomyAmount,
  WalletNotFound,
  type AppliedResult,
  type AwardInput,
  type ChallengeEscrowInput,
  type ChallengeSettlementOutcome,
  type EconomyService,
  type LeaderboardRow,
  type LeaderboardSnapshots,
  type PointsChangedEvent,
  type PointsChangedHandler,
  type ResetDueResult,
  type SpendCoinsInput,
  type WalletBalances,
} from './economy.interface.js';

export {
  PgEconomyService,
  taskAwardFor,
} from './economy.service.js';
export { InMemoryEconomyService } from './economy.stub.js';
