import {
  available,
  unavailable,
  type InstrumentInfo,
  type LiquidationEvent,
  type MarketField,
  type TradeEvent,
} from '@mip/core';
import type { BusinessError } from '../base/rest-client.js';
import { num, putNumbers, splitBase } from '../base/symbols.js';

/** An error inside an HTTP 200 body (`code` other than "0"), for swaps and spot alike. */
export function okxBodyError(body: unknown): BusinessError | null {
  const b = body as { code?: unknown; msg?: string } | null;
  if (!b || typeof b.code !== 'string' || b.code === '0') return null;
  // 50011: rate limit reached; 50061: too many requests for this sub-account / IP
  const limited = b.code === '50011' || b.code === '50061';
  return { code: Number(b.code), message: b.msg ?? '', ...(limited ? { kind: 'rate_limited' } : {}) };
}

/**
 * OKX API v5, USDT-margined perpetual swaps (Stage 7, Phase 3, task 3.4). Payloads recorded
 * 2026-12-10 in `fixtures/` (`npm run record -- okx`). Sizes are in contracts everywhere and are
 * converted with `ctVal × ctMult` (base units per contract).
 */

/** `/api/v5/public/instruments?instType=SWAP` row (fields we use). */
export interface OkxInstrument {
  instId: string;
  instType: string;
  instFamily?: string;
  uly?: string;
  ctVal: string;
  ctMult?: string;
  ctValCcy?: string;
  ctType?: string;
  settleCcy?: string;
  state?: string;
  /** `normal`, or `pre_market` for pre-market contracts. */
  ruleType?: string;
  /** 1 = crypto; other values are stocks, commodities, forex, bonds ([D] instruments docs). */
  instCategory?: string;
  lever?: string;
  tickSz?: string;
  /** Order step and minimum, contracts. */
  lotSz?: string;
  minSz?: string;
  listTime?: string;
}

/** Live crypto USDT-margined linear swaps; anything else (USDC, inverse, TradFi, pre-market) is excluded. */
export function isCryptoUsdtPerp(i: OkxInstrument): boolean {
  return (
    i.instType === 'SWAP' &&
    i.instId.endsWith('-USDT-SWAP') &&
    i.settleCcy === 'USDT' &&
    (i.ctType ?? 'linear') === 'linear' &&
    i.state === 'live' &&
    (i.ruleType ?? 'normal') === 'normal' &&
    (i.instCategory ?? '1') === '1'
  );
}

/** Base units per contract. */
export function contractSizeOf(i: OkxInstrument): number | undefined {
  const v = num(i.ctVal);
  const m = num(i.ctMult) ?? 1;
  return v !== undefined && v > 0 && m > 0 ? v * m : undefined;
}

export function toInstrument(i: OkxInstrument): InstrumentInfo | null {
  const size = contractSizeOf(i);
  if (size === undefined) return null;
  // Prices are per unit of ctValCcy (e.g. one PEPE), so a 1000-prefixed base never occurs; splitBase
  // still runs so an unexpected prefix would be normalised like on the other exchanges.
  const base = i.ctValCcy || i.instId.slice(0, -'-USDT-SWAP'.length);
  const { asset, multiplier } = splitBase(base);
  const lev = num(i.lever);
  const lot = num(i.lotSz);
  const min = num(i.minSz);
  const listed = num(i.listTime);
  return {
    exchange: 'okx',
    symbol: i.instId,
    base,
    asset,
    multiplier,
    quote: 'USDT',
    contractSize: size,
    qtyStep: lot === undefined ? null : lot * size,
    minQty: min === undefined ? null : min * size,
    minNotional: null,
    tickSize: num(i.tickSz) ?? null,
    maxLeverage: lev === undefined ? unavailable('not_received') : available(lev, Date.now()),
    indexKind: 'index',
    launchTime: listed ?? null,
    url: `https://www.okx.com/trade-swap/${i.instId.toLowerCase()}`,
  };
}

/** The index instrument of a swap: "BTC-USDT-SWAP" → "BTC-USDT". */
export const indexIdOf = (instId: string): string => instId.replace(/-SWAP$/, '');

/**
 * `tickers` (REST or WS): last, best bid / ask with sizes in contracts, 24 h volume. OKX sends no
 * 24 h turnover in the quote currency: `volCcy24h` is base units, so turnover is derived as
 * volCcy24h × last (an approximation; the capability says so).
 */
export function parseTicker(
  t: Record<string, unknown>,
  contractSize: number,
): Partial<Record<MarketField, number>> {
  const out = putNumbers<MarketField>({}, [
    ['last', t.last],
    ['bid', t.bidPx],
    ['ask', t.askPx],
  ]);
  const bidSz = num(t.bidSz);
  const askSz = num(t.askSz);
  if (bidSz !== undefined) out.bidSize = bidSz * contractSize;
  if (askSz !== undefined) out.askSize = askSz * contractSize;
  const volBase = num(t.volCcy24h);
  const last = num(t.last);
  if (volBase !== undefined && last !== undefined) out.turnover24h = volBase * last;
  return out;
}

