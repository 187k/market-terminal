import { describe, expect, it } from 'vitest';
import { liveVsSettledStats, markBefore, mergeSettlements } from './funding-history.js';

const H = 3_600_000;

describe('mergeSettlements', () => {
  it('prefers the exchange rate and keeps inferred settlements the history lacks', () => {
    const r = mergeSettlements(
      [{ at: 8 * H, rate: 0.0002, mark: null }],
      [
        { at: 8 * H + 1_000, rate: 0.00019, mark: 100 },
        { at: 16 * H, rate: 0.0003, mark: 101 },
      ],
      [],
    );
    expect(r.settlements).toEqual([
      { at: 8 * H, rate: 0.0002, mark: 100 },
      { at: 16 * H, rate: 0.0003, mark: 101 },
    ]);
    expect(r).toMatchObject({ fromHistory: 1, inferred: 1 });
  });

  it('takes the mark from snapshots when neither source has one, never older than the limit', () => {
    const marks = [
      { ts: 8 * H - 120_000, mark: 99 },
      { ts: 8 * H - 60_000, mark: 100 },
      { ts: 8 * H + 60_000, mark: 105 },
    ];
    const r = mergeSettlements([{ at: 8 * H, rate: 0.0001, mark: null }], [], marks);
    expect(r.settlements[0]!.mark).toBe(100);
    expect(
      mergeSettlements([{ at: 8 * H, rate: 0.0001, mark: null }], [], marks, 60_000, 30_000).settlements[0]!
        .mark,
    ).toBeNull();
  });

  it('keeps the exchange mark when it reports one', () => {
    const r = mergeSettlements([{ at: H, rate: 0.0001, mark: 50 }], [{ at: H, rate: 0.0001, mark: 49 }], []);
    expect(r.settlements).toEqual([{ at: H, rate: 0.0001, mark: 50 }]);
  });
});

describe('markBefore', () => {
  it('ignores later points and points without a mark', () => {
    expect(
      markBefore(
        [
          { ts: 10, mark: null },
          { ts: 5, mark: 2 },
          { ts: 20, mark: 3 },
        ],
        15,
        100,
      ),
    ).toBe(2);
    expect(markBefore([], 15, 100)).toBeNull();
  });
});

describe('liveVsSettledStats', () => {
  it('counts exact matches, sign agreement and the median difference', () => {
    const s = liveVsSettledStats([
      { live: 0.0001, settled: 0.0001 },
      { live: 0.0002, settled: 0.0001 },
      { live: -0.0001, settled: 0.0001 },
      { live: 0.0001, settled: 0.0001 },
    ]);
    expect(s.count).toBe(4);
    expect(s.exactShare).toBe(0.5);
    expect(s.sameSignShare).toBe(0.75);
    expect(s.medianAbsDiff).toBeCloseTo(0.00005, 10);
  });

  it('is empty without pairs', () => {
    expect(liveVsSettledStats([])).toEqual({
      count: 0,
      exactShare: null,
      medianAbsDiff: null,
      sameSignShare: null,
    });
  });
});
