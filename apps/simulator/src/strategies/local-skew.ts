import { consensusPrice, type ConsensusQuote } from '@mip/analytics';
import { SIM_RULES, type FairPriceData, type SimSide } from '@mip/core';
import type { StrategyContext } from '../context.js';
import { fxOf, quoteKey, type Quotes } from '../quotes.js';
import type { Decision, VariantDef } from '../registry.js';
import type { Trade } from '../model.js';
import type { Trigger } from '../trigger-feed.js';
import { HOUR, MINUTE, pct, sideWord, sigmaStop } from './common.js';

/**
 * C2, second wave: one exchange is out of line with the others and comes back. Written for the backtest
 * (phase 4); it is not in the registry and does not trade until the owner starts the wave.
 */
const P = { exitShare: 0.2, holdMinutes: 60, stopSigma: 1.5, sigmaMinutes: 60, minVenues: 3 } as const;

/**
 * How far the exchange's mid price is from the consensus of the others, percent, positive = to be
 * earned by the trade. Mid prices on both sides, so that entry and exit measure the same thing.
 */
export function localGapPct(
  quotes: Quotes,
  exchange: string,
  symbol: string,
  side: SimSide,
  minVenues: number,
  rate: Parameters<typeof fxOf>[1],
  now: number,
): number | null {
  const own = quotes.get(quoteKey(exchange, symbol));
  if (!own) return null;
  const all: ConsensusQuote[] = [];
  for (const q of quotes.values()) {
    if (q.assetId !== own.assetId) continue;
    const fx = fxOf(q.quote, rate, now);
    if (fx === null || q.top.bidSize === null || q.top.askSize === null) continue;
    all.push({
      key: quoteKey(q.exchange, q.symbol),
      bid: q.bid * fx,
      ask: q.ask * fx,
      depthUsd: ((q.top.bid * q.top.bidSize + q.top.ask * q.top.askSize) / 2) * fx,
    });
  }
  const c = consensusPrice(all, minVenues, quoteKey(exchange, symbol));
  const fx = fxOf(own.quote, rate, now);
  if (!c || fx === null) return null;
  return (((c.price - ((own.bid + own.ask) / 2) * fx) * side) / c.price) * 100;
}

async function decide(t: Trigger, ctx: StrategyContext): Promise<Decision | null> {
  const d = t.data as FairPriceData;
  const base = { asset: t.asset, dedupeKey: `fair-price:${t.findingKey}:${t.at}` };
  const q = ctx.quote(d.exchange, d.symbol);
  if (!q) return { ...base, declined: `no fresh price on ${d.exchange}` };
  if (!t.ageKnown) return { ...base, declined: 'the gap began before the engine was watching' };
  const side: SimSide = d.direction === 'LONG' ? 1 : -1;
  const minVenues = Number(ctx.settings('fair-price').minConsensusVenues ?? P.minVenues);
  const gap = localGapPct(ctx.quotes(), d.exchange, d.symbol, side, minVenues, ctx.rate(), ctx.now());
  if (gap === null) return { ...base, declined: 'no consensus of the other exchanges' };
  if (gap <= 0) return { ...base, declined: 'the gap has already closed' };
  const stop = sigmaStop(ctx, q, P.stopSigma, P.sigmaMinutes);
  if (!stop) return { ...base, declined: 'no volatility for the stop' };
  return {
    ...base,
    priority: gap,
    plan: {
      legs: [{ exchange: q.exchange, symbol: q.symbol, side, notionalUsd: SIM_RULES.notionalUsd }],
      stop,
      target: null,
      refPrice: q.last,
      exitAt: null,
      holdMs: P.holdMinutes * MINUTE,
      cancelOnEnd: { scanner: 'fair-price', findingKey: t.findingKey },
      reason: `${d.symbol} on ${d.exchange} is ${pct(gap)} away from the consensus: ${sideWord(side)}`,
      state: { gapPct: gap, minVenues, btc24hPct: ctx.btc24hPct() },
    },
  };
}

function exit(trade: Trade, quotes: Quotes, now: number, ctx: StrategyContext): { detail: string } | null {
  const l = trade.legs[0]!;
  const { gapPct, minVenues } = trade.state as { gapPct: number; minVenues: number };
  const gap = localGapPct(quotes, l.exchange, l.symbol, l.side, minVenues, ctx.rate(), now);
  return gap !== null && gap <= gapPct * P.exitShare
    ? { detail: `the gap shrank from ${pct(gapPct)} to ${pct(gap)}` }
    : null;
}

export const C2: VariantDef = {
  id: 'C2',
  name: 'Local skew',
  rules: 1,
  hypothesis: 'One exchange that is out of line with the others comes back to them.',
  description: [
    'Trades a Fair Price signal that is based on the consensus of the other exchanges, on the same exchange, towards the consensus.',
    'Leaves when a fifth of the gap is left, or after 60 minutes. Stop 1.5σ (1 h).',
  ],
  wave: 2,
  params: P,
  scanner: 'fair-price',
  hedged: false,
  horizonMs: HOUR,
  wants: (t) => t.kind === 'fired' && (t.data.basis === 'consensus' || t.data.basis === 'both'),
  onTrigger: (t, ctx) => decide(t, ctx),
  exitRule: exit,
};
