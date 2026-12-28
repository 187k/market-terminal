import type { Level } from './spread.js';

/**
 * Stage 8: arithmetic of the demo-trading broker. Pure functions shared by the live simulator, the
 * backtest and `npm run verify`. Conventions:
 *
 * - `side` is 1 for long and -1 for short;
 * - quantities are asset units and prices are per asset unit in the instrument's own quote currency
 *   (contract price ÷ multiplier, contract size × multiplier); order-book levels stay per contract
 *   base unit, as the exchanges send them;
 * - `fx` is USDT per quote unit (1 for USDT, the live USDC rate for Hyperliquid);
 * - USD amounts are signed from the account's view: positive = received.
 */

export type Side = 1 | -1;

// --- Money --------------------------------------------------------------------------------------

/** Postings carry 8 decimals (DECIMAL(28,8)); sums are taken on integers, so they are exact. */
const MONEY_SCALE = 100_000_000;

/** A USD amount rounded once to 8 decimals, as an integer count of 1e-8 USD. */
export function toMoney(x: number): bigint {
  if (!Number.isFinite(x)) throw new Error('money must be a finite number');
  return BigInt(Math.round(x * MONEY_SCALE));
}

/** "-12.34000000": the text PostgreSQL stores. */
export function moneyText(m: bigint): string {
  const neg = m < 0n;
  const digits = (neg ? -m : m).toString().padStart(9, '0');
  return `${neg ? '-' : ''}${digits.slice(0, -8)}.${digits.slice(-8)}`;
}

/** Parses a DECIMAL(28,8) text without going through floating point. */
export function parseMoney(text: string): bigint {
  const m = /^(-?)(\d+)(?:\.(\d{1,8}))?$/.exec(text.trim());
  if (!m) throw new Error(`not a money amount: ${text}`);
  const v = BigInt(m[2]!) * BigInt(MONEY_SCALE) + BigInt((m[3] ?? '').padEnd(8, '0'));
  return m[1] ? -v : v;
}

export const moneyNumber = (m: bigint): number => Number(m) / MONEY_SCALE;

// --- Size ---------------------------------------------------------------------------------------

export interface LotRules {
  /** Base units; null or absent = not published. */
  qtyStep?: number | null;
  minQty?: number | null;
  /** Quote currency. */
  minNotional?: number | null;
}

export type SizeResult =
  { ok: true; qty: number; stepKnown: boolean } | { ok: false; reason: 'below_minimum' | 'no_price' };

const floorToStep = (base: number, step: number) =>
  // The epsilon keeps an exact multiple from losing a step to floating point.
  Number((Math.floor(base / step + 1e-9) * step).toPrecision(12));

/**
 * Asset units for a notional, rounded down to the exchange's order step. `maxQty` caps the result
 * (the other leg of a pair on the same coin). Without a published step the size is not rounded and
 * `stepKnown` is false.
 */
export function sizeFor(x: {
  notionalUsd: number;
  /** Per asset unit, quote currency. */
  price: number;
  fx: number;
  multiplier: number;
  lot: LotRules;
  maxQty?: number;
}): SizeResult {
  if (!(x.price > 0) || !(x.fx > 0) || !(x.multiplier > 0)) return { ok: false, reason: 'no_price' };
  const wanted = Math.min(x.notionalUsd / (x.price * x.fx), x.maxQty ?? Number.POSITIVE_INFINITY);
  let base = wanted / x.multiplier;
  const step = x.lot.qtyStep ?? null;
  const stepKnown = step !== null && step > 0;
  if (stepKnown) base = floorToStep(base, step);
  if (!(base > 0) || base < (x.lot.minQty ?? 0) * (1 - 1e-9)) return { ok: false, reason: 'below_minimum' };
  if (base * x.price * x.multiplier < (x.lot.minNotional ?? 0)) return { ok: false, reason: 'below_minimum' };
  return { ok: true, qty: base * x.multiplier, stepKnown };
}

// --- Fills --------------------------------------------------------------------------------------

export interface TopOfBook {
  /** Per contract base unit; sizes in base units, null when the exchange sends none. */
  bid: number;
  ask: number;
  bidSize: number | null;
  askSize: number | null;
}

export type FillResult =
  | {
      ok: true;
      /** Per asset unit. */
      price: number;
      mid: number;
      /** Against the mid price, percent; positive = cost. */
      slippagePct: number;
      source: 'book' | 'top_of_book';
      /** Levels taken: [price, size] per base unit. */
      levels: [number, number][];
    }
  | { ok: false; reason: 'no_book' | 'too_thin' };

