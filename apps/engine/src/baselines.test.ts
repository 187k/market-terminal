import { describe, expect, it } from 'vitest';
import {
  BaselineBook,
  BUCKET_MS,
  MIN_VOLATILITY_MINUTES,
  VolatilityBook,
  type BucketRow,
} from './baselines.js';

const DAY = 86_400_000;
const NOW = Math.floor(1_800_000_000_000 / DAY) * DAY + 10 * 3_600_000 + 7 * 60_000;

/** A bucket source over fixed rows that records the ranges it was asked for. */
function source(rows: BucketRow[]) {
  const calls: [number, number][] = [];
  return {
    calls,
    buckets: async (from: number, to: number) => {
      calls.push([from, to]);
      return rows.filter((r) => r.ts >= from && r.ts < to);
    },
  };
}

function rowsFor(fromTs: number, toTs: number, oiAt: (i: number) => number | null): BucketRow[] {
  const out: BucketRow[] = [];
  for (let ts = fromTs, i = 0; ts < toTs; ts += BUCKET_MS, i++)
    out.push({ exchange: 'bybit', symbol: 'X', ts, values: { openInterest: oiAt(i) } });
  return out;
}

describe('BaselineBook', () => {
  it('loads the baseline period one UTC day at a time and computes OI-change median and MAD', async () => {
    const rows = rowsFor(NOW - 3 * DAY, NOW, (i) => (i % 2 ? 101_000 : 100_000));
    const src = source(rows);
    const book = new BaselineBook(src, ['openInterest'], 2);
    await book.refresh(NOW);
    // 2 days back from the last complete bucket: 3 day segments (partial, full, partial)
    expect(src.calls.length).toBe(3);
    for (const [a, b] of src.calls) expect(Math.floor(a / DAY)).toBe(Math.floor((b - 1) / DAY));
    const b5 = book.oiChange('bybit', 'X', 5 * 60_000)!;
    // changes alternate +1 % and −0.99 %: the median is one of them (or between), the MAD at most 2
    expect(b5.n).toBeGreaterThan(500);
    expect(Math.abs(b5.median)).toBeLessThanOrEqual(1);
    expect(b5.mad).toBeLessThanOrEqual(2);
    // 10-minute lag: always the same value → MAD 0 (z-scores then report "no variation")
    expect(book.oiChange('bybit', 'X', 10 * 60_000)).toMatchObject({ median: 0, mad: 0 });
    expect(book.coverageMs()).toBeGreaterThan(1.9 * DAY);
  });

  it('skips missing buckets instead of filling them and tops up with new buckets only', async () => {
    const rows = rowsFor(NOW - DAY, NOW + 3_600_000, (i) => (i % 10 === 3 ? null : 100_000 + i));
    const src = source(rows);
    const book = new BaselineBook(src, ['openInterest'], 1);
    await book.refresh(NOW);
    const before = book.oiChange('bybit', 'X', BUCKET_MS)!.n;
    src.calls.length = 0;
    await book.refresh(NOW + 30 * 60_000);
    expect(src.calls).toHaveLength(1);
    expect(src.calls[0]![1] - src.calls[0]![0]).toBe(30 * 60_000);
    const after = book.oiChange('bybit', 'X', BUCKET_MS)!;
    // the window moved: still about one day of pairs, each gap removing two of them
    expect(Math.abs(after.n - before)).toBeLessThanOrEqual(6);
    const series = book.series('openInterest', 'bybit', 'X');
    expect(series.length).toBe(288);
    expect(series.some((v) => Number.isNaN(v))).toBe(true);
  });

  it('a changed baseline length reloads', async () => {
    const src = source(rowsFor(NOW - 5 * DAY, NOW, () => 100_000));
    const book = new BaselineBook(src, ['openInterest'], 1);
    await book.refresh(NOW);
    await book.setDays(3, NOW);
    expect(book.days).toBe(3);
    expect(book.series('openInterest', 'bybit', 'X').length).toBe(3 * 288);
    expect(book.coverageMs()).toBeGreaterThan(2.9 * DAY);
  });

  it('reload re-reads older rows (a backfill) and keeps the old baselines until it is done', async () => {
    const rows = rowsFor(NOW - DAY, NOW, (i) => (i < 200 ? null : 100_000 + (i % 3)));
    const src = source(rows);
    const book = new BaselineBook(src, ['openInterest'], 1);
    await book.refresh(NOW);
    const before = book.oiChange('bybit', 'X', BUCKET_MS)!.n;
    // the backfill fills the older buckets
    for (const r of rows) r.values.openInterest ??= 100_000;
    const pending = book.reload(NOW);
    expect(book.oiChange('bybit', 'X', BUCKET_MS)!.n).toBe(before);
    await pending;
    expect(book.oiChange('bybit', 'X', BUCKET_MS)!.n).toBeGreaterThan(before + 150);
  });

  it('no history means no baseline', async () => {
    const book = new BaselineBook(source([]), ['openInterest'], 7);
    await book.refresh(NOW);
    expect(book.oiChange('bybit', 'X', BUCKET_MS)).toBeNull();
    expect(book.coverageMs()).toBe(0);
  });
});

