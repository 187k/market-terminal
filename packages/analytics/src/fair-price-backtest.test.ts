import { describe, expect, it } from 'vitest';
import { fairPriceEpisodes, summarizeEpisodes, type BacktestMinute } from './fair-price-backtest.js';

const M = 60_000;
const opts = { minDeviationPct: 0.5, minExecutableEdgePct: null, resolveRatio: 0.5, horizonsMin: [1, 5] };
const at = (i: number, last: number, mark = 100, extra: Partial<BacktestMinute> = {}): BacktestMinute => ({
  ts: i * M,
  last,
  mark,
  bid: null,
  ask: null,
  ...extra,
});

describe('Fair Price backtest', () => {
  it('opens on the threshold, holds down to the resolve ratio, measures forward returns', () => {
    const minutes = [at(0, 100), at(1, 99.2), at(2, 99.6), at(3, 99.9), at(4, 100), at(5, 100), at(6, 100.1)];
    const [e, ...rest] = fairPriceEpisodes(minutes, opts);
    expect(rest).toHaveLength(0);
    expect(e).toMatchObject({
      startTs: M,
      endTs: 2 * M,
      direction: 'LONG',
      entryFromBook: false,
      minutesToHalf: 2,
    });
    expect(e!.entryDeviationPct).toBeCloseTo(-0.8, 12);
    // entry at last 99.2; after 1 min last 99.6, after 5 min 100.1
    expect(e!.forward[1]).toBeCloseTo(((99.6 - 99.2) / 99.2) * 100, 12);
    expect(e!.forward[5]).toBeCloseTo(((100.1 - 99.2) / 99.2) * 100, 12);
  });

  it('uses the book when stored, requires the executable edge, never interpolates', () => {
    const minutes = [
      at(0, 99, 100, { bid: 98.8, ask: 99.95 }), // ask only 0.05 % under mark: not executable
      at(1, 99, 100, { bid: 98.9, ask: 99.1 }),
      at(2, 100, 100, { bid: 99.9, ask: 100.1 }),
      // minute 6 missing
    ];
    const es = fairPriceEpisodes(minutes, { ...opts, minExecutableEdgePct: 0.1 });
    expect(es).toHaveLength(1);
    expect(es[0]).toMatchObject({ startTs: M, entryPrice: 99.1, entryFromBook: true });
    expect(es[0]!.forward[1]).toBeCloseTo(((99.9 - 99.1) / 99.1) * 100, 12);
    expect(es[0]!.forward[5]).toBeNull();
  });

  it('a gap or a sign change ends the episode; SHORT returns are inverted', () => {
    const minutes = [at(0, 101), at(1, 101), at(3, 101), at(4, 99)];
    const es = fairPriceEpisodes(minutes, opts);
    expect(es.map((e) => [e.startTs / M, e.direction])).toEqual([
      [0, 'SHORT'],
      [3, 'SHORT'],
      [4, 'LONG'],
    ]);
    expect(es[0]!.forward[1]).toBeCloseTo(0, 12);
    const sum = summarizeEpisodes(es, [1, 5]);
    expect(sum).toMatchObject({ episodes: 3, fromBook: 0 });
    expect(sum.horizons[1]!.n).toBe(2);
  });
});
