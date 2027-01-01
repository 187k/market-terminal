import { afterEach, describe, expect, it } from 'vitest';
import { SPOT_EXCHANGE_IDS, SPOT_FIELDS, type InstrumentInfo, type SpotExchangeId } from '@mip/core';
import type { ExchangeConnector } from './base/connector.js';
import { binanceSpotInstrument, isBinanceSpotPair, parseBinanceSpotTicker } from './binance/spot.js';
import {
  bybitSpotInstrument,
  isBybitSpotPair,
  parseBybitSpotTicker,
  parseBybitSpotTop,
} from './bybit/spot.js';
import { parseOrderBook } from './depth/index.js';
import { klineRequest, parseKlines } from './klines/index.js';
import { isOkxSpotPair, okxSpotInstrument, parseOkxSpotTicker } from './okx/spot.js';
import { SPOT_CAPABILITIES, SPOT_CONNECTOR_FACTORIES } from './registry.js';
import {
  collectingSink,
  loadFixture,
  startReplayExchange,
  type ReplayExchange,
} from './test-support/replay.js';
import { silentLogger, waitFor } from './test-support/servers.js';

// Recorded from the live spot APIs with tools/record.mjs <exchange>-spot (2027-01-01).
const fx = (ex: SpotExchangeId, name: string) =>
  loadFixture(new URL(`./${ex}/x`, import.meta.url).href, `spot-${name}`);
const instrumentFile = (ex: SpotExchangeId) =>
  fx(ex, ex === 'binance' ? 'rest-exchange-info' : 'rest-instruments');

const PAIRS: Record<SpotExchangeId, () => InstrumentInfo[]> = {
  bybit: () => instrumentFile('bybit').result.list.filter(isBybitSpotPair).map(bybitSpotInstrument),
  okx: () => instrumentFile('okx').data.filter(isOkxSpotPair).map(okxSpotInstrument),
  binance: () => instrumentFile('binance').symbols.filter(isBinanceSpotPair).map(binanceSpotInstrument),
};

describe('spot pairs (recorded payloads)', () => {
  it('keeps ordinary USDT pairs and drops stocks, commodities, double-fee pairs and USDC', () => {
    expect(PAIRS.bybit().map((i) => i.symbol)).toEqual(['BTCUSDT', 'ETHUSDT', 'PEPEUSDT']);
    expect(PAIRS.okx().map((i) => i.symbol)).toEqual(['BTC-USDT', 'ETH-USDT', 'PEPE-USDT']);
    expect(
      PAIRS.binance()
        .map((i) => i.symbol)
        .sort(),
    ).toEqual(['1000SATSUSDT', 'BTCUSDT', 'ETHUSDT']);
  });

  it('reads the order step, minimum size and minimum value in base units', () => {
    const btc = (ex: SpotExchangeId) => PAIRS[ex]().find((i) => i.asset === 'BTC')!;
    expect(btc('bybit')).toMatchObject({ qtyStep: 1e-6, minQty: 1e-6, minNotional: 5, tickSize: 0.1 });
    expect(btc('okx')).toMatchObject({ qtyStep: 1e-8, minQty: 1e-5, minNotional: null, contractSize: 1 });
    expect(btc('binance')).toMatchObject({ qtyStep: 1e-5, minQty: 1e-5, minNotional: 5 });
    expect(PAIRS.binance().find((i) => i.symbol === '1000SATSUSDT')).toMatchObject({
      asset: 'SATS',
      multiplier: 1000,
    });
    for (const ex of SPOT_EXCHANGE_IDS) expect(btc(ex).maxLeverage.available).toBe(false);
  });
});

describe('spot tickers (recorded payloads)', () => {
  it('OKX: turnover is the quote volume, sizes are base units', () => {
    const t = fx('okx', 'rest-tickers').data.find((x: any) => x.instId === 'BTC-USDT');
    const v = parseOkxSpotTicker(t);
    expect(v.turnover24h).toBe(Number(t.volCcy24h));
    // Turnover ÷ base volume is a price: proof that the two fields are not a swap's contracts and coins.
    expect(v.turnover24h! / Number(t.vol24h) / v.last!).toBeCloseTo(1, 1);
    expect(v.bidSize).toBe(Number(t.bidSz));
  });

  it('Bybit: last from `tickers`, bid and ask from `orderbook.1`', () => {
    const ws = fx('bybit', 'ws-0');
    const ticker = parseBybitSpotTicker(ws['tickers.BTCUSDT:snapshot'][0].data);
    expect(Object.keys(ticker).sort()).toEqual(['last', 'turnover24h']);
    const d = ws['orderbook.1.BTCUSDT:snapshot'][0].data;
    expect(parseBybitSpotTop(d)).toEqual({
      bid: Number(d.b[0][0]),
      bidSize: Number(d.b[0][1]),
      ask: Number(d.a[0][0]),
      askSize: Number(d.a[0][1]),
    });
  });

  it('an empty side of the book is no price, not the previous one', () => {
    expect(parseBybitSpotTop({ b: [], a: [['2', '1']] })).toMatchObject({ bid: 0, bidSize: 0, ask: 2 });
    expect(parseOkxSpotTicker({ last: '1', bidPx: '', askPx: '2' })).toMatchObject({ bid: 0, ask: 2 });
  });

  it('Binance: one stream carries every field', () => {
    const d = fx('binance', 'ws-0').ticker[0].data;
    expect(Object.keys(parseBinanceSpotTicker(d)).sort()).toEqual([...SPOT_FIELDS].sort());
  });
});