/**
 * A market order of `qty` asset units: the size-weighted price through the real order book. Without a
 * book the best level counts only when its size covers the whole order. A visible book thinner than
 * the order is `too_thin`: the rest of the price is unknown and is not guessed.
 */
export function takerFill(x: {
  /** 1 buys from the asks, -1 sells into the bids. */
  side: Side;
  qty: number;
  multiplier: number;
  book: { bids: readonly Level[]; asks: readonly Level[] } | null;
  top: TopOfBook | null;
}): FillResult {
  const base = x.qty / x.multiplier;
  const done = (
    price: number,
    bid: number,
    ask: number,
    source: 'book' | 'top_of_book',
    levels: [number, number][],
  ): FillResult => {
    const mid = (bid + ask) / 2;
    return {
      ok: true,
      price: price / x.multiplier,
      mid: mid / x.multiplier,
      slippagePct: ((x.side * (price - mid)) / mid) * 100,
      source,
      levels,
    };
  };
  const bestBid = x.book?.bids[0]?.[0];
  const bestAsk = x.book?.asks[0]?.[0];
  if (x.book && bestBid !== undefined && bestAsk !== undefined && bestBid > 0 && bestAsk >= bestBid) {
    let left = base;
    let cost = 0;
    const used: [number, number][] = [];
    for (const [price, size] of x.side === 1 ? x.book.asks : x.book.bids) {
      if (!(price > 0) || !(size > 0)) continue;
      const take = Math.min(size, left);
      used.push([price, take]);
      cost += price * take;
      left -= take;
      if (left <= base * 1e-9) return done(cost / (base - Math.max(left, 0)), bestBid, bestAsk, 'book', used);
    }
    return { ok: false, reason: 'too_thin' };
  }
  const t = x.top;
  if (!t || !(t.bid > 0) || t.ask < t.bid) return { ok: false, reason: 'no_book' };
  const size = x.side === 1 ? t.askSize : t.bidSize;
  if (size === null || size < base) return { ok: false, reason: 'no_book' };
  const price = x.side === 1 ? t.ask : t.bid;
  return done(price, t.bid, t.ask, 'top_of_book', [[price, base]]);
}

// --- Results ------------------------------------------------------------------------------------

/** Price result of one leg between two prices, USD. */
export const legGrossUsd = (side: Side, qty: number, entry: number, exit: number, fx: number): number =>
  side * qty * (exit - entry) * fx;

/** Taker fee of one fill, USD (a positive cost). */
export const fillFeeUsd = (qty: number, price: number, fx: number, rate: number): number =>
  qty * price * fx * rate;

/** What a fill lost against the mid price, USD (positive = cost; already inside the price result). */
export const fillSlippageUsd = (
  /** 1 = bought, -1 = sold. */
  orderSide: Side,
  qty: number,
  price: number,
  mid: number,
  fx: number,
): number => orderSide * qty * (price - mid) * fx;

/**
 * Funding of one settlement, USD: a positive rate takes from longs and gives to shorts. `mark` is per
 * contract base unit, as stored.
 */
export const fundingUsd = (
  side: Side,
  qty: number,
  multiplier: number,
  rate: number,
  mark: number,
  fx: number,
): number => {
  const v = -side * rate * qty * (mark / multiplier) * fx;
  return v === 0 ? 0 : v; // no negative zero
};

/** What closing one leg now would add: price result at the closing side minus the exit fee. */
export function openLegPnlUsd(x: {
  side: Side;
  qty: number;
  entry: number;
  /** Per asset unit: a long closes at the bid, a short at the ask. */
  bid: number;
  ask: number;
  fx: number;
  feeRate: number;
}): number {
  const exit = x.side === 1 ? x.bid : x.ask;
  return legGrossUsd(x.side, x.qty, x.entry, exit, x.fx) - fillFeeUsd(x.qty, exit, x.fx, x.feeRate);
}

// --- Margin and liquidation ---------------------------------------------------------------------

/**
 * Maintenance margin rate assumed for a virtual position. The exchanges' real tables are tiered and
 * not all public; 1 ÷ maximum leverage is the whole initial margin at that leverage, about twice the
 * usual maintenance rate, so liquidation comes earlier than it really would. Unknown maximum: 10 %.
 */
export function assumedMaintenanceRate(maxLeverage: number | null): number {
  if (maxLeverage === null || !(maxLeverage > 0)) return 0.1;
  return Math.max(0.01, 1 / maxLeverage);
}

export interface IsolatedLeg {
  side: Side;
  qty: number;
  entry: number;
  /** Isolated margin in quote currency, after funding paid or received. */
  margin: number;
  feeRate: number;
}

