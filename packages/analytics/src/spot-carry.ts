import {
  carryCosts,
  carryFunding,
  carryHorizonEnd,
  carryNetPct,
  type CarryCosts,
  type CarryLeg,
} from './carry.js';

/**
 * Spot–perpetual carry (Stage 8, phase 5, strategy A1): buy the coin, sell its perpetual on the same
 * exchange and collect positive funding. The same conservative arithmetic as the Carry bot, with a long
 * leg that pays and receives nothing.
 */

/** Perpetual against spot, percent of the spot price. Prices per asset unit. */
export const basisPct = (perp: number, spot: number): number | null =>
  spot > 0 && Number.isFinite(perp) ? ((perp - spot) / spot) * 100 : null;

/** The spot side of a carry: no funding, on the schedule of its perpetual. */
export const spotLeg = (perp: CarryLeg): CarryLeg => ({ ...perp, rate: 0, persistence: 1 });

export interface SpotCarryEstimate {
  /** Settlements the estimate covers. */
  settlements: number;
  endsAt: number;
  /** Expected funding, percent of the position: later settlements weighted by how often the sign held. */
  expectedPct: number;
  costs: CarryCosts;
  /** Expected funding minus four fees and both order books, percent of the position. */
  netPct: number;
}

/**
 * The best of the given horizons. Null unless the funding is positive: a short perpetual is paid only
 * then. Without settlement history only the next settlement counts (`persistence` null).
 */
export function spotCarry(x: {
  perp: CarryLeg;
  spotBid: number;
  spotAsk: number;
  perpBid: number;
  perpAsk: number;
  spotFee: number;
  perpFee: number;
  horizons: readonly number[];
  now: number;
}): SpotCarryEstimate | null {
  if (!(x.perp.rate > 0)) return null;
  const costs = carryCosts({
    longAsk: x.spotAsk,
    longBid: x.spotBid,
    shortAsk: x.perpAsk,
    shortBid: x.perpBid,
    longFee: x.spotFee,
    shortFee: x.perpFee,
  });
  if (!costs) return null;
  const flat = spotLeg(x.perp);
  let best: SpotCarryEstimate | null = null;
  for (const k of x.horizons) {
    const endsAt = carryHorizonEnd(flat, x.perp, k, x.now);
    const f = carryFunding(flat, x.perp, x.now, endsAt);
    const netPct = carryNetPct(f.expectedPct, costs);
    if (!best || netPct > best.netPct)
      best = { settlements: f.settlementsShort, endsAt, expectedPct: f.expectedPct, costs, netPct };
  }
  return best;
}
