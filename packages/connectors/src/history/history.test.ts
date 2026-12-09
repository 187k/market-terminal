import { afterEach, describe, expect, it } from 'vitest';
import { EXCHANGE_IDS } from '@mip/core';
import { pauseSharedLimiter } from '../base/rate-limiter.js';
import { loadFixture } from '../test-support/replay.js';
import { json, silentLogger, startHttpServer, type TestHttpServer } from '../test-support/servers.js';
import {
  HistoryFetcher,
  OI_HISTORY_EXCHANGES,
  OI_HISTORY_STEP_MS,
  historyRequest,
  parseFundingHistory,
  parseMarkKlines,
  parseOiHistory,
} from './index.js';

// ETH perpetual, recorded 2026-12-09 (ETH ≈ 1,500). Gate's contract size is 0.01 ETH.
const fixture = (name: string) => loadFixture(import.meta.url, name);

describe('open-interest history (recorded payloads)', () => {
  for (const ex of OI_HISTORY_EXCHANGES) {
    it(`${ex}: 5-minute steps, oldest first, plausible one-side OI`, () => {
      const points = parseOiHistory(ex, fixture(`oi-${ex}`), ex === 'gate' ? 0.01 : 1);
      expect(points.length).toBeGreaterThanOrEqual(10);
      for (let i = 0; i < points.length; i++) {
        const p = points[i]!;
        expect(p.ts % OI_HISTORY_STEP_MS).toBe(0);
        if (i > 0) expect(p.ts - points[i - 1]!.ts).toBe(OI_HISTORY_STEP_MS);
        // ETH open interest per venue is in the hundreds of thousands to millions of ETH.
        expect(p.openInterest).toBeGreaterThan(100_000);
        expect(p.openInterest).toBeLessThan(10_000_000);
      }
    });
  }

  it('Bybit: takes singleOpenInterest (one side), not openInterest (both sides)', () => {
    const raw = fixture('oi-bybit').result.list[0];
    const p = parseOiHistory('bybit', fixture('oi-bybit'), 1).at(-1)!;
    expect(p.ts).toBe(Number(raw.timestamp));
    expect(p.openInterest).toBe(Number(raw.singleOpenInterest));
    expect(p.mark).toBeNull();
  });

  it('Gate: halves open_interest (both sides) and converts contracts to base units; keeps mark_price', () => {
    const raw = fixture('oi-gate')[0];
    const p = parseOiHistory('gate', fixture('oi-gate'), 0.01)[0]!;
    expect(p.ts).toBe(raw.time * 1000);
    expect(p.openInterest).toBeCloseTo((raw.open_interest / 2) * 0.01, 6);
    expect(p.mark).toBe(raw.mark_price);
  });

  it('mark-price candles: the open is the mark at the candle start', () => {
    for (const ex of ['bybit', 'binance'] as const) {
      const marks = parseMarkKlines(ex, fixture(`mark-${ex}`));
      expect(marks.length).toBeGreaterThanOrEqual(10);
      for (const m of marks) {
        expect(m.ts % OI_HISTORY_STEP_MS).toBe(0);
        expect(m.mark).toBeGreaterThan(1_000);
        expect(m.mark).toBeLessThan(2_000);
      }
    }
    expect(parseMarkKlines('binance', fixture('mark-binance'))[0]!.mark).toBe(
      Number(fixture('mark-binance')[0][1]),
    );
  });
});

describe('funding history (recorded payloads)', () => {
  for (const ex of EXCHANGE_IDS) {
    it(`${ex}: settled rates, oldest first, on whole seconds`, () => {
      const s = parseFundingHistory(ex, fixture(`funding-${ex}`));
      expect(s.length).toBeGreaterThanOrEqual(5);
      for (let i = 0; i < s.length; i++) {
        expect(s[i]!.ts % 1000).toBe(0);
        expect(Math.abs(s[i]!.rate)).toBeLessThan(0.01);
        if (i > 0) expect(s[i]!.ts).toBeGreaterThan(s[i - 1]!.ts);
      }
      // ETH settles on whole hours everywhere (8 h on most venues, every hour on Hyperliquid).
      for (const p of s) expect(p.ts % 3_600_000).toBe(0);
    });
  }

  it('keeps the mark price where the exchange reports one (Binance, BingX)', () => {
    expect(parseFundingHistory('binance', fixture('funding-binance'))[0]!.mark).toBeGreaterThan(1_000);
    expect(parseFundingHistory('bingx', fixture('funding-bingx'))[0]!.mark).toBeGreaterThan(1_000);
    expect(parseFundingHistory('bybit', fixture('funding-bybit'))[0]!.mark).toBeNull();
  });

  it('Gate: seconds become ms; the rate is "r"', () => {
    const raw = fixture('funding-gate')[0];
    const s = parseFundingHistory('gate', fixture('funding-gate'));
    expect(s.at(-1)).toEqual({ ts: raw.t * 1000, rate: Number(raw.r), mark: null });
  });

  it('drops rows without a time or rate', () => {
    expect(parseFundingHistory('gate', [{ t: 'x', r: '0.0001' }, { t: 1_796_832_000 }, null])).toEqual([]);
  });

  it('builds the documented requests', () => {
    const w = { start: 1_000_000, end: 2_000_000, page: 3 };
    expect(historyRequest('funding', 'mexc', 'ETH_USDT', w).query).toEqual({
      symbol: 'ETH_USDT',
      page_num: 3,
      page_size: 100,
    });
    expect(historyRequest('funding', 'gate', 'ETH_USDT', w).query).toMatchObject({ from: 1000, to: 2000 });
    expect(historyRequest('funding', 'hyperliquid', 'ETH', w)).toMatchObject({
      method: 'POST',
      body: { type: 'fundingHistory', coin: 'ETH', startTime: 1_000_000, endTime: 2_000_000 },
    });
    expect(historyRequest('oi', 'gate', 'ETH_USDT', w).query).toMatchObject({ from: 1000, interval: '5m' });
    expect(() => historyRequest('mark', 'gate', 'ETH_USDT', w)).toThrow(/no mark history/);
  });
});

