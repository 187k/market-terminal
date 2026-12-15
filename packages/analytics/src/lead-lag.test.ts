import { describe, expect, it } from 'vitest';
import { crossing, leadLagStats, leadOrder, midAt, moveSince } from './lead-lag.js';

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

  it('finds the crossing as an interval, using unchanged updates', () => {
    // Unchanged updates extend the last sample's `seen`: still 100 at 1_150.
    const fast = [
      { t: 0, mid: 100, seen: 1_150 },
      { t: 1_200, mid: 100.4 },
    ];
    expect(crossing(fast, 500, 100, 1, 0.3)).toEqual({ crossAt: 1_200, notMovedAt: 1_150 });
    expect(crossing(a, 500, 100, 1, 0.3)).toEqual({ crossAt: 1_200, notMovedAt: 1_000 });
    // Not moved: the newest update is the time it was last seen unmoved.
    expect(crossing(a, 500, 100, -1, 0.3)).toEqual({ crossAt: null, notMovedAt: 1_500 });
    expect(crossing(a, 500, 0, 1, 0.3)).toEqual({ crossAt: null, notMovedAt: null });
  });

  it('orders the venues and tells a provable lead from one inside the update intervals', () => {
    const o = leadOrder([
      { exchange: 'gate', crossAt: 1_200, notMovedAt: 1_150 },
      // Binance sends a snapshot every 500 ms: unmoved at 1_000, moved at 1_500.
      { exchange: 'binance', crossAt: 1_500, notMovedAt: 1_000 },
      { exchange: 'mexc', crossAt: null, notMovedAt: 1_900 },
    ]);
    expect(o).toEqual({
      leader: 'gate',
      leaderAt: 1_200,
      delays: { gate: 0, binance: 300, mexc: null },
      minDelays: { gate: 0, binance: -200, mexc: null },
      clear: false,
      followed: true,
    });
    const clear = leadOrder([
      { exchange: 'gate', crossAt: 1_200, notMovedAt: 1_150 },
      { exchange: 'binance', crossAt: 1_700, notMovedAt: 1_500 },
    ]);
    expect(clear).toMatchObject({ clear: true, followed: true, minDelays: { binance: 300 } });
    expect(leadOrder([{ exchange: 'x', crossAt: null, notMovedAt: 5 }])).toBeNull();
  });

  it('counts provable leads only, and keeps moves of one venue apart', () => {
    const v = (exchange: string, crossAt: number | null, notMovedAt: number | null) => ({
      exchange,
      crossAt,
      notMovedAt,
    });
    const stats = leadLagStats([
      // Binance provably first; Gate at least 300 ms later, OKX at least 100 ms.
      [v('binance', 1_000, 900), v('gate', 1_400, 1_300), v('okx', 1_200, 1_100)],
      // Binance first again; Gate at least 500 ms later; OKX never moved.
      [v('binance', 1_000, 950), v('gate', 1_600, 1_500), v('okx', null, 3_000)],
      // OKX shows it first, but Binance's last unmoved update is older: not provable.
      [v('okx', 1_000, 900), v('binance', 1_100, 800)],
      // Only Gate moved.
      [v('gate', 1_000, 900), v('binance', null, 3_000)],
    ]);
    expect(stats).toMatchObject({ moves: 4, clear: 2, unclear: 1, solo: 1 });
    expect(stats.venues[0]).toEqual({
      exchange: 'binance',
      moves: 4,
      led: 2,
      behind: 0,
      medianDelayMs: null,
    });
    expect(stats.venues.find((x) => x.exchange === 'gate')).toEqual({
      exchange: 'gate',
      moves: 3,
      led: 0,
      behind: 2,
      medianDelayMs: 400,
    });
    expect(stats.venues.find((x) => x.exchange === 'okx')).toMatchObject({
      led: 0,
      behind: 1,
      medianDelayMs: 100,
    });
  });
});