describe('VolatilityBook', () => {
  it('turns return moments into σ and needs half a day of minutes', async () => {
    const n = MIN_VOLATILITY_MINUTES;
    const book = new VolatilityBook({
      moments: async () => [
        // returns ±0.1 %: sum 0, sum of squares n × 0.01 → σ ≈ 0.1
        { exchange: 'bybit', symbol: 'A', n, sum: 0, sumSq: n * 0.01 },
        { exchange: 'bybit', symbol: 'B', n: n - 1, sum: 0, sumSq: (n - 1) * 0.01 },
      ],
    });
    expect(await book.refresh(NOW)).toBe(1);
    expect(book.sigma('bybit', 'A')!.sigmaPct).toBeCloseTo(0.1, 3);
    expect(book.sigma('bybit', 'B')).toBeNull();
  });
});

describe('BaselineBook quote baselines (Stage 7, 2B)', () => {
  const quoteRows = (from: number, to: number) => {
    const out: BucketRow[] = [];
    for (let ts = from, i = 0; ts < to; ts += BUCKET_MS, i++) {
      // A: ask 0.1 % above mark, B and C around 100; A's book sits 0.2 % below them.
      const wobble = (i % 3) * 0.01;
      out.push({
        exchange: 'a',
        symbol: 'X',
        ts,
        values: { mark: 99.8, bid: 99.7 + wobble, ask: 99.9 + wobble, bidSize: 10, askSize: 10 },
      });
      out.push({
        exchange: 'b',
        symbol: 'X',
        ts,
        values: { mark: 100, bid: 99.95, ask: 100.05, bidSize: 10, askSize: 10 },
      });
      // C is a 1000× contract: prices per contract
      out.push({
        exchange: 'c',
        symbol: '1000X',
        ts,
        values: { mark: 100_000, bid: 99_950, ask: 100_050, bidSize: 0.01, askSize: 0.01 },
      });
    }
    return out;
  };

  it('premium median and MAD per side', async () => {
    const book = new BaselineBook(
      source(quoteRows(NOW - DAY, NOW)),
      ['mark', 'bid', 'ask', 'bidSize', 'askSize'],
      1,
    );
    await book.refresh(NOW);
    const ask = book.premium('a', 'X', 'ask', 1)!;
    expect(ask.n).toBeGreaterThan(250);
    // values are stored as Float32
    expect(ask.median).toBeCloseTo(((99.91 - 99.8) / 99.8) * 100, 4);
    expect(ask.mad).toBeGreaterThan(0);
    expect(book.premium('b', 'X', 'bid', 1)).toMatchObject({ mad: 0 });
    expect(book.premium('zz', 'X', 'bid', 1)).toBeNull();
  });

  it('consensus edge history, multiplier-normalised, leave-one-out', async () => {
    const book = new BaselineBook(
      source(quoteRows(NOW - DAY, NOW)),
      ['mark', 'bid', 'ask', 'bidSize', 'askSize'],
      1,
    );
    await book.refresh(NOW);
    const legs = [
      { exchange: 'a', symbol: 'X', multiplier: 1 },
      { exchange: 'b', symbol: 'X', multiplier: 1 },
      { exchange: 'c', symbol: '1000X', multiplier: 1000 },
    ];
    // A's ask vs the consensus of B and C (both mid 100): about 0.09 % below
    const a = book.consensus(legs, { exchange: 'a', symbol: 'X' }, 'long', 1, 2)!;
    expect(a.median).toBeCloseTo(((100 - 99.91) / 100) * 100, 3);
    // B's bid vs A and C: never above them by much; three venues needed for two others each
    expect(book.consensus(legs, { exchange: 'b', symbol: 'X' }, 'short', 1, 2)!.n).toBeGreaterThan(250);
    expect(book.consensus(legs, { exchange: 'a', symbol: 'X' }, 'long', 1, 3)).toBeNull();
  });
});
