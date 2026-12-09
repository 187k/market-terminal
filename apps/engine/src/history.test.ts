import { describe, expect, it } from 'vitest';
import { SnapshotHistory, type HistoryRow } from './history.js';

const MIN = 60_000;
const NOW = 1_800_000_000_000;

const row = (exchange: string, ts: number, openInterest: number | null = 1): HistoryRow => ({
  exchange,
  symbol: 'X',
  ts,
  mark: 1,
  last: 1,
  openInterest,
  fundingRate: null,
  fundingInterval: null,
  nextFundingTime: null,
});

describe('SnapshotHistory', () => {
  it('reloads one exchange with backfilled rows older than what refresh() already read', async () => {
    const rows: HistoryRow[] = [row('bybit', NOW - 10 * MIN), row('mexc', NOW - 10 * MIN)];
    const h = new SnapshotHistory(
      {
        since: async (after, exchange) =>
          rows
            .filter((r) => r.ts > after && (exchange === undefined || r.exchange === exchange))
            .sort((a, b) => a.ts - b.ts),
      },
      9 * 60 * MIN,
    );
    await h.refresh(NOW);
    expect(h.coverageMs(NOW, 'bybit')).toBe(10 * MIN);
    // The collector backfills Bybit 4 h back.
    for (let t = NOW - 240 * MIN; t < NOW - 10 * MIN; t += 5 * MIN) rows.push(row('bybit', t, 2));
    expect(await h.refresh(NOW)).toBe(0);
    await h.reloadExchange('bybit', NOW);
    expect(h.series('bybit', 'X')).toHaveLength(47);
    expect(h.series('bybit', 'X')[0]!.ts).toBe(NOW - 240 * MIN);
    expect(h.coverageMs(NOW, 'bybit')).toBe(240 * MIN);
    // Other exchanges are untouched and keep their own coverage.
    expect(h.series('mexc', 'X')).toHaveLength(1);
    expect(h.coverageMs(NOW, 'mexc')).toBe(10 * MIN);
    expect(h.coverageMs(NOW, 'gate')).toBe(0);
    expect(h.coverageMs(NOW)).toBe(240 * MIN);
    // New rows keep arriving through refresh().
    rows.push(row('bybit', NOW + MIN));
    expect(await h.refresh(NOW + 2 * MIN)).toBe(1);
    expect(h.series('bybit', 'X').at(-1)!.ts).toBe(NOW + MIN);
  });
});
