/**
 * Carry between two perpetuals (Stage 7, Phase 3, Bot 7): long one venue, short another, collect
 * the funding difference over the coming settlements, pay the round trip through both order books
 * and four fees. Rates are fractions per settlement; prices per asset unit (multiplier applied).
 */

/** Settlements of one leg in (now, end]: the next one at `next`, then every `intervalHours`. */
export function settlementsUntil(next: number, intervalHours: number, now: number, end: number): number {
  if (!(intervalHours > 0) || !Number.isFinite(next) || end <= now) return 0;
  const step = intervalHours * 3_600_000;
  let first = next;
  // A next-funding time already in the past (a late update) moves on by whole intervals.
  while (first <= now) first += step;
  if (first > end) return 0;
  return Math.floor((end - first) / step) + 1;
}

export interface CarryLeg {
  /** Live funding rate: the estimate for the next settlement. */
  rate: number;
  intervalHours: number;
  nextFundingTime: number;
  /**
   * Share (0–1) of the last settled rates with the same sign as the live rate, or null when no
   * settlement history is stored. Later settlements are weighted by it.
   */
  persistence: number | null;
}

/** End of a horizon of `k` settlements of the leg that settles least often. */
export function carryHorizonEnd(long: CarryLeg, short: CarryLeg, k: number, now: number): number {
  const slow = long.intervalHours >= short.intervalHours ? long : short;
  let first = slow.nextFundingTime;
  const step = slow.intervalHours * 3_600_000;
  while (first <= now) first += step;
  return first + Math.max(0, k - 1) * step;
}

export interface CarryFunding {
  settlementsLong: number;
  settlementsShort: number;
  /** Funding over the horizon if both live rates held at every settlement, percent of the position. */
  ifHeldPct: number;
  /**
   * Expected funding, conservative: a leg's payments that go against the position count at the live
   * rate on every settlement; payments in its favour count fully at the next settlement and are
   * weighted by the leg's persistence share after that (a leg without settlement history counts
   * only its next favourable settlement). So missing history can lower the figure, never raise it.
   */
  expectedPct: number;
  /** Both legs had a persistence share. */
  persistenceKnown: boolean;
}

/** Funding received on the short leg minus funding paid on the long leg over (now, end]. */
export function carryFunding(long: CarryLeg, short: CarryLeg, now: number, end: number): CarryFunding {
  const nL = settlementsUntil(long.nextFundingTime, long.intervalHours, now, end);
  const nS = settlementsUntil(short.nextFundingTime, short.intervalHours, now, end);
  // Cash flow of one leg over n settlements, positive = received. A positive rate: longs pay shorts.
  const flow = (leg: CarryLeg, n: number, side: 1 | -1) => {
    const perSettlement = side * leg.rate;
    if (n === 0) return 0;
    if (perSettlement <= 0) return perSettlement * n;
    return perSettlement * (1 + (n - 1) * (leg.persistence ?? 0));
  };
  return {
    settlementsLong: nL,
    settlementsShort: nS,
    ifHeldPct: (short.rate * nS - long.rate * nL) * 100,
    expectedPct: (flow(short, nS, 1) + flow(long, nL, -1)) * 100,
    persistenceKnown: long.persistence !== null && short.persistence !== null,
  };
}

export interface CarryCosts {
  /** Entering: buy the long leg at its ask, sell the short leg at its bid; percent of the position. */
  entryPct: number;
  /** Leaving with the books as they are now: sell the long leg at its bid, buy back the short at its ask. */
  exitPct: number;
  /** Four fills: open and close on both legs. */
  feesPct: number;
}

/**
 * Price cost of the round trip, relative to the long leg's entry price. Entry plus exit equals
 * minus both books' spreads when the venues' mids are equal; a current price gap between them
 * helps on entry and costs the same on exit, so it does not count as profit.
 */
export function carryCosts(x: {
  longAsk: number;
  longBid: number;
  shortAsk: number;
  shortBid: number;
  longFee: number;
  shortFee: number;
}): CarryCosts | null {
  if (!(x.longAsk > 0) || !(x.longBid > 0) || !(x.shortAsk > 0) || !(x.shortBid > 0)) return null;
  return {
    entryPct: ((x.shortBid - x.longAsk) / x.longAsk) * 100,
    exitPct: ((x.longBid - x.shortAsk) / x.longAsk) * 100,
    feesPct: (2 * x.longFee + 2 * x.shortFee) * 100,
  };
}

/** Net carry over a horizon: funding + entry + exit − fees, percent of the position. */
export const carryNetPct = (fundingPct: number, c: CarryCosts): number =>
  fundingPct + c.entryPct + c.exitPct - c.feesPct;
