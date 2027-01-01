import { describe, expect, it } from 'vitest';
import type { FundingSettlementPoint, OiHistoryPoint } from '@mip/connectors';
import { createLogger, type Candle, type ExchangeId, type InstrumentInfo } from '@mip/core';
import { CandleSync, candleRange, toStored, type StoredCandle } from './candles.js';
import { FundingSync, fundingDue } from './funding-sync.js';
import { OiBackfill } from './oi-backfill.js';
import { RequestPacer } from './pacer.js';
import { partitionDay, partitionName, partitionPlan } from './partitions.js';
import { HistoryRollup, daysToRoll, finalPassMs, type RollupStore } from './rollup.js';

const logger = createLogger({ service: 'test', level: 'silent' });
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 10, 12, 0, 30);
const pacer = () => new RequestPacer({}, 0, async () => undefined);

const instrument = (exchange: ExchangeId, symbol: string, contractSize = 1): InstrumentInfo =>
  ({ exchange, symbol, contractSize }) as InstrumentInfo;

describe('RequestPacer', () => {
  it('runs one task at a time per exchange, in order, and keeps going after a failure', async () => {
    const p = pacer();
    const log: string[] = [];
    const task =
      (name: string, fail = false) =>
      async () => {
        log.push(`start ${name}`);
        await new Promise((r) => setTimeout(r, 5));
        log.push(`end ${name}`);
        if (fail) throw new Error(name);
        return name;
      };
    const results = await Promise.allSettled([p.run('bybit', task('a', true)), p.run('bybit', task('b'))]);
    expect(log).toEqual(['start a', 'end a', 'start b', 'end b']);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled']);
    p.stop();
    await expect(p.run('bybit', task('c'))).rejects.toThrow(/stopped/);
  });
});

describe('OiBackfill', () => {
  it('fills history older than the snapshot writer’s last minutes, once per instrument', async () => {
    const filled: { symbol: string; points: OiHistoryPoint[] }[] = [];
    const notified: [string, number][] = [];
    const requested: string[] = [];
    const b = new OiBackfill({
      source: {
        openInterest: async (_ex, symbol, from, contractSize) => {
          requested.push(`${symbol}@${(T0 - from) / HOUR}h×${contractSize}`);
          return [
            { ts: T0 - 10 * MIN - 30_000, openInterest: 1, mark: 5 },
            { ts: Math.floor(T0 / MIN) * MIN - MIN, openInterest: 2, mark: null }, // too recent
          ];
        },
      },
      store: {
        fill: async (_ex, symbol, points) => {
          filled.push({ symbol, points: [...points] });
          return points.length;
        },
      },
      pacer: pacer(),
      hours: 6,
      logger,
      onFilled: (ex, rows) => notified.push([ex, rows]),
      now: () => T0,
    });
    const list = [
      instrument('gate', 'BTC_USDT', 0.0001),
      instrument('mexc', 'BTC_USDT'),
      instrument('bybit', 'BTCUSDT'),
    ];
    await b.run(list);
    expect(requested.sort()).toEqual(['BTCUSDT@6h×1', 'BTC_USDT@6h×0.0001']);
    expect(filled.every((f) => f.points.length === 1 && f.points[0]!.openInterest === 1)).toBe(true);
    expect(notified.sort()).toEqual([
      ['bybit', 1],
      ['gate', 1],
    ]);
    await b.run(list);
    expect(requested).toHaveLength(2);
  });

  it('retries a failed instrument on the next run', async () => {
    let calls = 0;
    const b = new OiBackfill({
      source: {
        openInterest: async () => {
          calls++;
          if (calls === 1) throw new Error('timeout');
          return [];
        },
      },
      store: { fill: async () => 0 },
      pacer: pacer(),
      hours: 6,
      logger,
      onFilled: () => undefined,
      now: () => T0,
    });
    await b.run([instrument('binance', 'ETHUSDT')]);
    await b.run([instrument('binance', 'ETHUSDT')]);
    expect(calls).toBe(2);
  });
});

