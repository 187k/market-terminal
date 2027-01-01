// Execution and account rules of the backtest. Prices come from one-minute candles and the stored best
// bid and ask; there are no old order books, so the cost of a fill is assumed with a margin.
import { controlTrade, type ControlLeg, type ControlCandle, type Side } from '@mip/analytics';
import {
  DEFAULT_TAKER_FEES,
  SIM_RULES,
  type ExchangeId,
  type SimLevel,
  type SimPlan,
  type SimPlanOption,
  type SimSkipReason,
} from '@mip/core';
import { passedLevel } from '../../apps/simulator/src/broker.js';

/**
 * Added to half the spread of every fill, percent. Of the first 69 real virtual fills (2027-01-01) 90 %
 * cost at most this much more than half the spread of the stored snapshot; the median was 0.02 %.
 */
export const EXTRA_SLIPPAGE_PCT = 0.11;

export interface PastMarket {
  /** Half the bid–ask spread in percent from the newest snapshot at or before `at`; null = none fresh. */
  halfSpreadPct(exchange: string, symbol: string, at: number): number | null;
  /** Candles from `from` on, per contract base unit, oldest first. */
  candles(exchange: string, symbol: string, from: number): Promise<readonly ControlCandle[]>;
  funding(exchange: string, symbol: string, from: number): Promise<readonly { at: number; rate: number }[]>;
  multiplier(exchange: string, symbol: string): number | null;
  quote(exchange: string, symbol: string): string | null;
}

export interface PastTrade {
  exchange: ExchangeId;
  symbol: string;
  side: Side;
  entryAt: number;
  exitAt: number;
  reason: 'stop' | 'target' | 'time' | 'strategy';
  /** Percent of the first leg's notional, after all costs. */
  netPct: number;
  stopPct: number | null;
  targetPct: number | null;
  holdMs: number;
  legs: ControlLeg[];
}

export type Outcome =
  | { trade: PastTrade }
  | { skip: SimSkipReason; detail: string }
  /** It would have been entered, but the stored data ends before its exit: no result. */
  | { unfinished: string };

const pctOf = (level: SimLevel | null, entry: number): number | null =>
  level === null ? null : level.kind === 'pct' ? level.pct : (Math.abs(level.price - entry) / entry) * 100;

/** A level beyond the entry on the wrong side would be reached at once. */
function wrongSide(o: SimPlanOption, side: Side, entry: number): 'stop' | 'target' | null {
  if (o.stop?.kind === 'price' && (o.stop.price - entry) * side >= 0) return 'stop';
  if (o.target?.kind === 'price' && (o.target.price - entry) * side <= 0) return 'target';
  return null;
}

/**
 * Enters a plan at the first minute that opens at or after `entryAt`, on the exchange where entering is
 * cheapest (layer C4), and runs it to its exit with the same function as the controls.
 * `exitRuleAt` gives the time a strategy's own exit rule would have fired, if any.
 */
