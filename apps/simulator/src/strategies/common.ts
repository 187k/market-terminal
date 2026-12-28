import { SIM_RULES, type SimLevel, type SimPlan, type SimPlanOption, type SimSide } from '@mip/core';
import { MIN_BETA_MINUTES, sigmaPct, type StrategyContext } from '../context.js';
import type { Quote } from '../quotes.js';

export const MINUTE = 60_000;
export const HOUR = 3_600_000;

/** Universe id of BTC: it has no hedged version (it would hedge itself). */
export const isBtc = (q: Pick<Quote, 'asset'>) => q.asset === 'BTC';

const btcOn = (ctx: StrategyContext, exchange: string): Quote | null => {
  for (const q of ctx.quotes().values()) if (q.exchange === exchange && isBtc(q)) return q;
  return null;
};

/** Stop at a multiple of σ over a horizon, as a distance from the fill. No σ = no level. */
export function sigmaStop(
  ctx: StrategyContext,
  q: Quote,
  multiple: number,
  minutes: number,
): SimLevel | null {
  const s = ctx.sigma1m(q.exchange, q.symbol);
  return s === null ? null : { kind: 'pct', pct: multiple * sigmaPct(s, minutes) };
}

export interface Directional {
  /** Any instrument of the coin. */
  coin: Quote;
  side: SimSide;
  hedged: boolean;
  /** Levels on one exchange, or why the trade is not possible there. */
  levels: (q: Quote) => { stop: SimLevel | null; target?: SimLevel | null } | string;
  exitAt: number | null;
  holdMs: number | null;
  cancelOnEnd: SimPlan['cancelOnEnd'];
  /** Compare the price at the decision with the price at the entry. Off for entries planned far ahead. */
  usePriceCheck?: boolean;
  reason: string;
  state?: Record<string, unknown>;
}

/**
 * A directional trade offered on every suitable exchange of the coin (execution layer C4 picks one),
 * with the opposite BTC position in the hedged version (C1). Returns the reason when none is left.
 */
export async function directional(ctx: StrategyContext, d: Directional): Promise<SimPlan | string> {
  const options: SimPlanOption[] = [];
  const notes: string[] = [];
  for (const q of ctx.venuesOf(d.coin.assetId)) {
    if (ctx.lagging(q.assetId, q.exchange)) {
      notes.push(`${q.exchange}: usually moves later than the others`);
      continue;
    }
    const levels = d.levels(q);
    if (typeof levels === 'string') {
      notes.push(`${q.exchange}: ${levels}`);
      continue;
    }
    if (levels.stop === null) {
      notes.push(`${q.exchange}: no volatility for the stop`);
      continue;
    }
    const legs: SimPlanOption['legs'] = [
      { exchange: q.exchange, symbol: q.symbol, side: d.side, notionalUsd: SIM_RULES.notionalUsd },
    ];
    if (d.hedged) {
      const btc = btcOn(ctx, q.exchange);
      const b = btc ? await ctx.beta(q, btc) : null;
      if (!btc || !b || b.minutes < MIN_BETA_MINUTES) {
        notes.push(
          `${q.exchange}: ${btc ? `beta to BTC needs ${MIN_BETA_MINUTES / 1440} days of candles, ${((b?.minutes ?? 0) / 1440).toFixed(1)} stored` : 'no fresh BTC price'}`,
        );
        continue;
      }
      legs.push({
        exchange: btc.exchange,
        symbol: btc.symbol,
        side: -d.side as SimSide,
        notionalUsd: SIM_RULES.notionalUsd * b.beta,
      });
    }
    options.push({
      legs,
      stop: levels.stop,
      target: levels.target ?? null,
      refPrice: d.usePriceCheck === false ? null : q.last,
    });
  }
  const first = options[0];
  if (!first) return notes.length > 0 ? notes.join('; ') : 'no exchange with fresh prices';
  return {
    ...first,
    options,
    exitAt: d.exitAt,
    holdMs: d.holdMs,
    cancelOnEnd: d.cancelOnEnd,
    reason: d.reason,
    state: { ...d.state, btc24hPct: ctx.btc24hPct() },
  };
}

export const pct = (v: number, digits = 2) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(digits)} %`;
export const sideWord = (s: SimSide) => (s === 1 ? 'long' : 'short');