/** `mark-price`: markPx. */
export function parseMark(r: Record<string, unknown>): Partial<Record<MarketField, number>> {
  return putNumbers<MarketField>({}, [['mark', r.markPx]]);
}

/** `index-tickers`: idxPx (keyed by the index id, e.g. BTC-USDT). */
export function parseIndex(r: Record<string, unknown>): Partial<Record<MarketField, number>> {
  return putNumbers<MarketField>({}, [['index', r.idxPx]]);
}

/**
 * `open-interest`: `oiCcy` is the open interest in the contract currency (base units), i.e.
 * `oi` (contracts) × ctVal. One side or both is not stated in the docs [?]; OKX is listed in
 * `OI_SIDES_UNCONFIRMED` until compared against other venues.
 */
export function parseOpenInterest(r: Record<string, unknown>): Partial<Record<MarketField, number>> {
  return putNumbers<MarketField>({}, [['openInterest', r.oiCcy]]);
}

/**
 * `funding-rate`: `fundingRate` is the current period's rate, settled at `fundingTime` ("method":
 * "current_period"); `prevFundingTime` is the previous settlement, so the interval is their gap
 * (OKX runs 8 h, 4 h and 1 h contracts). Without `prevFundingTime` the gap to `nextFundingTime`
 * is used.
 */
export function parseFunding(r: Record<string, unknown>): Partial<Record<MarketField, number>> {
  const out = putNumbers<MarketField>({}, [
    ['fundingRate', r.fundingRate],
    ['nextFundingTime', r.fundingTime],
  ]);
  const at = num(r.fundingTime);
  const prev = num(r.prevFundingTime);
  const after = num(r.nextFundingTime);
  const gap =
    at !== undefined && prev !== undefined && at > prev
      ? at - prev
      : at !== undefined && after !== undefined && after > at
        ? after - at
        : undefined;
  if (gap !== undefined) {
    const hours = Math.round(gap / 3_600_000);
    if (hours >= 1 && hours <= 24) out.fundingIntervalHours = hours;
  }
  return out;
}

/**
 * `trades` items: px, sz (contracts), side (taker side), ts. One item may aggregate several fills
 * of one taker order at one price (`count`); the size is their sum, so volume is unaffected.
 */
export function parseTrades(items: unknown, sizeOf: (instId: string) => number | undefined): TradeEvent[] {
  if (!Array.isArray(items)) return [];
  const out: TradeEvent[] = [];
  for (const t of items as Record<string, unknown>[]) {
    const instId = typeof t.instId === 'string' ? t.instId : null;
    const size = instId ? sizeOf(instId) : undefined;
    const price = num(t.px);
    const sz = num(t.sz);
    const ts = num(t.ts);
    const side = t.side === 'buy' ? 'buy' : t.side === 'sell' ? 'sell' : null;
    if (!instId || size === undefined || price === undefined || sz === undefined || ts === undefined || !side)
      continue;
    out.push({ exchange: 'okx', symbol: instId, ts, price, size: sz * size, side });
  }
  return out;
}

/** Liquidations reported more than this before receipt are a replay (sent again on (re)subscribe). */
export const LIQUIDATION_REPLAY_MS = 30_000;

/**
 * `liquidation-orders` (instType SWAP) items: instId with `details` [{side, posSide, bkPx, sz, ts}].
 * `posSide` is the liquidated position (`long` / `short`); in net mode it is `net` and the order
 * side tells it (`sell` closes a long). `sz` is in contracts; the price is the bankruptcy price.
 * On subscribe OKX repeats the latest liquidation per contract, which may be hours old
 * (observed 2026-12-10), so events older than LIQUIDATION_REPLAY_MS at receipt are dropped.
 */
export function parseLiquidations(
  items: unknown,
  sizeOf: (instId: string) => number | undefined,
  receivedAt: number,
): LiquidationEvent[] {
  if (!Array.isArray(items)) return [];
  const out: LiquidationEvent[] = [];
  for (const it of items as Record<string, unknown>[]) {
    const instId = typeof it.instId === 'string' ? it.instId : null;
    const size = instId ? sizeOf(instId) : undefined;
    if (!instId || size === undefined || !Array.isArray(it.details)) continue;
    for (const d of it.details as Record<string, unknown>[]) {
      const price = num(d.bkPx);
      const sz = num(d.sz);
      const ts = num(d.ts);
      const side =
        d.posSide === 'long' || (d.posSide === 'net' && d.side === 'sell')
          ? 'long'
          : d.posSide === 'short' || (d.posSide === 'net' && d.side === 'buy')
            ? 'short'
            : null;
      if (price === undefined || price <= 0 || sz === undefined || sz <= 0 || ts === undefined || !side)
        continue;
      if (receivedAt - ts > LIQUIDATION_REPLAY_MS) continue;
      const base = sz * size;
      out.push({ exchange: 'okx', symbol: instId, ts, side, price, size: base, notional: price * base });
    }
  }
  return out;
}
