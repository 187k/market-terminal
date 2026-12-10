// Stage 7, Phase 4.3 (Bot 10): changes of one wallet's position between two polls.

/** A position as compared between polls: signed size (positive = long) in base units. */
export interface PositionSnapshot {
  szi: number;
}

export type PositionChangeKind = 'open' | 'increase' | 'reduce' | 'close';

export interface PositionChange {
  kind: PositionChangeKind;
  side: 'long' | 'short';
  /** Size added (positive) or removed (negative), base units. */
  sizeDelta: number;
  /** sizeDelta × price: the change caused by trading, not by the price moving, USD. */
  changeUsd: number;
}

const sideOf = (szi: number): 'long' | 'short' => (szi > 0 ? 'long' : 'short');

/**
 * What the wallet did between two polls, valued at `price` (per base unit) so that a price move
 * alone is never reported as an increase. A side flip is a close of the old side followed by an
 * open of the new one. Empty when nothing changed or the price is not usable.
 */
export function positionChanges(
  before: PositionSnapshot | null,
  now: PositionSnapshot | null,
  price: number,
): PositionChange[] {
  if (!(price > 0)) return [];
  const a = before?.szi ?? 0;
  const b = now?.szi ?? 0;
  if (a === b) return [];
  const change = (kind: PositionChangeKind, side: 'long' | 'short', sizeDelta: number): PositionChange => ({
    kind,
    side,
    sizeDelta,
    changeUsd: sizeDelta * price,
  });
  if (a === 0) return [change('open', sideOf(b), Math.abs(b))];
  if (b === 0) return [change('close', sideOf(a), -Math.abs(a))];
  if (Math.sign(a) !== Math.sign(b))
    return [change('close', sideOf(a), -Math.abs(a)), change('open', sideOf(b), Math.abs(b))];
  const d = Math.abs(b) - Math.abs(a);
  return [change(d > 0 ? 'increase' : 'reduce', sideOf(b), d)];
}

/**
 * Distance from the mark price to the liquidation price in the losing direction, percent of mark:
 * a long is liquidated below, a short above. Negative when the mark is already past it; null
 * without a liquidation price (Hyperliquid sends none when the account cannot be liquidated).
 */
export function liquidationDistancePct(
  side: 'long' | 'short',
  mark: number,
  liquidationPx: number | null,
): number | null {
  if (liquidationPx === null || !(liquidationPx > 0) || !(mark > 0)) return null;
  return side === 'long' ? ((mark - liquidationPx) / mark) * 100 : ((liquidationPx - mark) / mark) * 100;
}
