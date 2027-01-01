import type { SimLivePosition } from '@mip/core/types';

/** Places on a position's level bar, 0 … 100; right is always the profitable side. */
export interface LevelBar {
  entry: number;
  stop: number | null;
  target: number | null;
  price: number | null;
}

const PAD = 6;

/**
 * Layout of "stop, entry, price, target". A short position is mirrored, so that for every position the
 * right side means profit. Null when there is neither a stop nor a target (pairs leave by rule).
 */
export function levelBar(
  p: Pick<SimLivePosition, 'entry' | 'stop' | 'target' | 'price' | 'legs'>,
): LevelBar | null {
  if (p.stop === null && p.target === null) return null;
  const sign = p.legs[0]?.side === -1 ? -1 : 1;
  const of = (v: number) => (v - p.entry) * sign;
  const known = [p.stop, p.target, p.price?.last ?? null].filter((v) => v !== null).map(of);
  const lo = Math.min(0, ...known);
  const hi = Math.max(0, ...known);
  // Without a target the bar reaches as far to the right as the stop lies to the left.
  const right = p.target === null ? Math.max(hi, -lo) : hi;
  const span = right - lo || 1;
  const at = (v: number | null) => (v === null ? null : PAD + ((of(v) - lo) / span) * (100 - 2 * PAD));
  return { entry: at(p.entry)!, stop: at(p.stop), target: at(p.target), price: at(p.price?.last ?? null) };
}
