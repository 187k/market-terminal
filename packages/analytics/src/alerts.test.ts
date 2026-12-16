import { describe, expect, it } from 'vitest';
import { alertConditionFor, priceAlertHit } from './alerts.js';

describe('priceAlertHit', () => {
  it('fires at or beyond the level on its side only', () => {
    expect(priceAlertHit('above', 100, 100)).toBe(true);
    expect(priceAlertHit('above', 100, 99.9)).toBe(false);
    expect(priceAlertHit('below', 100, 100)).toBe(true);
    expect(priceAlertHit('below', 100, 100.1)).toBe(false);
  });

  it('never fires on a missing price', () => {
    expect(priceAlertHit('below', 100, Number.NaN)).toBe(false);
    expect(priceAlertHit('below', 100, 0)).toBe(false);
  });
});

describe('alertConditionFor', () => {
  it('watches for a rise above or a fall below the current price', () => {
    expect(alertConditionFor(110, 100)).toBe('above');
    expect(alertConditionFor(90, 100)).toBe('below');
  });

  it('has no side at the current price or without one', () => {
    expect(alertConditionFor(100, 100)).toBeNull();
    expect(alertConditionFor(100, null)).toBeNull();
  });
});