describe('funding history', () => {
  it('is due without history, after the next settlement, and not while recently attempted', () => {
    expect(fundingDue(undefined, 8, undefined, T0)).toBe(true);
    expect(fundingDue(T0 - 8 * HOUR, 8, undefined, T0)).toBe(false); // 2 min grace not over
    expect(fundingDue(T0 - 8 * HOUR - 3 * MIN, 8, undefined, T0)).toBe(true);
    expect(fundingDue(T0 - 8 * HOUR - 3 * MIN, 8, T0 - 10 * MIN, T0)).toBe(false);
    expect(fundingDue(T0 - 2 * HOUR, undefined, undefined, T0)).toBe(true); // unknown interval: hourly
  });

  it('loads history once, then asks again only when a settlement is due', async () => {
    let now = T0;
    const inserted: FundingSettlementPoint[] = [];
    const calls: number[] = [];
    const last = T0 - 2 * HOUR;
    const sync = new FundingSync({
      source: {
        funding: async (_ex, _s, since) => {
          calls.push(since);
          return since < last ? [{ ts: last, rate: 0.0001, mark: null }] : [];
        },
      },
      store: {
        latest: async () => new Map(),
        insert: async (_e, _s, points) => {
          inserted.push(...points);
          return points.length;
        },
        purge: async () => 0,
      },
      pacer: pacer(),
      historyDays: 30,
      retentionDays: 0,
      intervals: () => new Map([['bybit:BTCUSDT', 8]]),
      logger,
      now: () => now,
    });
    sync.setInstruments([{ exchange: 'bybit', symbol: 'BTCUSDT' }]);
    await sync.sweep();
    expect(calls).toEqual([T0 - 30 * DAY]);
    expect(inserted).toHaveLength(1);
    now += HOUR;
    await sync.sweep();
    expect(calls).toHaveLength(1); // next settlement 8 h after the last
    now = last + 8 * HOUR + 3 * MIN;
    await sync.sweep();
    expect(calls).toEqual([T0 - 30 * DAY, last]);
    now += 10 * MIN;
    await sync.sweep();
    expect(calls).toHaveLength(2); // nothing new yet: wait 30 min before asking again
  });
});

describe('candles', () => {
  it('asks for closed candles after the newest stored, never more than the backfill', () => {
    const before = Math.floor((T0 - 10_000) / MIN) * MIN;
    expect(candleRange(undefined, T0, 24, 5)).toEqual({ from: before - 24 * 60 * MIN, before });
    expect(candleRange(before - 7 * MIN, T0, 24, 5)).toEqual({ from: before - 6 * MIN, before });
    expect(candleRange(before - 30 * DAY, T0, 1, 5).from).toBe(before - 60 * MIN);
    expect(candleRange(undefined, T0, 0, 5).from).toBe(before - 6 * MIN);
  });

  it('drops BingX volume (undocumented unit) and keeps the rest', () => {
    const c: Candle = { openTime: 0, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10, turnover: null };
    expect(toStored('bingx', c).volume).toBeNull();
    expect(toStored('bybit', c).volume).toBe(10);
  });

  it('pages back to the start of the gap and stores each candle once', async () => {
    const stored: StoredCandle[] = [];
    const requests: { limit: number; before?: number }[] = [];
    const sync = new CandleSync({
      source: {
        fetch: async (_ex, _s, _i, q) => {
          requests.push({ limit: q.limit, ...(q.before !== undefined ? { before: q.before } : {}) });
          const out: Candle[] = [];
          for (let t = q.before! - q.limit * MIN; t < q.before!; t += MIN)
            out.push({ openTime: t, open: 1, high: 1, low: 1, close: 1, volume: 1, turnover: 1 });
          return out;
        },
      },
      store: {
        latest: async () => new Map(),
        insert: async (_e, _s, candles) => {
          stored.push(...candles);
          return candles.length;
        },
      },
      pacer: pacer(),
      syncMinutes: 5,
      backfillHours: 12,
      logger,
      now: () => T0,
    });
    sync.setInstruments([instrument('bybit', 'BTCUSDT')]);
    await sync.sweep();
    expect(requests.map((r) => r.limit)).toEqual([500, 220]);
    expect(stored).toHaveLength(720);
    expect(new Set(stored.map((c) => c.openTime)).size).toBe(720);
    await sync.sweep();
    expect(requests).toHaveLength(2); // nothing new closed since
  });

  it('refills a whole day although the exchange returns smaller pages (OKX: 300)', async () => {
    const stored: StoredCandle[] = [];
    const sync = new CandleSync({
      source: {
        fetch: async (_ex, _s, _i, q) =>
          Array.from({ length: Math.min(300, q.limit) }, (_, i, n = Math.min(300, q.limit)) => ({
            openTime: q.before! - (n - i) * MIN,
            open: 1,
            high: 1,
            low: 1,
            close: 1,
            volume: 1,
            turnover: 1,
          })),
      },
      store: {
        latest: async () => new Map(),
        insert: async (_e, _s, candles) => (stored.push(...candles), candles.length),
      },
      pacer: pacer(),
      syncMinutes: 5,
      backfillHours: 24,
      logger,
      now: () => T0,
    });
    sync.setInstruments([instrument('okx', 'BTC-USDT-SWAP')]);
    await sync.sweep();
    expect(stored).toHaveLength(1_440);
  });
});

