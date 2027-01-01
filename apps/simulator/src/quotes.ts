import { val, type MarketView, type SpotView, type ViewRow } from '@mip/bus';
import type { TopOfBook } from '@mip/analytics';
import { QUOTE_RATE_MAX_AGE_MS, type ExchangeId, type MarketKind, type QuoteRate } from '@mip/core';

/** One instrument's fresh prices, per asset unit in its own quote currency. */
export interface Quote {
  exchange: ExchangeId;
  symbol: string;
  market: MarketKind;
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

/** Bybit and Binance use one symbol for spot and perpetual, so spot has keys of its own. */
export const quoteKey = (exchange: string, symbol: string, market: MarketKind = 'perp') =>
  market === 'spot' ? `spot:${exchange}:${symbol}` : `${exchange}:${symbol}`;

/** Key of a leg or a quote. */
export const keyOf = (x: { exchange: string; symbol: string; market: MarketKind }) =>
  quoteKey(x.exchange, x.symbol, x.market);

/** "Bybit spot" in reasons and notes. */
export const placeOf = (x: { exchange: string; market?: MarketKind }) =>
  x.market === 'spot' ? `${x.exchange} spot` : x.exchange;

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
    market: 'perp',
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

/**
 * Fresh quotes of the spot pairs. A separate map: strategies that go through the perpetuals of a coin must
 * never meet a spot price among them.
 */
export function spotQuotesOf(view: SpotView): Quotes {
  const out = new Map<string, Quote>();
  for (const { instrument: i, fields } of view.rows) {
    const last = val(fields.last);
    const bid = val(fields.bid);
    const ask = val(fields.ask);
    if (last === null || bid === null || ask === null) continue;
    if (!(last > 0) || !(bid > 0) || ask < bid || !(i.multiplier > 0)) continue;
    const m = i.multiplier;
    const q: Quote = {
      exchange: i.exchange,
      symbol: i.symbol,
      market: 'spot',
      asset: i.assetSymbol,
      assetId: i.assetId,
      quote: i.quote,
      multiplier: m,
      contractSize: 1,
      last: last / m,
      bid: bid / m,
      ask: ask / m,
      mark: null,
      top: { bid, ask, bidSize: val(fields.bidSize), askSize: val(fields.askSize) },
      maxLeverage: null,
      lot: { qtyStep: i.qtyStep ?? null, minQty: i.minQty ?? null, minNotional: i.minNotional ?? null },
      fundingRate: null,
      nextFundingTime: null,
      fundingHours: null,
      openInterest: null,
      turnover24h: val(fields.turnover24h),
    };
    out.set(keyOf(q), q);
  }
  return out;
}

/** A spot pair and the perpetual of the same coin on the same exchange, both with fresh prices. */
export interface SpotPair {
  spot: Quote;
  perp: Quote;
}

export function spotPairsOf(view: SpotView, spot: Quotes, perps: Quotes): SpotPair[] {
  return view.rows.flatMap(({ instrument: i }) => {
    const s = spot.get(quoteKey(i.exchange, i.symbol, 'spot'));
    const p = perps.get(quoteKey(i.exchange, i.perp));
    return s && p ? [{ spot: s, perp: p }] : [];
  });
}

/** USDT per quote unit; null when the USDC rate is missing or old. */
export function fxOf(quote: string, rate: QuoteRate | null, now: number): number | null {
  if (quote === 'USDT') return 1;
  if (quote !== 'USDC' || !rate || now - rate.ts > QUOTE_RATE_MAX_AGE_MS || !(rate.rate > 0)) return null;
  return rate.rate;
}
