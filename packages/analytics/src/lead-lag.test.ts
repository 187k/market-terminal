import { describe, expect, it } from 'vitest';
import { firstCrossing, leadLagStats, leadOrder, midAt, moveSince } from './lead-lag.js';

const s = (pts: [number, number][]) => pts.map(([t, mid]) => ({ t, mid }));

describe('lead-lag (Stage 7, Phase 4.4)', () => {
  const a = s([
    [0, 100],
    [1_000, 100],
    [1_200, 100.4],
    [1_500, 100.8],
  ]);
  it('reads the mid at a time and the move since then', () => {
    expect(midAt(a, 1_100)?.mid).toBe(100);
    expect(midAt(a, -1)).toBeNull();
    expect(moveSince(a, 500)).toBeCloseTo(0.8, 9);
    expect(moveSince(a, 2_000)).toBeNull();
  });

  it('finds the first crossing and orders the venues', () => {
    const b = s([
      [0, 50],
      [1_700, 50.25],
    ]);
    const ca = firstCrossing(a, 500, 100, 1, 0.3);
    const cb = firstCrossing(b, 500, 50, 1, 0.3);
    expect(ca).toBe(1_200);
    expect(cb).toBe(1_700);
    expect(firstCrossing(b, 500, 50, -1, 0.3)).toBeNull();
    const o = leadOrder([
      { exchange: 'binance', crossAt: ca },
      { exchange: 'gate', crossAt: cb },
      { exchange: 'mexc', crossAt: null },
    ]);
    expect(o).toEqual({ leader: 'binance', leaderAt: 1_200, delays: { binance: 0, gate: 500, mexc: null } });
    expect(leadOrder([{ exchange: 'x', crossAt: null }])).toBeNull();
  });

  it('summarises who leads and the median delay of the followers', () => {
    const stats = leadLagStats([
      { leader: 'binance', delays: { binance: 0, gate: 300, okx: 100 } },
      { leader: 'binance', delays: { binance: 0, gate: 500, okx: null } },
      { leader: 'okx', delays: { binance: 200, okx: 0 } },
    ]);
    expect(stats[0]).toEqual({ exchange: 'binance', moves: 3, led: 2, medianDelayMs: 200 });
    expect(stats.find((x) => x.exchange === 'gate')).toEqual({
      exchange: 'gate',
      moves: 2,
      led: 0,
      medianDelayMs: 400,
    });
    expect(stats.find((x) => x.exchange === 'okx')?.medianDelayMs).toBe(100);
  });
});
