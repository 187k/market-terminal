// Stage 7, Phase 4.4 (Bot 11): which venue moves first. Inputs are mid prices with event times
// (exchange time, or receive time minus the venue's measured feed delay), oldest first.

import { median } from './basic.js';

export interface MidSample {
  t: number;
  mid: number;
  /** Newest time a book update still showed this mid (updates that change nothing); absent = `t`. */
  seen?: number;
}

/** The last sample at or before `t`; null when every sample is newer. */
export function midAt(samples: readonly MidSample[], t: number): MidSample | null {
  let lo = 0;
  let hi = samples.length - 1;
  let found: MidSample | null = null;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (samples[m]!.t <= t) {
      found = samples[m]!;
      lo = m + 1;
    } else hi = m - 1;
  }
  return found;
}

/** Move of the mid from the value at `from` to the last sample, percent; null without both. */
export function moveSince(samples: readonly MidSample[], from: number): number | null {
  const ref = midAt(samples, from);
  const last = samples[samples.length - 1];
  if (!ref || !last || last.t <= from || !(ref.mid > 0)) return null;
  return ((last.mid - ref.mid) / ref.mid) * 100;
}

/**
 * When a venue's mid first moved at least `thresholdPct` in `dir` from `ref` after `from`, as an
 * interval: `crossAt` is the first update showing the move (null = not yet), `notMovedAt` the newest
 * update before it that did not (the newest update at all when it has not moved). The move happened
 * in (notMovedAt, crossAt]: a feed that sends a snapshot every 500 ms only knows it to 500 ms, and
 * comparing venues by `crossAt` alone would make the most frequently updated feed look first.
 */
export interface Crossing {
  crossAt: number | null;
  notMovedAt: number | null;
}

export function crossing(
  samples: readonly MidSample[],
  from: number,
  ref: number,
  dir: 1 | -1,
  thresholdPct: number,
): Crossing {
  if (!(ref > 0)) return { crossAt: null, notMovedAt: null };
  let notMovedAt: number | null = null;
  for (const s of samples) {
    if (s.t > from && ((s.mid - ref) / ref) * 100 * dir >= thresholdPct) return { crossAt: s.t, notMovedAt };
    notMovedAt = s.seen ?? s.t;
  }
  return { crossAt: null, notMovedAt };
}

export interface VenueCrossing extends Crossing {
  exchange: string;
}

export interface LeadOrder {
  /** Venue with the earliest `crossAt`. */
  leader: string;
  leaderAt: number;
  /** crossAt − leaderAt per venue (an upper bound of its delay); null = it has not moved. */
  delays: Record<string, number | null>;
  /**
   * notMovedAt − leaderAt per venue that followed: it moved at least this much later than the leader.
   * Negative = not provably later (the two moves fall within the feeds' update intervals).
   */
  minDelays: Record<string, number | null>;
  /** Every other venue was still seen unmoved at or after leaderAt: the leader provably moved first. */
  clear: boolean;
  /** At least one other venue has moved too (otherwise it is a move of one venue, not a lead). */
  followed: boolean;
}

/** Leader (earliest crossing), every venue's delay behind it, and whether the lead is provable. */
export function leadOrder(venues: readonly VenueCrossing[]): LeadOrder | null {
  let leader: VenueCrossing | null = null;
  for (const v of venues) if (v.crossAt !== null && (!leader || v.crossAt < leader.crossAt!)) leader = v;
  if (!leader) return null;
  const at = leader.crossAt!;
  const delays: Record<string, number | null> = {};
  const minDelays: Record<string, number | null> = {};
  let clear = true;
  let followed = false;
  for (const v of venues) {
    delays[v.exchange] = v.crossAt === null ? null : v.crossAt - at;
    if (v === leader) {
      minDelays[v.exchange] = 0;
      continue;
    }
    if (v.notMovedAt === null || v.notMovedAt < at) clear = false;
    if (v.crossAt !== null) followed = true;
    minDelays[v.exchange] = v.crossAt === null || v.notMovedAt === null ? null : v.notMovedAt - at;
  }
  return { leader: leader.exchange, leaderAt: at, delays, minDelays, clear, followed };
}

export interface LeadLagVenueStats {
  exchange: string;
  /** Moves of the coin this venue took part in. */
  moves: number;
  /** Moves it provably moved first in, and at least one other venue followed. */
  led: number;
  /** Moves it followed provably later than the first venue. */
  behind: number;
  /** Median of how much later it at least moved, over the `behind` moves, ms. */
  medianDelayMs: number | null;
}

export interface LeadLagCoinStats {
  moves: number;
  /** Moves with a provable first venue that others followed. */
  clear: number;
  /** Moves others followed, but the first venue is not provable (within the feeds' update intervals). */
  unclear: number;
  /** Moves of one venue that no other venue followed within the window. */
  solo: number;
  venues: LeadLagVenueStats[];
}

/**
 * Per-venue statistics over a set of moves of one coin, most often first leading. Venues without
 * `notMovedAt` (moves stored before it was recorded) never count as provably first or later.
 */
export function leadLagStats(moves: readonly (readonly VenueCrossing[])[]): LeadLagCoinStats {
  const by = new Map<string, { moves: number; led: number; delays: number[] }>();
  let clear = 0;
  let unclear = 0;
  let solo = 0;
  for (const venues of moves) {
    const o = leadOrder(venues);
    if (o && !o.followed) solo++;
    else if (o?.clear) clear++;
    else unclear++;
    for (const v of venues) {
      const x = by.get(v.exchange) ?? { moves: 0, led: 0, delays: [] };
      x.moves++;
      if (o && v.exchange === o.leader) {
        if (o.clear && o.followed) x.led++;
      } else {
        const d = o?.minDelays[v.exchange] ?? null;
        if (d !== null && d >= 0) x.delays.push(d);
      }
      by.set(v.exchange, x);
    }
  }
  const venues = [...by]
    .map(([exchange, x]) => ({
      exchange,
      moves: x.moves,
      led: x.led,
      behind: x.delays.length,
      medianDelayMs: median(x.delays),
    }))
    .sort((a, b) => b.led / b.moves - a.led / a.moves || a.exchange.localeCompare(b.exchange));
  return { moves: moves.length, clear, unclear, solo, venues };
}

export interface LeadLagMoveRecord {
  assetId: string;
  asset: string;
  venues: readonly { exchange: string; crossAt: number | null; notMovedAt?: number | null }[];
}

/** leadLagStats per coin over stored moves (engine bot, Spread notes and the API share it). */
export function leadLagStatsByAsset(
  rows: readonly LeadLagMoveRecord[],
): Map<string, LeadLagCoinStats & { asset: string }> {
  const by = new Map<string, { asset: string; moves: VenueCrossing[][] }>();
  for (const r of rows) {
    const x = by.get(r.assetId) ?? { asset: r.asset, moves: [] };
    x.moves.push(
      r.venues.map((v) => ({ exchange: v.exchange, crossAt: v.crossAt, notMovedAt: v.notMovedAt ?? null })),
    );
    by.set(r.assetId, x);
  }
  const out = new Map<string, LeadLagCoinStats & { asset: string }>();
  for (const [id, x] of by) out.set(id, { asset: x.asset, ...leadLagStats(x.moves) });
  return out;
}