describe('spot order books and candles (recorded payloads)', () => {
  for (const ex of SPOT_EXCHANGE_IDS) {
    it(`${ex}: best bid below best ask, levels in order`, () => {
      const b = parseOrderBook(ex, 'ETH', fx(ex, 'rest-orderbook'), 1, 123);
      expect(b.bids).toHaveLength(5);
      expect(b.asks).toHaveLength(5);
      expect(b.bids[0]![0]).toBeLessThan(b.asks[0]![0]);
      expect(b.bids[0]![0]).toBeGreaterThan(b.bids[4]![0]);
      // Binance sends no time with a spot book: the receive time stands in.
      if (ex === 'binance') expect(b.ts).toBe(123);
    });

    it(`${ex}: one-minute candles whose turnover ÷ volume is a price inside the candle`, () => {
      const cs = parseKlines(ex, fx(ex, 'rest-klines'), { limit: 10, contractSize: 1 }, 'spot');
      expect(cs).toHaveLength(5);
      for (const [i, c] of cs.entries()) {
        if (i > 0) expect(c.openTime - cs[i - 1]!.openTime).toBe(60_000);
        expect(c.turnover! / c.volume).toBeGreaterThanOrEqual(c.low * 0.9999);
        expect(c.turnover! / c.volume).toBeLessThanOrEqual(c.high * 1.0001);
      }
    });
  }

  it('asks the spot market, not the perpetual of the same name', () => {
    const r = (ex: SpotExchangeId) => klineRequest(ex, 'ETHUSDT', '1m', { limit: 5 }, 0, 'spot');
    expect(r('bybit').query).toMatchObject({ category: 'spot', symbol: 'ETHUSDT' });
    expect(r('binance').path).toBe('/api/v3/klines');
    expect(klineRequest('bybit', 'ETHUSDT', '1m', { limit: 5 }, 0).query).toMatchObject({
      category: 'linear',
    });
    expect(() => klineRequest('gate', 'ETH_USDT', '1m', { limit: 5 }, 0, 'spot')).toThrow(/no spot/);
  });
});

describe('spot connectors against a local replay of recorded traffic', () => {
  let ex: ReplayExchange | null = null;
  let connector: ExchangeConnector | null = null;
  afterEach(async () => {
    await connector?.stop();
    await ex?.close();
    connector = null;
    ex = null;
  });

  const REST: Record<SpotExchangeId, () => Record<string, unknown>> = {
    bybit: () => ({
      '/v5/market/instruments-info': instrumentFile('bybit'),
      '/v5/market/tickers': fx('bybit', 'rest-tickers'),
    }),
    okx: () => ({
      '/api/v5/public/instruments': instrumentFile('okx'),
      '/api/v5/market/tickers': fx('okx', 'rest-tickers'),
    }),
    binance: () => ({
      '/api/v3/exchangeInfo': instrumentFile('binance'),
      '/api/v3/ticker/24hr': fx('binance', 'rest-ticker-24hr'),
    }),
  };

  for (const id of SPOT_EXCHANGE_IDS)
    it(`${id}: loads, subscribes in allowed batches and streams every field`, async () => {
      const subscribes: string[][] = [];
      const recorded = Object.values(fx(id, 'ws-0') as Record<string, any[]>).flat();
      ex = await startReplayExchange({
        rest: REST[id](),
        onMessage: (text, send) => {
          if (text === 'ping') return send('pong');
          const msg = JSON.parse(text);
          const args = msg.args ?? msg.params;
          if (!args) return;
          subscribes.push(args);
          for (const m of recorded) if (m.topic || m.arg || m.stream) send(m);
        },
      });
      const rec = collectingSink();
      connector = SPOT_CONNECTOR_FACTORIES[id]({
        logger: silentLogger,
        sink: rec.sink,
        endpoints: { restUrl: ex.restUrl, wsUrl: ex.wsUrl },
      });
      const boot = await connector.loadMarkets();
      expect(boot.instruments).toHaveLength(3);
      expect(boot.updates).toHaveLength(3);
      const btc = boot.instruments.find((i) => i.asset === 'BTC')!.symbol;
      connector.setTracked(boot.instruments.map((i) => i.symbol));
      await connector.start();
      const seen = () =>
        new Set(rec.updates.filter((u) => u.symbol === btc).flatMap((u) => Object.keys(u.values)));
      await waitFor(() => SPOT_FIELDS.every((f) => seen().has(f)), 3_000, `${id} spot fields`);
      expect(rec.updates.every((u) => u.exchangeTs !== null && u.connection !== null)).toBe(true);
      for (const s of subscribes) expect(s.length).toBeLessThanOrEqual(id === 'bybit' ? 10 : 100);
      // Nothing but the six spot fields is promised.
      expect(
        Object.entries(SPOT_CAPABILITIES[id])
          .filter(([, c]) => c.source !== 'none')
          .map(([f]) => f)
          .sort(),
      ).toEqual([...SPOT_FIELDS].sort());
    });
});
