import { funding24h, median, pctDiff } from '@mip/analytics';
import type { LiquidationsData, SimSide } from '@mip/core';
import { FLOW_MIN_SHARE, sigmaPct, type StrategyContext } from '../context.js';
import type { Decision, VariantDef } from '../registry.js';
import type { Trigger } from '../trigger-feed.js';
import { directional, HOUR, isBtc, MINUTE, pct, sideWord } from './common.js';

const P = { stopSigma: 0.5, sigmaMinutes: 60, targetShare: 0.5, minTargetPct: 0.3, holdHours: 4 } as const;

const known = (xs: (number | null)[]) => xs.filter((x): x is number => x !== null);

async function decide(t: Trigger, ctx: StrategyContext, hedged: boolean): Promise<Decision | null> {
  const d = t.data as LiquidationsData;
  const coin = ctx.quote(d.exchange, d.symbol);
  const base = { asset: t.asset, dedupeKey: `liquidations:${t.findingKey}:${t.at}` };
  if (!coin) return { ...base, declined: `no fresh price on ${d.exchange}` };
  if (hedged && isBtc(coin)) return null;
  if (!t.ageKnown || d.startedAt === undefined)
    return { ...base, declined: 'the cascade began before the engine was watching' };
  const start = d.startedAt;
  // Longs were liquidated by a falling price: the trade goes against it, long.
  const side: SimSide = d.side === 'long' ? 1 : -1;
  if (d.cvdUsd === null)
    return { ...base, declined: `CVD of the last 5 minutes unknown (${d.cvdNote ?? 'no flow'})` };
  if (d.cvdUsd * side < 0)
    return { ...base, declined: 'CVD of the last 5 minutes still points with the cascade' };

  const venues = ctx.venuesOf(coin.assetId);
  const before = await Promise.all(venues.map((q) => ctx.past(q.exchange, q.symbol, start)));
  const oi = median(
    known(
      venues.map((q, i) =>
        q.openInterest === null || !before[i]?.openInterest
          ? null
          : pctDiff(q.openInterest, before[i].openInterest),
      ),
    ),
  );
  if (oi === null) return { ...base, declined: 'open interest at the start of the cascade unknown' };
  if (oi >= 0) return { ...base, declined: `open interest did not fall (${pct(oi)})` };
  const skew = venues.map((q, i) => {
    const b = before[i];
    const a =
      q.fundingRate === null || q.fundingHours === null ? null : funding24h(q.fundingRate, q.fundingHours);
    const p =
      b?.fundingRate == null || b.fundingHours === null ? null : funding24h(b.fundingRate, b.fundingHours);
    return a === null || p === null ? null : { a, p };
  });
  const both = skew.filter((x): x is { a: number; p: number } => x !== null);
  const nowF = median(both.map((x) => x.a));
  const thenF = median(both.map((x) => x.p));
  if (nowF === null || thenF === null) return { ...base, declined: 'funding before the cascade unknown' };
  // Positive funding = longs crowded. The skew towards the liquidated side must have shrunk.
  if ((thenF - nowF) * side <= 0) return { ...base, declined: 'the funding skew has not come down' };

  const flows = new Map(
    await Promise.all(
      venues.map(async (q) => [q.exchange, await ctx.flow(q.exchange, q.symbol, start, t.at)] as const),
    ),
  );
  const plan = await directional(ctx, {
    coin,
    side,
    hedged,
    levels: (q) => {
      const i = venues.findIndex((v) => v.exchange === q.exchange && v.symbol === q.symbol);
      const from = before[i]?.last;
      const f = flows.get(q.exchange);
      const s = ctx.sigma1m(q.exchange, q.symbol);
      if (!from || !f) return 'no price at the start of the cascade';
      if (f.minutes < f.expected * FLOW_MIN_SHARE) return 'trades of the cascade not fully recorded';
      const stored = side === 1 ? f.low : f.high;
      if (stored === null) return 'no trades during the cascade';
      if (s === null) return 'no volatility for the stop';
      const extreme =
        side === 1 ? Math.min(stored / q.multiplier, q.last) : Math.max(stored / q.multiplier, q.last);
      const begin = from / q.multiplier;
      if ((begin - extreme) * side <= 0) return 'the price did not move with the cascade';
      const target = extreme + P.targetShare * (begin - extreme);
      const room = ((target - q.last) / q.last) * 100 * side;
      if (room < P.minTargetPct) return `the target is only ${pct(room)} away`;
      return {
        stop: {
          kind: 'price',
          price: extreme * (1 - (side * P.stopSigma * sigmaPct(s, P.sigmaMinutes)) / 100),
        },
        target: { kind: 'price', price: target },
      };
    },
    exitAt: null,
    holdMs: P.holdHours * HOUR,
    cancelOnEnd: { scanner: 'liquidations', findingKey: t.findingKey },
    reason: `Cascade of ${d.side} liquidations exhausted after ${Math.round((t.at - start) / MINUTE)} min: ${sideWord(side)}; open interest ${pct(oi)}, funding skew down`,
  });
  return typeof plan === 'string'
    ? { ...base, declined: plan }
    : { ...base, plan, priority: d.peakPerMinuteUsd ?? 0 };
}

const variant = (hedged: boolean): VariantDef => ({
  id: hedged ? 'B1-H' : 'B1',
  name: `Cascade reversal${hedged ? ' · BTC hedge' : ''}`,
  rules: 1,
  hypothesis:
    'Forced selling (or buying) pushes the price too far; when it stops, part of the move comes back.',
  description: [
    'Trades against a liquidation cascade once the Liquidations bot reports it exhausted.',
    'Only if open interest fell since the cascade began, takers no longer push its way (CVD over 5 min) and the funding skew came down.',
    'Stop: extreme of the cascade plus 0.5σ (1 h). Target: half of the cascade returned; no entry if that is less than 0.3 % away. Time limit 4 h.',
  ],
  wave: 1,
  params: P,
  scanner: 'liquidations',
  hedged,
  horizonMs: P.holdHours * HOUR,
  wants: (t) => t.kind === 'fired' && t.data.kind === 'exhausting',
  onTrigger: (t, ctx) => decide(t, ctx, hedged),
});
export const B1 = variant(false);
export const B1H = variant(true);
