export {
  InsufficientCoins,
  InsufficientPoints,
  WalletNotFound,
  type AppliedResult,
  type AwardInput,
  type ChallengeEscrowInput,
  type ChallengeSettlementOutcome,
  type EconomyService,
  type ResetDueResult,
  type SpendCoinsInput,
} from './economy.interface.js';

export { InMemoryEconomyService, type StubWalletState } from './economy.stub.js';
