import type { GapCandle } from '@mip/analytics';
import type {
  ExchangeId,
  MarketKind,
  SimExitReason,
  SimFeeSource,
  SimFillSource,
  SimFlag,
  SimPlan,
  SimSide,
  SimSkipReason,
} from '@mip/core';

/** One virtual account. Money is kept as integers of 1e-8 USD. */
export interface Account {
  id: number;
  variantId: string;
  version: number;
  paramsHash: string;
  delaySec: number;
  balance: bigint;
}

/** An exchange the broker looked at for the first leg, and what entering there would have cost. */
export interface VenueCheck {
  exchange: ExchangeId;
  symbol: string;
  /** Slippage against the mid price (half the spread included) plus the fee, percent; null = not usable. */
  costPct: number | null;
  note: string | null;
}

export interface NewIntent {
  accountId: number;
  dedupeKey: string;
  triggerId: string | null;
  asset: string;
  decidedAt: number;
  plannedAt: number;
  priority: number;
  plan: SimPlan;
  signal: unknown;
}

export interface Intent extends NewIntent {
  id: string;
}

export interface Fill {
  at: number;
  price: number;
  qty: number;
  mid: number | null;
  fx: number;
  notional: bigint;
  feeRate: number;
  feeSource: SimFeeSource;
  fee: bigint;
  slippagePct: number | null;
  slippage: bigint;
  source: SimFillSource;
  bookTs: number | null;
  levels: [number, number][];
}

export interface Leg {
  id: string;
  exchange: ExchangeId;
  symbol: string;
  /** A spot leg is paid in full: no leverage, no liquidation, no funding. */
  market: MarketKind;
  asset: string;
  quote: string;
  side: SimSide;
  qty: number;
  multiplier: number;
  contractSize: number;
  leverage: number;
  margin: bigint;
  maintenanceRate: number;
  liqPrice: number;
  nextFundingAt: number | null;
  fundingHours: number | null;
  /** Funding booked so far (received positive): it changes the isolated margin. */
  funding: bigint;
  open: Fill;
}

export interface Trade {
  id: string;
  accountId: number;
  variantId: string;
  version: number;
  asset: string;
  openedAt: number;
  stop: number | null;
  target: number | null;
  expiresAt: number | null;
  notional: bigint;
  fees: bigint;
  slippage: bigint;
  funding: bigint;
  mfePct: number;
  maePct: number;
  flags: Set<SimFlag>;
  checkedAt: number;
  state: Record<string, unknown>;
  legs: Leg[];
}

/** A new trade as the broker hands it to the store (ids are filled in on return). */
export interface NewTrade extends Omit<Trade, 'id' | 'legs'> {
  intentId: string;
  paramsHash: string;
  decidedAt: number;
  plannedAt: number;
  reason: string;
  signal: unknown;
  venues: VenueCheck[];
  legs: Omit<Leg, 'id'>[];
}

export interface Closing {
  trade: Trade;
  at: number;
  reason: SimExitReason;
  detail: string | null;
  /** In the order of the trade's legs. */
  fills: Fill[];
  gross: bigint;
  closeFees: bigint;
}

export interface PendingFunding {
  id: string;
  settleAt: number;
  tradeId: string;
  accountId: number;
  legId: string;
  exchange: ExchangeId;
  symbol: string;
  quote: string;
  side: SimSide;
  qty: number;
  multiplier: number;
}

export interface FundingBooking {
  rate: number;
  mark: number;
  markSource: 'exchange' | 'snapshot' | 'candle';
  fx: number;
  amount: bigint;
}

export interface Settlement {
  at: number;
  rate: number;
  mark: number | null;
}

/** A closed trade whose funding is not final yet. */
export interface ProvisionalTrade {
  id: string;
  openedAt: number;
  closedAt: number;
  pending: number;
  missing: number;
  legs: { id: string; exchange: ExchangeId; symbol: string; market: MarketKind; known: number[] }[];
}

/** Persistence of the simulator (PostgreSQL in production, memory in tests). */
export interface SimStore {
  /** Stores intents not seen before (account + opportunity) and returns only the new ones. */
  addIntents(rows: readonly NewIntent[]): Promise<Intent[]>;
  /** Records opportunities a strategy looked at and declined, once per account. */
  addSkipped(rows: readonly NewIntent[], reason: SimSkipReason, detail: string, at: number): Promise<number>;
  pendingIntents(): Promise<Intent[]>;
  skip(intentId: string, reason: SimSkipReason, detail: string, at: number): Promise<void>;
  /** Trade, legs, opening fills and the account's opening fees, all or nothing. */
  openTrade(t: NewTrade): Promise<Trade>;
  openTrades(): Promise<Trade[]>;
  /** Closing fills, results and the account's balance, all or nothing. False = it was closed before. */
  closeTrade(c: Closing): Promise<boolean>;
  balance(accountId: number): Promise<bigint | null>;
  failTrade(t: Trade, at: number, detail: string): Promise<void>;
  /** Check time, excursions and flags of open trades. */
  touch(trades: readonly Trade[]): Promise<void>;
  addFunding(rows: readonly { legId: string; settleAt: number }[]): Promise<void>;
  saveFundingSchedule(leg: Leg): Promise<void>;
  pendingFunding(): Promise<PendingFunding[]>;
  /** Books a settlement on the row, the trade and the account, once. */
  bookFunding(p: PendingFunding, b: FundingBooking): Promise<boolean>;
  /** The settlement never took place (the schedule changed): the row goes. */
  dropFunding(id: string): Promise<void>;
  missFunding(p: PendingFunding): Promise<void>;
  provisionalTrades(): Promise<ProvisionalTrade[]>;
  finalize(tradeId: string, fundingMissing: boolean): Promise<void>;
  settlements(exchange: string, symbol: string, from: number, to: number): Promise<Settlement[]>;
  /** Newest settlement stored for an instrument. */
  lastSettlement(exchange: string, symbol: string): Promise<number | null>;
  /** Mark per base unit just before a time: snapshot, else the last price of the minute's candle. */
  markBefore(
    exchange: string,
    symbol: string,
    at: number,
  ): Promise<{ mark: number; source: 'snapshot' | 'candle' } | null>;
  /** One-minute candles with openTime in [from, to], per contract base unit. */
  candles(
    exchange: string,
    symbol: string,
    from: number,
    to: number,
    market?: MarketKind,
  ): Promise<GapCandle[]>;
  /** Whether a finding ended after `since`. */
  findingEnded(scanner: string, findingKey: string, since: number): Promise<boolean>;
  addEquity(
    rows: readonly {
      accountId: number;
      at: number;
      balance: bigint;
      openPnl: bigint | null;
      openTrades: number;
    }[],
  ): Promise<void>;
}