/** Mark price at which margin plus open result only covers maintenance margin and the closing fee. */
export function isolatedLiquidationPrice(x: IsolatedLeg & { maintenanceRate: number }): number {
  const k = x.maintenanceRate + x.feeRate;
  const p =
    x.side === 1
      ? (x.qty * x.entry - x.margin) / (x.qty * (1 - k))
      : (x.qty * x.entry + x.margin) / (x.qty * (1 + k));
  return Math.max(0, p);
}

/** Exit price at which result and closing fee use up the whole margin: the most the leg can lose. */
export function isolatedBankruptcyPrice(x: IsolatedLeg): number {
  const p =
    x.side === 1
      ? (x.qty * x.entry - x.margin) / (x.qty * (1 - x.feeRate))
      : (x.qty * x.entry + x.margin) / (x.qty * (1 + x.feeRate));
  return Math.max(0, p);
}

/** Whether the mark price has reached the liquidation price. */
export const isLiquidated = (side: Side, mark: number, liqPrice: number): boolean =>
  side === 1 ? mark <= liqPrice : mark >= liqPrice;

// --- Stops, targets, gaps -----------------------------------------------------------------------

/** Price of a level given as a distance from the entry, percent. */
export const levelFromPct = (kind: 'stop' | 'target', side: Side, entry: number, pct: number): number =>
  entry * (1 + ((kind === 'stop' ? -side : side) * pct) / 100);

/** Stop before target when both are reached at once (a price jump, or one candle). */
export function levelHit(
  side: Side,
  low: number,
  high: number,
  stop: number | null,
  target: number | null,
): 'stop' | 'target' | null {
  if (stop !== null && (side === 1 ? low <= stop : high >= stop)) return 'stop';
  if (target !== null && (side === 1 ? high >= target : low <= target)) return 'target';
  return null;
}

export interface GapCandle {
  /** Start of the minute, Unix ms. */
  openTime: number;
  /** Per asset unit. */
  high: number;
  low: number;
}

/** Minutes of [from, to] (both ends' minutes included) without a stored candle. */
export function missingMinutes(candles: readonly { openTime: number }[], from: number, to: number): number {
  const have = new Set(candles.map((c) => c.openTime));
  let missing = 0;
  for (let t = Math.floor(from / 60_000) * 60_000; t <= to; t += 60_000) if (!have.has(t)) missing++;
  return missing;
}

export interface GapExit {
  reason: 'stop' | 'target' | 'time' | 'liquidation';
  /** End of the minute it happened in. */
  at: number;
  /** Per asset unit, before the closing fee. */
  price: number;
}

/**
 * What would have closed a position while nobody was watching, from one-minute candles, always read
 * against the position: a stop fills at the minute's worst price, a target at its own price less the
 * slippage of the entry, the time limit at the worst price of its minute. A minute that touched both
 * stop and target counts as the stop. The loss is capped where the margin is gone.
 */
export function replayGap(
  candles: readonly GapCandle[],
  x: {
    side: Side;
    stop: number | null;
    target: number | null;
    expiresAt: number | null;
    liqPrice: number;
    bankruptcy: number;
    entrySlippagePct: number;
  },
): GapExit | null {
  const cap = (p: number) => (x.side === 1 ? Math.max(p, x.bankruptcy) : Math.min(p, x.bankruptcy));
  for (const c of [...candles].sort((a, b) => a.openTime - b.openTime)) {
    const at = c.openTime + 60_000;
    const worst = x.side === 1 ? c.low : c.high;
    const hit = levelHit(x.side, c.low, c.high, x.stop, x.target);
    if (hit === 'stop') return { reason: 'stop', at, price: cap(worst) };
    if (isLiquidated(x.side, worst, x.liqPrice)) return { reason: 'liquidation', at, price: x.bankruptcy };
    // The time limit falls inside this minute: its worst price, even if the target was touched too.
    if (x.expiresAt !== null && x.expiresAt < at)
      return { reason: 'time', at: x.expiresAt, price: cap(worst) };
    if (hit === 'target')
      return {
        reason: 'target',
        at,
        price: x.target! * (1 - (x.side * Math.max(0, x.entrySlippagePct)) / 100),
      };
  }
  return null;
}

/** Settlement times in (after, until], starting from the next known one. */
export function settlementTimes(next: number, intervalHours: number, after: number, until: number): number[] {
  const out: number[] = [];
  if (!(intervalHours > 0) || !Number.isFinite(next)) return out;
  for (let t = next; t <= until; t += intervalHours * 3_600_000) if (t > after) out.push(t);
  return out;
}

// --- Ledger -------------------------------------------------------------------------------------

/** Net of a trade from its postings: price result − fees + funding. */
export const tradeNet = (gross: bigint, fees: bigint, funding: bigint): bigint => gross - fees + funding;
