import { val, type MarketView, type ViewRow } from '@mip/bus';
import type { TopOfBook } from '@mip/analytics';
import { QUOTE_RATE_MAX_AGE_MS, type ExchangeId, type QuoteRate } from '@mip/core';

/** One instrument's fresh prices, per asset unit in its own quote currency. */
export interface Quote {
  exchange: ExchangeId;
  symbol: string;
  asset: string;
  /** Universe id of the coin: tickers are not unique. */
  assetId: string;
  quote: string;
  multiplier: number;
  contractSize: number;
  last: number;
  bid: number;
  ask: number;
  /** Null when only the mark is missing: liquidation cannot be checked then. */
  mark: number | null;
  /** The same best level per contract base unit, for fills without a book. */
  top: TopOfBook;
  maxLeverage: number | null;
  lot: { qtyStep: number | null; minQty: number | null; minNotional: number | null };
  fundingRate: number | null;
  nextFundingTime: number | null;
  fundingHours: number | null;
  /** Base units, one side. */
  openInterest: number | null;
  turnover24h: number | null;
}

export const quoteKey = (exchange: string, symbol: string) => `${exchange}:${symbol}`;

/** Null unless last, bid and ask are all fresh and the contract's units are known. */
export function quoteOf(r: ViewRow): Quote | null {
  const i = r.instrument;
  const last = val(r.fields.last);
  const bid = val(r.fields.bid);
  const ask = val(r.fields.ask);
  if (!i || last === null || bid === null || ask === null) return null;
  if (!(last > 0) || !(bid > 0) || ask < bid || !(i.multiplier > 0)) return null;
  const m = i.multiplier;
  const mark = val(r.fields.mark);
  return {
    exchange: r.exchange,
    symbol: r.symbol,
    asset: r.asset?.symbol ?? i.asset,
    assetId: r.asset?.id ?? `${r.exchange}:${r.symbol}`,
    quote: i.quote,
    multiplier: m,
    contractSize: i.contractSize,
    last: last / m,
    bid: bid / m,
    ask: ask / m,
    mark: mark !== null && mark > 0 ? mark / m : null,
    top: { bid, ask, bidSize: val(r.fields.bidSize), askSize: val(r.fields.askSize) },
    maxLeverage: i.maxLeverage?.available ? i.maxLeverage.value : null,
    lot: { qtyStep: i.qtyStep ?? null, minQty: i.minQty ?? null, minNotional: i.minNotional ?? null },
    fundingRate: val(r.fields.fundingRate),
    nextFundingTime: val(r.fields.nextFundingTime),
    fundingHours: val(r.fields.fundingIntervalHours),
    openInterest: val(r.fields.openInterest),
    turnover24h: val(r.fields.turnover24h),
  };
}

export type Quotes = ReadonlyMap<string, Quote>;

/** Fresh quotes by "exchange:symbol"; a stale or incomplete instrument is simply absent. */
export function quotesOf(view: MarketView): Quotes {
  const out = new Map<string, Quote>();
  if (view.unusable) return out;
  for (const r of view.rows) {
    const q = quoteOf(r);
    if (q) out.set(quoteKey(q.exchange, q.symbol), q);
  }
  return out;
}

/** USDT per quote unit; null when the USDC rate is missing or old. */
export function fxOf(quote: string, rate: QuoteRate | null, now: number): number | null {
  if (quote === 'USDT') return 1;
  if (quote !== 'USDC' || !rate || now - rate.ts > QUOTE_RATE_MAX_AGE_MS || !(rate.rate > 0)) return null;
  return rate.rate;
}