export async function runPlan(
  plan: SimPlan,
  entryAt: number,
  m: PastMarket,
  exitRuleAt: (o: SimPlanOption, from: number, to: number) => number | null = () => null,
): Promise<Outcome> {
  const options = plan.options ?? [
    { legs: plan.legs, stop: plan.stop, target: plan.target, refPrice: plan.refPrice },
  ];
  let problem: Outcome = { skip: 'rule', detail: 'the plan has no legs' };
  const usable: {
    o: SimPlanOption;
    cost: number;
    slippage: number[];
    entry: number;
    candles: ControlCandle[][];
  }[] = [];
  for (const o of options) {
    const first = o.legs[0];
    if (!first) continue;
    const slippage: number[] = [];
    const candles: ControlCandle[][] = [];
    let bad: Outcome | null = null;
    for (const l of o.legs) {
      const half = m.halfSpreadPct(l.exchange, l.symbol, entryAt);
      const all = await m.candles(l.exchange, l.symbol, entryAt);
      if (m.quote(l.exchange, l.symbol) !== 'USDT')
        bad = { skip: 'stale', detail: `no stored USDC rate for ${l.exchange}` };
      else if (half === null) bad = { skip: 'stale', detail: `no fresh price on ${l.exchange}` };
      else if (half + EXTRA_SLIPPAGE_PCT > SIM_RULES.maxEntrySlippagePct)
        bad = { skip: 'too_thin', detail: 'half the spread plus the assumed margin is over 0.3 %' };
      else if (!all[0] || all[0].openTime - entryAt > 2 * 60_000)
        bad = { unfinished: 'no candles at the entry' };
      if (bad) break;
      slippage.push(half! + EXTRA_SLIPPAGE_PCT);
      candles.push([...all]);
    }
    if (bad) {
      problem = bad;
      continue;
    }
    const entry = candles[0]![0]!.open / (m.multiplier(first.exchange, first.symbol) ?? 1);
    const passed = passedLevel(o, first.side, entry) ?? wrongSide(o, first.side, entry);
    if (passed) {
      problem = { skip: 'rule', detail: `the price passed the ${passed} before the entry` };
      continue;
    }
    usable.push({
      o,
      entry,
      slippage,
      candles,
      cost: slippage[0]! + DEFAULT_TAKER_FEES[first.exchange] * 100,
    });
  }
  const best = usable.sort((a, b) => a.cost - b.cost)[0];
  if (!best) return problem;
  const first = best.o.legs[0]!;
  const planned = plan.holdMs ?? (plan.exitAt ?? entryAt) - entryAt;
  if (planned <= 0) return { skip: 'rule', detail: 'the exit time has already passed' };
  // Without candles for the whole holding time there is no result, even if a stop was hit before they end:
  // counting only the trades that ended early would show nothing but the losing ones.
  if (best.candles.some((c) => c.at(-1)!.openTime < entryAt + planned))
    return { unfinished: 'the stored candles end before the planned exit' };
  const rule = exitRuleAt(best.o, entryAt, entryAt + planned);
  const holdMs = rule === null ? planned : rule - entryAt;
  const legs: ControlLeg[] = [];
  for (const [i, l] of best.o.legs.entries())
    legs.push({
      side: l.side,
      weight: l.notionalUsd / first.notionalUsd,
      candles: best.candles[i]!,
      feeRate: DEFAULT_TAKER_FEES[l.exchange],
      // Both fills: no better assumption for the exit than the entry's.
      slippagePct: 2 * best.slippage[i]!,
      funding: await m.funding(l.exchange, l.symbol, entryAt),
    });
  const stopPct = pctOf(best.o.stop, best.entry);
  const targetPct = pctOf(best.o.target, best.entry);
  const r = controlTrade(legs, { entryAt, holdMs, stopPct, targetPct });
  if (!r) return { unfinished: 'the stored candles end before the exit' };
  return {
    trade: {
      exchange: first.exchange,
      symbol: first.symbol,
      side: first.side,
      entryAt,
      exitAt: r.exitAt,
      reason: r.reason === 'time' && rule !== null ? 'strategy' : r.reason,
      netPct: r.netPct,
      stopPct,
      targetPct,
      holdMs,
      legs,
    },
  };
}

/** Places of one virtual account: five trades, one per coin. */
export class Places {
  #open: { asset: string; until: number }[] = [];

  /** Why no trade may be opened at `at`, or null. */
  blocked(asset: string, at: number): string | null {
    this.#open = this.#open.filter((t) => t.until > at);
    if (this.#open.some((t) => t.asset === asset)) return `a trade on ${asset} is already open`;
    return this.#open.length >= SIM_RULES.maxOpenTrades ? '5 trades are already open' : null;
  }

  take(asset: string, until: number): void {
    this.#open.push({ asset, until });
  }
}
