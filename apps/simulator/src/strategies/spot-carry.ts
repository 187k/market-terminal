import { basisPct, spotCarry, spotLeg, vwap, type SpotCarryEstimate } from '@mip/analytics';
import { SIM_RULES, type SimPlan } from '@mip/core';
import type { Book } from '../books.js';
import type { SpotAccess, StrategyContext } from '../context.js';
import { valueNow } from '../live.js';
import type { Trade } from '../model.js';
import { keyOf, type Quote, type Quotes, type SpotPair } from '../quotes.js';
import type { Decision, VariantDef } from '../registry.js';
import { carryLegOf, negativeOutlook } from './carry.js';
import { HOUR, MINUTE, pct } from './common.js';

export const A1_PARAMS = {
  minNetPct: 0.1,
  /** Funding is expected over the better of these numbers of settlements. */
  horizons: [3, 9],
  /** Closing early once this share of the expected profit is there. */
  takeShare: 0.8,
  settlementsAgainst: 2,
  maxHoldMs: 14 * 24 * HOUR,
  /** As in the Carry bot: a larger difference is another coin or a broken price, not a premium. */
  maxBasisPct: 5,
  lookEveryMs: 30_000,
  /** After a settlement the new rate needs a moment to form, as in A2. */
  settleDelayMs: 2 * MINUTE,
  /** When the real books cost too much, the coin is looked at again after this time. */
  retryMs: 10 * MINUTE,
  /** Order books are asked for at most this many coins per look (two books each). */
  maxCoinsPerLook: 3,
} as const;
const P = A1_PARAMS;

interface Candidate extends SpotPair {
  estimate: SpotCarryEstimate;
  settleAt: number;
}

interface Prices {
  bid: number;
  ask: number;
}

const estimate = (
  { spot, perp }: SpotPair,
  s: Prices,
  p: Prices,
  ctx: StrategyContext,
  access: SpotAccess,
): SpotCarryEstimate | null => {
  const leg = carryLegOf(perp, ctx);
  return leg
    ? spotCarry({
        perp: leg,
        spotBid: s.bid,
        spotAsk: s.ask,
        perpBid: p.bid,
        perpAsk: p.ask,
        spotFee: access.feeRate(spot),
        perpFee: access.feeRate(perp),
        horizons: P.horizons,
        now: ctx.now(),
      })
    : null;
};

/** Coins that pay enough at the best prices, the best exchange of each, strongest first. */
export function spotCandidates(ctx: StrategyContext): Candidate[] {
  const best = new Map<string, Candidate>();
  for (const pair of ctx.spot?.pairs() ?? []) {
    const { spot, perp } = pair;
    // Cheap first: most coins end here.
    if (!(perp.fundingRate !== null && perp.fundingRate > 0) || perp.nextFundingTime === null) continue;
    const basis = basisPct((perp.bid + perp.ask) / 2, (spot.bid + spot.ask) / 2);
    if (basis === null || Math.abs(basis) > P.maxBasisPct) continue;
    const e = estimate(pair, spot, perp, ctx, ctx.spot!);
    if (!e || e.netPct < P.minNetPct) continue;
    const seen = best.get(spot.assetId);
    if (!seen || e.netPct > seen.estimate.netPct)
      best.set(spot.assetId, {
        ...pair,
        estimate: e,
        settleAt: Math.round(perp.nextFundingTime / MINUTE) * MINUTE,
      });
  }
  return [...best.values()].sort(
    (a, b) => b.estimate.netPct - a.estimate.netPct || a.spot.asset.localeCompare(b.spot.asset),
  );
}

/** Prices for the whole position through a real book, per asset unit; null when it holds less. */
function fillPrices(q: Quote, book: Book | null, usd: number): Prices | null {
  if (!book) return null;
  const qty = usd / ((q.bid + q.ask) / 2) / q.multiplier;
  const ask = vwap(book.asks, qty);
  const bid = vwap(book.bids, qty);
  return ask?.complete && bid?.complete
    ? { ask: ask.vwap / q.multiplier, bid: bid.vwap / q.multiplier }
    : null;
}

