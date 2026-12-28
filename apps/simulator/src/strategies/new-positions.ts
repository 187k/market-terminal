import { pctDiff } from '@mip/analytics';
import { OI_WINDOW_MS, type OiWindow, type OpenInterestData, type SimSide } from '@mip/core';
import { FLOW_MIN_SHARE, type StrategyContext } from '../context.js';
import type { Decision, VariantDef } from '../registry.js';
import type { Trigger } from '../trigger-feed.js';
import { directional, HOUR, isBtc, pct, sideWord, sigmaStop } from './common.js';

const P = {
  windows: ['30m', '1h'],
  minZ: 4,
  minOiToVolume: 0.1,
  minOtherExchanges: 1,
  stopSigma: 1.5,
  holdHours: 4,
} as const;

/** The window a trigger fired on is the last part of its key: "bybit:BTCUSDT:OI_UP:30m". */
const windowOf = (t: Trigger) => t.findingKey.slice(t.findingKey.lastIndexOf(':') + 1) as OiWindow;

async function decide(t: Trigger, ctx: StrategyContext, hedged: boolean): Promise<Decision | null> {
  const d = t.data as OpenInterestData;
  const w = windowOf(t);
  const base = { asset: t.asset, dedupeKey: `open-interest:${t.findingKey}:${t.at}` };
  const coin = ctx.quote(d.exchange, d.symbol);
  if (!coin) return { ...base, declined: `no fresh price on ${d.exchange}` };
  if (hedged && isBtc(coin)) return null;
  if (!t.ageKnown) return { ...base, declined: 'the rise began before the engine was watching' };
  const r = d.windows[w];
  if (!r.available) return { ...base, declined: 'no change for this window' };
  if (r.z == null)
    return { ...base, declined: `z-score not available on ${d.exchange} (${r.zNote ?? 'unknown'})` };
  if (r.z < P.minZ) return { ...base, declined: `z-score ${r.z.toFixed(1)} is below 4` };
  if (!r.priceChangePct) return { ...base, declined: 'price change over the window unknown or zero' };
  const side: SimSide = r.priceChangePct > 0 ? 1 : -1;
  const ms = OI_WINDOW_MS[w];
  const flow = await ctx.flow(d.exchange, d.symbol, t.at - ms, t.at);
  if (flow.minutes < flow.expected * FLOW_MIN_SHARE || !(flow.volume > 0))
    return { ...base, declined: 'trades of the window not fully recorded' };
  if (flow.cvd * side <= 0) return { ...base, declined: 'price and CVD point in different directions' };
  const ratio = Math.abs(r.changeBase) / flow.volume;
  if (ratio < P.minOiToVolume)
    return { ...base, declined: `open interest change is only ${(ratio * 100).toFixed(1)} % of the volume` };
  // At least one more exchange: open interest up by the bot's own threshold, price the same way.
  const thresholds = ctx.settings('open-interest').thresholds as
    Record<OiWindow, { growthPct: number }> | undefined;
  const need = thresholds?.[w]?.growthPct;
  if (!need) return { ...base, declined: 'the bot has no threshold for this window' };
  const agreeing: string[] = [];
  for (const q of ctx.venuesOf(coin.assetId)) {
    if (q.exchange === d.exchange || q.openInterest === null) continue;
    const p = await ctx.past(q.exchange, q.symbol, t.at - ms);
    if (!p?.openInterest || !p.last) continue;
    const oi = pctDiff(q.openInterest, p.openInterest);
    const move = pctDiff(q.last * q.multiplier, p.last);
    if (oi !== null && oi >= need && move !== null && move * side > 0) agreeing.push(q.exchange);
  }
  if (agreeing.length < P.minOtherExchanges)
    return {
      ...base,
      declined: `no second exchange with open interest up ${need} % and the price the same way`,
    };
  const plan = await directional(ctx, {
    coin,
    side,
    hedged,
    levels: (q) => ({ stop: sigmaStop(ctx, q, P.stopSigma, P.holdHours * 60) }),
    exitAt: null,
    holdMs: P.holdHours * HOUR,
    cancelOnEnd: { scanner: 'open-interest', findingKey: t.findingKey },
    reason: `New positions on ${d.exchange}: open interest ${pct(r.changePct, 1)} in ${w} (z ${r.z.toFixed(1)}), price ${pct(r.priceChangePct)}, ${(ratio * 100).toFixed(0)} % of the volume; also on ${agreeing.join(', ')}: ${sideWord(side)}`,
  });
  return typeof plan === 'string' ? { ...base, declined: plan } : { ...base, plan, priority: r.z };
}

const variant = (hedged: boolean): VariantDef => ({
  id: hedged ? 'B3-H' : 'B3',
  name: `New positions${hedged ? ' · BTC hedge' : ''}`,
  rules: 1,
  hypothesis: 'When open interest rises with price and aggressive orders, the move tends to continue.',
  description: [
    'Follows the price when open interest jumps over 30 min or 1 h (z-score at least 4).',
    'Only if price and CVD agree, the rise is at least 10 % of the traded volume, and a second exchange shows it too.',
    'Stop 1.5σ (4 h). Time limit 4 h.',
  ],
  wave: 1,
  params: P,
  scanner: 'open-interest',
  hedged,
  horizonMs: P.holdHours * HOUR,
  wants: (t) =>
    t.kind === 'fired' && t.direction === 'OI_UP' && (P.windows as readonly string[]).includes(windowOf(t)),
  onTrigger: (t, ctx) => decide(t, ctx, hedged),
});
export const B3 = variant(false);
export const B3H = variant(true);
