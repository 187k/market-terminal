/**
 * Price alerts set in the dashboard: an `above` alert fires once the last price is at or above
 * its level, a `below` alert once it is at or below. Only a fresh, positive last price counts.
 */
export type AlertCondition = 'above' | 'below';

export function priceAlertHit(condition: AlertCondition, level: number, last: number): boolean {
  if (!(last > 0) || !Number.isFinite(level)) return false;
  return condition === 'above' ? last >= level : last <= level;
}

/**
 * The side an alert watches when the user gives only a level: a level above the current price
 * waits for a rise, one below it for a fall. Null when the level equals the price (it would fire
 * at once) or there is no price to compare with.
 */
export function alertConditionFor(level: number, last: number | null): AlertCondition | null {
  if (last === null || !(last > 0) || !(level > 0) || level === last) return null;
  return level > last ? 'above' : 'below';
}