async function decide(c: Candidate, ctx: StrategyContext): Promise<Decision> {
  const { spot, perp } = c;
  const access = ctx.spot!;
  const key = `spot-carry:${spot.assetId}:${c.settleAt}`;
  // A refusal has a key of its own, so that the coin can still qualify before the same settlement.
  const no = (declined: string): Decision => ({ declined, asset: spot.asset, dedupeKey: `${key}:books` });
  const [sb, pb] = await Promise.all([access.book(spot), access.book(perp)]);
  const s = fillPrices(spot, sb, SIM_RULES.notionalUsd);
  const p = fillPrices(perp, pb, SIM_RULES.notionalUsd);
  if (!s || !p) return no(`no order book that holds the position on ${spot.exchange}${s ? '' : ' spot'}`);
  const e = estimate(c, s, p, ctx, access);
  if (!e || e.netPct < P.minNetPct)
    return no(`expected net with the real order books is below 0.1 % on ${spot.exchange}`);
  const basis = basisPct((perp.bid + perp.ask) / 2, (spot.bid + spot.ask) / 2);
  const plan: SimPlan = {
    legs: [
      {
        exchange: spot.exchange,
        symbol: spot.symbol,
        market: 'spot',
        side: 1,
        notionalUsd: SIM_RULES.notionalUsd,
      },
      { exchange: perp.exchange, symbol: perp.symbol, side: -1, notionalUsd: SIM_RULES.notionalUsd },
    ],
    stop: null,
    target: null,
    exitAt: null,
    holdMs: P.maxHoldMs,
    refPrice: null,
    cancelOnEnd: null,
    reason: `Spot carry on ${spot.exchange}: ${pct(e.netPct)} expected net over ${e.settlements} settlements (funding ${pct(perp.fundingRate! * 100, 4)} per ${perp.fundingHours} h, expected ${pct(e.expectedPct)}, costs ${pct(e.netPct - e.expectedPct)})`,
    state: {
      expectedNetPct: e.netPct,
      expectedFundingPct: e.expectedPct,
      settlements: e.settlements,
      basisPct: basis,
      btc24hPct: ctx.btc24hPct(),
    },
  };
  return { plan, asset: spot.asset, dedupeKey: key, priority: e.netPct };
}

/**
 * The look at the market. One decision per coin and settlement period: the first moment in the period at
 * which the condition holds.
 */
export class SpotCarryWatch {
  /** By coin: not before this time. */
  readonly #next = new Map<string, number>();
  /** Coins that qualified at the last look; null = there were no spot prices. */
  coins: number | null = null;

  async run(ctx: StrategyContext): Promise<Decision[]> {
    const now = ctx.now();
    if (!ctx.spot || ctx.spot.pairs().length === 0) {
      this.coins = null;
      return [];
    }
    const all = spotCandidates(ctx);
    this.coins = all.length;
    for (const [id, at] of this.#next) if (at <= now) this.#next.delete(id);
    const due = all.filter((c) => {
      const since = now - (c.settleAt - (c.perp.fundingHours ?? 0) * HOUR);
      return since >= P.settleDelayMs && !this.#next.has(c.spot.assetId);
    });
    return Promise.all(
      due.slice(0, P.maxCoinsPerLook).map(async (c) => {
        const d = await decide(c, ctx);
        this.#next.set(
          c.spot.assetId,
          'plan' in d ? Math.max(c.settleAt, now) + P.settleDelayMs : now + P.retryMs,
        );
        return d;
      }),
    );
  }
}

export function spotCarryExit(
  trade: Trade,
  quotes: Quotes,
  now: number,
  ctx: StrategyContext,
): { detail: string } | null {
  const long = trade.legs.find((l) => l.market === 'spot');
  const short = trade.legs.find((l) => l.market === 'perp');
  const perp = short && quotes.get(keyOf(short));
  if (!long || !short || !perp || !ctx.spot) return null;
  const paid = (ctx.settled(short.exchange, short.symbol) ?? [])
    .filter((s) => s.at > trade.openedAt)
    .slice(-P.settlementsAgainst);
  if (paid.length === P.settlementsAgainst && paid.every((s) => s.rate < 0))
    return { detail: `${P.settlementsAgainst} settlements in a row went against the position` };
  const leg = carryLegOf(perp, ctx);
  const outlook = leg && negativeOutlook(trade, spotLeg(leg), leg, now);
  if (outlook) return outlook;
  const expected = trade.state.expectedNetPct;
  const fee = (exchange: Quote['exchange'], market: Quote['market']) =>
    ctx.spot!.feeRate({ exchange, market } as Quote);
  const net = valueNow(trade, quotes, ctx.rate(), fee, now)?.pnl?.net;
  if (typeof expected !== 'number' || net === undefined) return null;
  const wanted = (P.takeShare * expected * Number(long.open.notional)) / 1e8 / 100;
  return net >= wanted
    ? {
        detail: `closing now keeps ${((net / wanted) * P.takeShare * 100).toFixed(0)} % of the expected profit`,
      }
    : null;
}

export const spotCarryWatch = new SpotCarryWatch();

export const A1: VariantDef = {
  id: 'A1',
  name: 'Spot–perp carry',
  rules: 1,
  hypothesis: 'Positive funding pays more than four fees and both order books cost.',
  description: [
    'Buys the coin on spot and sells its perpetual on the same exchange (Bybit, Binance or OKX), $1,000 each. Spot is paid in full, the perpetual has 2x.',
    'Only with positive funding: what is expected over 3 or 9 settlements, less four fees and the cost of both real order books, must be at least 0.1 %. Later settlements count only as often as the sign held before.',
    'Leaves after two settlements in a row against it, when the funding outlook turns negative after a settlement, once closing would keep 80 % of the expected profit, or after 14 days.',
  ],
  wave: 1,
  params: P,
  scanner: null,
  source: 'spot-carry',
  hedged: false,
  horizonMs: 24 * HOUR,
  watch: { everyMs: P.lookEveryMs, run: (ctx) => spotCarryWatch.run(ctx) },
  exitRule: spotCarryExit,
};
