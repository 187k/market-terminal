import type { SimSide, TwapData } from '@mip/core';
import { sigmaPct, type StrategyContext } from '../context.js';
import type { Decision, VariantDef } from '../registry.js';
import type { Trigger } from '../trigger-feed.js';
import { directional, HOUR, isBtc, MINUTE, pct, sideWord, sigmaStop } from './common.js';

const P = { minRemainingMinutes: 15, minShareOfTurnover: 0.05, maxMoveSigma: 1, stopSigma: 1.5 } as const;

async function decide(t: Trigger, ctx: StrategyContext, hedged: boolean): Promise<Decision | null> {
  const d = t.data as TwapData;
  const order = d.twap!;
  // One decision per order, at the moment its details are first known.
  const base = { asset: t.asset, dedupeKey: `twap:${t.findingKey}:${order.startedAt}` };
  const coin = ctx.quote(d.exchange, d.symbol);
  if (!coin) return { ...base, declined: 'no fresh price on hyperliquid' };
  if (hedged && isBtc(coin)) return null;
  const end = order.startedAt + order.minutes * MINUTE;
  const left = (end - t.at) / MINUTE;
  if (left < P.minRemainingMinutes)
    return { ...base, declined: `only ${Math.max(0, left).toFixed(0)} min left` };
  const rest = d.remaining?.notional ?? null;
  if (rest === null || !d.turnover24h) return { ...base, declined: 'remaining size or turnover unknown' };
  const share = rest / ((d.turnover24h * left) / 1440);
  if (share < P.minShareOfTurnover)
    return {
      ...base,
      declined: `the rest is ${(share * 100).toFixed(1)} % of the usual turnover in that time`,
    };
  const side: SimSide = d.side === 'BUY' ? 1 : -1;
  const from = await ctx.past(d.exchange, d.symbol, order.startedAt);
  const start = from?.mark ?? from?.last ?? null;
  const s = ctx.sigma1m(d.exchange, d.symbol);
  if (start === null || s === null)
    return { ...base, declined: 'price at the start of the order or volatility unknown' };
  const elapsed = Math.max(1, (t.at - order.startedAt) / MINUTE);
  const now = (coin.mark ?? coin.last) * coin.multiplier;
  const move = ((now - start) / start) * 100 * side;
  if (move > P.maxMoveSigma * sigmaPct(s, elapsed))
    return { ...base, declined: `the price already moved ${pct(move)} its way, more than 1σ` };
  const plan = await directional(ctx, {
    coin,
    side,
    hedged,
    levels: (q) => ({ stop: sigmaStop(ctx, q, P.stopSigma, left) }),
    exitAt: end,
    holdMs: null,
    cancelOnEnd: { scanner: 'twap', findingKey: t.findingKey },
    reason: `Confirmed TWAP ${d.side} on Hyperliquid: ${left.toFixed(0)} min left, the rest is ${(share * 100).toFixed(0)} % of the usual turnover in that time: ${sideWord(side)}`,
    state: { twapKey: t.findingKey, twapStartedAt: order.startedAt },
  });
  return typeof plan === 'string' ? { ...base, declined: plan } : { ...base, plan, priority: share };
}

const variant = (hedged: boolean): VariantDef => ({
  id: hedged ? 'B8-H' : 'B8',
  name: `Follow a TWAP${hedged ? ' · BTC hedge' : ''}`,
  rules: 1,
  hypothesis: 'A large order that is known to go on moves the price its way until it ends.',
  description: [
    'Follows TWAP orders confirmed by Hyperliquid with at least 15 minutes left.',
    'Only if the rest is at least 5 % of the usual turnover in that time and the price has not yet moved more than 1σ its way.',
    'Leaves when the order ends or is cancelled. Stop 1.5σ of the remaining time.',
  ],
  wave: 1,
  params: P,
  scanner: 'twap',
  hedged,
  horizonMs: HOUR,
  wants: (t) => {
    const d = t.data as TwapData;
    return t.kind !== 'ended' && d.kind === 'confirmed' && d.status === 'active' && !!d.twap;
  },
  onTrigger: (t, ctx) => decide(t, ctx, hedged),
  exitRule(trade, _quotes, _now, ctx) {
    const { twapKey, twapStartedAt } = trade.state as { twapKey?: string; twapStartedAt?: number };
    const over = twapKey && twapStartedAt ? ctx.twapOver(twapKey, twapStartedAt) : null;
    return over ? { detail: `the TWAP is over: ${over}` } : null;
  },
});
export const B8 = variant(false);
export const B8H = variant(true);