describe('partitions', () => {
  it('names partitions by UTC day and parses them back', () => {
    const day = Date.UTC(2026, 11, 10);
    expect(partitionName('market_snapshots', day)).toBe('market_snapshots_p20261210');
    expect(partitionDay('market_snapshots', 'market_snapshots_p20261210')).toBe(day);
    expect(partitionDay('market_snapshots', 'market_snapshots_default')).toBeNull();
    expect(partitionDay('market_snapshots', 'candles_1m_p20261210')).toBeNull();
  });

  it('creates retained and coming days, drops days that ended before the retention cutoff', () => {
    const today = Date.UTC(2026, 11, 10);
    const existing = [3, 4, 5, 9, 10].map((d) => partitionName('candles_1m', Date.UTC(2026, 11, d)));
    const plan = partitionPlan('candles_1m', [...existing, 'candles_1m_default'], today + 12 * HOUR, 5);
    // cutoff = Dec 5 12:00 → Dec 3 and 4 end before it; Dec 5 is kept (partly retained).
    expect(plan.drop).toEqual(['candles_1m_p20261203', 'candles_1m_p20261204']);
    expect(plan.create.map((d) => new Date(d).getUTCDate())).toEqual([6, 7, 8, 11, 12]);
    expect(plan.cutoff).toBe(today + 12 * HOUR - 5 * DAY);
  });
});

describe('roll-up', () => {
  it('rolls each complete retained day once, and once more after the backfill horizon', () => {
    const today = Date.UTC(2026, 11, 10);
    const now = today + 30 * MIN;
    const days = daysToRoll(new Map(), now, 3, 25 * HOUR);
    expect(days.map((d) => new Date(d).getUTCDate())).toEqual([8, 9]);
    const done = new Map([
      [Date.UTC(2026, 11, 8), Date.UTC(2026, 11, 9, 0, 5)],
      [Date.UTC(2026, 11, 9), today + 5 * MIN],
    ]);
    expect(daysToRoll(done, now, 3, 25 * HOUR)).toEqual([]);
    // Dec 8 ended 24.5 h ago; at 25 h it gets its final pass.
    expect(daysToRoll(done, today + 61 * MIN, 3, 25 * HOUR)).toEqual([Date.UTC(2026, 11, 8)]);
    done.set(Date.UTC(2026, 11, 8), today + 62 * MIN);
    expect(daysToRoll(done, today + 2 * HOUR, 3, 25 * HOUR)).toEqual([]);
  });

  it('rolls 5-minute and hourly bars, marks the day and purges per resolution', async () => {
    const calls: string[] = [];
    const store: RollupStore = {
      doneDays: async () => new Map(),
      rollDay: async (day, r) => {
        calls.push(`roll ${new Date(day).getUTCDate()} ${r}`);
        return 1;
      },
      markDone: async (day) => void calls.push(`done ${new Date(day).getUTCDate()}`),
      purgeBars: async (r, before) => {
        calls.push(`purge ${r} ${(T0 - before) / DAY}`);
        return 0;
      },
    };
    await new HistoryRollup({
      store,
      logger,
      minuteRetentionDays: 2,
      backfillHours: 24,
      bar5mRetentionDays: 180,
      bar1hRetentionDays: 0,
      now: () => T0,
    }).run();
    expect(calls).toEqual(['roll 9 5', 'roll 9 60', 'done 9', 'purge 5 180']);
  });
});

describe('finalPassMs', () => {
  it('waits for the backfill horizon, but never past the minute retention', () => {
    const H = 3_600_000;
    expect(finalPassMs(24, 7)).toBe(25 * H);
    // a 7-day OI backfill with 7 days of minute data: the pass must run while the day is still kept
    expect(finalPassMs(168, 7)).toBe(6 * 24 * H - H);
    expect(finalPassMs(168, 1)).toBe(0);
  });
});
