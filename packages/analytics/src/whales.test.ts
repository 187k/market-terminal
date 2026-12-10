import { describe, expect, it } from 'vitest';
import { liquidationDistancePct, positionChanges } from './whales.js';

describe('positionChanges (Stage 7, Phase 4.3)', () => {
  it('values only the traded size, never a price move', () => {
    expect(positionChanges({ szi: 2 }, { szi: 2 }, 100)).toEqual([]);
    expect(positionChanges({ szi: 2 }, { szi: 3 }, 100)).toEqual([
      { kind: 'increase', side: 'long', sizeDelta: 1, changeUsd: 100 },
    ]);
    expect(positionChanges({ szi: -4 }, { szi: -1 }, 10)).toEqual([
      { kind: 'reduce', side: 'short', sizeDelta: -3, changeUsd: -30 },
    ]);
  });

  it('reports opens, closes and a flip as close + open', () => {
    expect(positionChanges(null, { szi: -5 }, 2)[0]).toMatchObject({
      kind: 'open',
      side: 'short',
      changeUsd: 10,
    });
    expect(positionChanges({ szi: 5 }, null, 2)[0]).toMatchObject({
      kind: 'close',
      side: 'long',
      changeUsd: -10,
    });
    expect(positionChanges({ szi: 1 }, { szi: -2 }, 1).map((c) => `${c.kind}:${c.side}`)).toEqual([
      'close:long',
      'open:short',
    ]);
    expect(positionChanges(null, { szi: 1 }, 0)).toEqual([]);
  });
});

describe('liquidationDistancePct', () => {
  it('measures in the losing direction', () => {
    expect(liquidationDistancePct('long', 100, 95)).toBeCloseTo(5, 9);
    expect(liquidationDistancePct('short', 100, 103)).toBeCloseTo(3, 9);
    expect(liquidationDistancePct('long', 100, 101)).toBeCloseTo(-1, 9);
    expect(liquidationDistancePct('long', 100, null)).toBeNull();
  });
});
