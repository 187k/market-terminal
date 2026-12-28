import {
  available,
  unavailable,
  type InstrumentInfo,
  type LiquidationEvent,
  type MarketField,
  type TradeEvent,
} from '@mip/core';
import { num, putNumbers, splitBase } from '../base/symbols.js';

/** Bitget V2 `/api/v2/mix/market/contracts` row (fields we use). */
export interface BitgetContract {
  symbol: string;
  baseCoin: string;
  quoteCoin: string;
  symbolType: string;
  symbolStatus: string;
  isRwa?: string;
  pricePlace?: string;
  priceEndStep?: string;
  maxLever?: string;
  sizeMultiplier?: string;
  minTradeNum?: string;
  minTradeUSDT?: string;
  launchTime?: string;
  fundInterval?: string;
}

/** Tradable crypto USDT perpetuals; `isRwa = YES` marks stock / commodity contracts. */
export function isCryptoUsdtPerp(c: BitgetContract): boolean {
  return (
    c.symbolType === 'perpetual' && c.symbolStatus === 'normal' && c.quoteCoin === 'USDT' && c.isRwa !== 'YES'
  );
}

export function toInstrument(c: BitgetContract): InstrumentInfo {
  const { asset, multiplier } = splitBase(c.baseCoin);
  const places = num(c.pricePlace);
  const step = num(c.priceEndStep) ?? 1;
  const lev = num(c.maxLever);
  const launch = num(c.launchTime);
  return {
    exchange: 'bitget',
    symbol: c.symbol,
    base: c.baseCoin,
    asset,
    multiplier,
    quote: c.quoteCoin,
    contractSize: 1,
    tickSize: places === undefined ? null : step / 10 ** places,
    qtyStep: num(c.sizeMultiplier) ?? null,
    minQty: num(c.minTradeNum) ?? null,
    minNotional: num(c.minTradeUSDT) ?? null,
    maxLeverage: lev === undefined ? unavailable('not_received') : available(lev, Date.now()),
    indexKind: 'index',
    launchTime: launch ?? null,
    url: `https://www.bitget.com/futures/usdt/${c.symbol}`,
  };
}

/**
 * Ticker: REST `/market/tickers` row or WS `ticker` channel item (same field names).
 *
 * `holdingAmount` is open interest in base coin counting **both sides** (long + short) [L]:
 * on 2026-12-09 its one-minute and five-minute changes reached exactly 2.0× the traded volume
 * of the same window on many symbols (one-sided OI cannot exceed 1×; Bybit's documented
 * one-sided figure stayed below 1×), and its OI/turnover ratio was twice Bybit's. Halved here
 * so it is one side like every other exchange (docs/stage-7-improvements.md, task 0.5).
 */
export function parseTicker(t: Record<string, unknown>): Partial<Record<MarketField, number>> {
  return putNumbers<MarketField>({}, [
    ['last', t.lastPr],
    ['mark', t.markPrice],
    ['index', t.indexPrice],
    ['bid', t.bidPr],
    ['ask', t.askPr],
    ['bidSize', t.bidSz],
    ['askSize', t.askSz],
    ['openInterest', halve(t.holdingAmount)],
    ['fundingRate', t.fundingRate],
    ['nextFundingTime', t.nextFundingTime],
    ['turnover24h', t.quoteVolume],
  ]);
}

/** Half of a numeric value (string or number); undefined when it is not a finite number. */
function halve(raw: unknown): number | undefined {
  const n = num(raw);
  return n === undefined ? undefined : n / 2;
}

/** `/market/current-fund-rate` row: funding interval (hours) and next settlement. */
export function parseFundRate(r: Record<string, unknown>): Partial<Record<MarketField, number>> {
  return putNumbers<MarketField>({}, [
    ['fundingRate', r.fundingRate],
    ['fundingIntervalHours', r.fundingRateInterval],
    ['nextFundingTime', r.nextUpdate],
  ]);
}

/** `trade` channel items: ts, price, size (base coin), side = taker side. */
export function parseTrades(symbol: string, items: unknown): TradeEvent[] {
  if (!Array.isArray(items)) return [];
  const out: TradeEvent[] = [];
  for (const t of items as Record<string, unknown>[]) {
    const price = num(t.price);
    const size = num(t.size);
    const ts = num(t.ts);
    const side = t.side === 'buy' ? 'buy' : t.side === 'sell' ? 'sell' : null;
    if (price === undefined || size === undefined || ts === undefined || !side) continue;
    out.push({ exchange: 'bitget', symbol, ts, price, size, side });
  }
  return out;
}

/**
 * UTA public `liquidation` channel items (Bitget docs, Liquidation Channel): `side` is the
 * liquidated position's side ("buy" = long position, "sell" = short position), `amount` is the
 * liquidated value in quote coin, `price` the liquidation price. Size in base units is derived
 * as amount / price.
 */
export function parseLiquidations(items: unknown): LiquidationEvent[] {
  if (!Array.isArray(items)) return [];
  const out: LiquidationEvent[] = [];
  for (const t of items as Record<string, unknown>[]) {
    const price = num(t.price);
    const notional = num(t.amount);
    const ts = num(t.ts);
    const side = t.side === 'buy' ? 'long' : t.side === 'sell' ? 'short' : null;
    if (
      typeof t.symbol !== 'string' ||
      price === undefined ||
      price <= 0 ||
      notional === undefined ||
      notional <= 0 ||
      ts === undefined ||
      !side
    )
      continue;
    out.push({ exchange: 'bitget', symbol: t.symbol, ts, side, price, size: notional / price, notional });
  }
  return out;
}