describe('HistoryFetcher', () => {
  let server: TestHttpServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it('pages backwards (Bybit) until the start, joining the mark price by time', async () => {
    const step = OI_HISTORY_STEP_MS;
    const now = 1_000 * step;
    const seen: string[] = [];
    // 450 points of history: three pages of up to 200, newest first.
    server = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      const end = Number(url.searchParams.get('endTime') ?? url.searchParams.get('end'));
      const start = Number(url.searchParams.get('startTime') ?? url.searchParams.get('start'));
      seen.push(url.pathname);
      const ts: number[] = [];
      for (let t = Math.floor(end / step) * step; t >= start && ts.length < 200; t -= step) ts.push(t);
      if (url.pathname === '/v5/market/open-interest')
        return json(res, 200, {
          retCode: 0,
          result: { list: ts.map((t) => ({ timestamp: String(t), singleOpenInterest: String(t / step) })) },
        });
      return json(res, 200, {
        retCode: 0,
        result: {
          list: ts.filter((t) => t % (2 * step) === 0).map((t) => [String(t), '2.5', '3', '2', '2.6']),
        },
      });
    });
    const f = new HistoryFetcher(silentLogger, { bybit: server.baseUrl }, () => now);
    const points = await f.openInterest('bybit', 'ETHUSDT', now - 449 * step, 1);
    expect(points).toHaveLength(450);
    expect(points[0]!.ts).toBe(now - 449 * step);
    expect(points.at(-1)).toEqual({ ts: now, openInterest: 1_000, mark: 2.5 });
    expect(points.at(-2)!.mark).toBeNull(); // no mark candle at that time
    expect(seen.filter((p) => p === '/v5/market/open-interest')).toHaveLength(3);
  });

  it('pages Binance OI backwards: the endpoint returns the newest rows up to endTime [O]', async () => {
    const step = OI_HISTORY_STEP_MS;
    const now = 3_000 * step;
    const starts: (string | null)[] = [];
    // Like the live endpoint: ignores startTime, returns the newest 500 rows ≤ endTime, ascending.
    server = await startHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      const end = Number(url.searchParams.get('endTime'));
      if (url.pathname === '/futures/data/openInterestHist') {
        starts.push(url.searchParams.get('startTime'));
        const ts: number[] = [];
        for (let t = Math.floor(end / step) * step; ts.length < 500; t -= step) ts.unshift(t);
        return json(
          res,
          200,
          ts.map((t) => ({ timestamp: t, sumOpenInterest: String(t / step) })),
        );
      }
      return json(res, 200, []); // mark klines: none
    });
    const f = new HistoryFetcher(silentLogger, { binance: server.baseUrl }, () => now);
    const points = await f.openInterest('binance', 'BTCUSDT', now - 1_199 * step, 1);
    expect(points).toHaveLength(1_200);
    expect(points[0]!.ts).toBe(now - 1_199 * step);
    expect(points.at(-1)!.ts).toBe(now);
    expect(starts).toHaveLength(3);
  });

  it('pages by number (MEXC) and returns only settlements after `since`', async () => {
    const h = 3_600_000;
    server = await startHttpServer((req, res) => {
      const page = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('page_num'));
      const list = Array.from({ length: 100 }, (_, i) => ({
        settleTime: (1_000 - (page - 1) * 100 - i) * 8 * h,
        fundingRate: 0.0001,
      }));
      json(res, 200, { success: true, data: { resultList: list } });
    });
    const f = new HistoryFetcher(silentLogger, { mexc: server.baseUrl }, () => 1_000 * 8 * h);
    const s = await f.funding('mexc', 'ETH_USDT', 850 * 8 * h);
    expect(s).toHaveLength(150);
    expect(s[0]!.ts).toBe(851 * 8 * h);
  });

  it('fails at once while the exchange is paused', async () => {
    pauseSharedLimiter('bitget/rest', Date.now() + 60 * 60_000);
    const f = new HistoryFetcher(silentLogger);
    await expect(f.funding('bitget', 'ETHUSDT', 0)).rejects.toThrow(/paused/);
  });
});
