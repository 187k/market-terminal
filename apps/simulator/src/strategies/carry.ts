import { carryFunding, carryHorizonEnd, funding24h, fundingPersistence, type CarryLeg } from '@mip/analytics';
import { SIM_RULES, type CarryData, type SimPlan } from '@mip/core';
import type { StrategyContext } from '../context.js';
import type { Trade } from '../model.js';
import { fxOf, keyOf, type Quote, type Quotes } from '../quotes.js';
import type { VariantDef } from '../registry.js';
import { HOUR, MINUTE, pct } from './common.js';

const P = {
  minNetPct: 0.1,
  maxSettlements: 9,
  /** Forecast horizons, in settlements of the slower leg, as in the bot. */
  forecastHorizons: [1, 3, 9],
  maxGapWideningPct: 1,
  /** The new rate needs a moment to form after a settlement. */
  forecastDelayMs: 2 * MINUTE,
} as const;

export const carryLegOf = (q: Quote, ctx: StrategyContext): CarryLeg | null => {
  if (q.fundingRate === null || q.fundingHours === null || q.nextFundingTime === null) return null;
  const r24 = funding24h(q.fundingRate, q.fundingHours);
  const settled = ctx.settled(q.exchange, q.symbol);
  const p =
    r24 !== null && settled && settled.length > 0
      ? fundingPersistence(settled, r24, Number.POSITIVE_INFINITY, 9, q.fundingHours)
      : null;
  return {
    rate: q.fundingRate,
    intervalHours: q.fundingHours,
    nextFundingTime: q.nextFundingTime,
    persistence: p?.share ?? null,
  };
};

/** (short − long) ÷ long, percent, both in USDT. */
const gapPct = (long: number, short: number) => ((short - long) / long) * 100;

export function carryExit(
  trade: Trade,
  quotes: Quotes,
  now: number,
  ctx: StrategyContext,
): { detail: string } | null {
  const long = trade.legs.find((l) => l.side === 1);
  const short = trade.legs.find((l) => l.side === -1);
  if (!long || !short) return null;
  const ql = quotes.get(keyOf(long));
  const qs = quotes.get(keyOf(short));
  if (!ql || !qs) return null;
  const fl = fxOf(long.quote, ctx.rate(), now);
  const fs = fxOf(short.quote, ctx.rate(), now);
  if (fl !== null && fs !== null) {
    const entry = gapPct(long.open.price * long.open.fx, short.open.price * short.open.fx);
    const current = gapPct(((ql.bid + ql.ask) / 2) * fl, ((qs.bid + qs.ask) / 2) * fs);
    if (current - entry >= P.maxGapWideningPct)
      return { detail: `the price gap widened by ${pct(current - entry)} against the position` };
  }
  const cl = carryLegOf(ql, ctx);
  const cs = carryLegOf(qs, ctx);
  return cl && cs ? negativeOutlook(trade, cl, cs, now) : null;
}

/**
 * Once after each settlement: is anything still to be earned within the remaining time? Entry costs are
 * sunk and exit costs are due either way, so neither counts. Shared by A1 and A2.
 */
export function negativeOutlook(
  trade: Trade,
  cl: CarryLeg,
  cs: CarryLeg,
  now: number,
): { detail: string } | null {
  const last = Math.max(
    cl.nextFundingTime - cl.intervalHours * HOUR,
    cs.nextFundingTime - cs.intervalHours * HOUR,
  );
  if (last <= trade.openedAt || now < last + P.forecastDelayMs || trade.state.forecastAt === last)
    return null;
  trade.state.forecastAt = last;
  const until = trade.expiresAt ?? Number.POSITIVE_INFINITY;
  const outlook = P.forecastHorizons
    .map((k) => Math.min(carryHorizonEnd(cl, cs, k, now), until))
    .map((end) => carryFunding(cl, cs, now, end).expectedPct);
  const best = Math.max(...outlook);
  return best < 0 ? { detail: `expected funding turned negative (${pct(best, 3)})` } : null;
}

export const A2: VariantDef = {
  id: 'A2',
  name: 'Perp–perp carry',
  rules: 1,
  hypothesis: 'The funding difference between two exchanges pays more than four fees and both spreads.',
  description: [
    'Long the perpetual with the lower funding, short the one with the higher, $1,000 each, 2x.',
    'Enters on a Carry signal with an expected net of at least 0.1 %, settlement history and real order books on both legs.',
    'Leaves when the expected funding turns negative after a settlement, when the price gap widens by 1 % against the position, or after 9 settlements of the slower leg.',
  ],
  wave: 1,
  params: P,
  scanner: 'carry',
  hedged: false,
  horizonMs: 24 * HOUR,
  wants: (t) => t.kind === 'fired',
  async onTrigger(t, ctx) {
    const d = t.data as CarryData;
    const base = { asset: t.asset, dedupeKey: `carry:${t.findingKey}:${t.at}` };
    const best = d.horizons[d.best];
    if (!best || best.netPct < P.minNetPct)
      return { ...base, declined: `expected net ${best ? pct(best.netPct) : 'unknown'} is below 0.1 %` };
    if (!d.persistenceKnown) return { ...base, declined: 'no settlement history on a leg' };
    if (!d.long.bookComplete || !d.short.bookComplete)
      return { ...base, declined: 'no order book that holds the position on a leg' };
    const leg = (l: CarryData['long']): CarryLeg => ({
      rate: l.rate,
      intervalHours: l.intervalHours,
      nextFundingTime: l.nextFundingTime,
      persistence: l.persistence?.share ?? null,
    });
    const plan: SimPlan = {
      legs: [
        { exchange: d.long.exchange, symbol: d.long.symbol, side: 1, notionalUsd: SIM_RULES.notionalUsd },
        { exchange: d.short.exchange, symbol: d.short.symbol, side: -1, notionalUsd: SIM_RULES.notionalUsd },
      ],
      stop: null,
      target: null,
      // One minute after the ninth settlement, so that it still counts.
      exitAt: carryHorizonEnd(leg(d.long), leg(d.short), P.maxSettlements, t.at) + MINUTE,
      holdMs: null,
      refPrice: null,
      cancelOnEnd: { scanner: 'carry', findingKey: t.findingKey },
      reason: `Carry: ${pct(best.netPct)} expected net over ${best.hours.toFixed(1)} h, long ${d.long.exchange} (${pct(d.long.rate24h * 100, 3)}/24h), short ${d.short.exchange} (${pct(d.short.rate24h * 100, 3)}/24h)`,
      state: { expectedNetPct: best.netPct, btc24hPct: ctx.btc24hPct() },
    };
    return { ...base, plan, priority: best.netPct };
  },
  exitRule: carryExit,
};
