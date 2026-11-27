export {
  InsufficientCoins,
  InsufficientPoints,
  WalletNotFound,
  type AppliedResult,
  type AwardInput,
  type ChallengeEscrowInput,
  type ChallengeSettlementOutcome,
  type EconomyService,
  type LeaderboardRow,
  type LeaderboardSnapshots,
  type ResetDueResult,
  type SpendCoinsInput,
} from './economy.interface.js';

export {
  PgEconomyService,
  InvalidEconomyAmount,
  taskAwardFor,
  type PointsChangedEvent,
  type PointsChangedHandler,
} from './economy.service.js';
export { InMemoryEconomyService } from './economy.stub.js';
