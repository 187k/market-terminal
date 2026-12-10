import { afterEach, describe, expect, it } from 'vitest';
import type { LiquidationEvent, TradeEvent } from '@mip/core';
import { silentLogger, waitFor } from '../test-support/servers.js';
import {
  collectingSink,
  loadFixture,
  startReplayExchange,
  type ReplayExchange,
} from '../test-support/replay.js';
import { OkxConnector } from './index.js';
import {
  contractSizeOf,
  isCryptoUsdtPerp,
  LIQUIDATION_REPLAY_MS,
  parseFunding,
  parseIndex,
  parseLiquidations,
  parseOpenInterest,
  parseTicker,
  parseTrades,
  toInstrument,
  type OkxInstrument,
} from './parse.js';

// Recorded from the live API with tools/record.mjs (2026-12-10).
const instruments: { data: OkxInstrument[] } = loadFixture(import.meta.url, 'rest-instruments');
const tickers: { data: Record<string, unknown>[] } = loadFixture(import.meta.url, 'rest-tickers');
const marks: { data: Record<string, unknown>[] } = loadFixture(import.meta.url, 'rest-mark-price');
const oi: { data: Record<string, unknown>[] } = loadFixture(import.meta.url, 'rest-open-interest');
const wsFx: Record<string, any[]> = loadFixture(import.meta.url, 'ws-0');

const inst = (id: string) => instruments.data.find((i) => i.instId === id)!;
const SIZES = new Map([
  ['BTC-USDT-SWAP', 0.01],
  ['ETH-USDT-SWAP', 0.1],
  ['PEPE-USDT-SWAP', 10_000_000],
]);

describe('OKX normalisation (recorded payloads)', () => {
  it('maps swaps; contract size is ctVal × ctMult and prices stay per coin', () => {
    expect(contractSizeOf(inst('PEPE-USDT-SWAP'))).toBe(10_000_000);
    expect(toInstrument(inst('PEPE-USDT-SWAP'))).toMatchObject({
      exchange: 'okx',
      symbol: 'PEPE-USDT-SWAP',
      base: 'PEPE',
      asset: 'PEPE',
      multiplier: 1,
      quote: 'USDT',
      contractSize: 10_000_000,
    });
    const btc = toInstrument(inst('BTC-USDT-SWAP'))!;
    expect(btc).toMatchObject({ contractSize: 0.01, tickSize: 0.1, launchTime: 1573557408000 });
    expect(btc.maxLeverage).toMatchObject({ available: true, value: 100 });
  });

  it('keeps live crypto USDT-margined swaps only', () => {
    const btc = inst('BTC-USDT-SWAP');
    expect(isCryptoUsdtPerp(btc)).toBe(true);
    expect(isCryptoUsdtPerp({ ...btc, instId: 'BTC-USDC-SWAP', settleCcy: 'USDC' })).toBe(false);
    expect(isCryptoUsdtPerp({ ...btc, state: 'suspend' })).toBe(false);
    expect(isCryptoUsdtPerp({ ...btc, ruleType: 'pre_market' })).toBe(false);
    expect(isCryptoUsdtPerp({ ...btc, instCategory: '3' })).toBe(false);
  });

  it('converts ticker sizes from contracts and derives turnover from base volume × last', () => {
    const eth = tickers.data.find((t) => t.instId === 'ETH-USDT-SWAP')!;
    const v = parseTicker(eth, 0.1);
    expect(v.bidSize).toBeCloseTo(Number(eth.bidSz) * 0.1, 9);
    expect(v.askSize).toBeCloseTo(Number(eth.askSz) * 0.1, 9);
    expect(v.turnover24h).toBeCloseTo(Number(eth.volCcy24h) * Number(eth.last), 3);
    // volCcy24h is base units: contracts × ctVal.
    expect(Number(eth.volCcy24h)).toBeCloseTo(Number(eth.vol24h) * 0.1, 3);
  });

  it('reads open interest in base units and mark from REST', () => {
    const eth = oi.data.find((r) => r.instId === 'ETH-USDT-SWAP')!;
    expect(parseOpenInterest(eth).openInterest).toBeCloseTo(Number(eth.oi) * 0.1, 3);
    expect(marks.data.length).toBeGreaterThan(0);
  });

  it('derives the funding interval from the previous settlement', () => {
    const f = wsFx['funding-rate']![0].data[0];
    const v = parseFunding(f);
    expect(v.fundingRate).toBe(Number(f.fundingRate));
    expect(v.nextFundingTime).toBe(Number(f.fundingTime));
    expect(v.fundingIntervalHours).toBe(8);
    // Without prevFundingTime the gap to the following settlement is used.
    expect(parseFunding({ ...f, prevFundingTime: '' }).fundingIntervalHours).toBe(8);
  });

  it('maps index tickers and trades (sizes × ctVal)', () => {
    const idx = wsFx['index-tickers']![0].data[0];
    expect(parseIndex(idx).index).toBe(Number(idx.idxPx));
    const items = wsFx.trades!.flatMap((m) => m.data);
    const trades = parseTrades(items, (s) => SIZES.get(s));
    expect(trades).toHaveLength(items.length);
    expect(trades[0]).toMatchObject<Partial<TradeEvent>>({
      exchange: 'okx',
      symbol: 'ETH-USDT-SWAP',
      side: 'buy',
      price: 1463.81,
    });
    expect(trades[0]!.size).toBeCloseTo(0.001, 12);
  });

  it('maps liquidations by the liquidated position and drops replays sent on subscribe', () => {
    const items = wsFx['liquidation-orders']!.flatMap((m) => m.data);
    const btc = items.find((i) => i.instId === 'BTC-USDT-SWAP')!;
    const at = Number(btc.details[0].ts);
    const live = parseLiquidations([btc], (s) => SIZES.get(s), at + 1_000);
    expect(live).toEqual<LiquidationEvent[]>([
      {
        exchange: 'okx',
        symbol: 'BTC-USDT-SWAP',
        ts: at,
        side: 'long',
        price: 48632,
        size: 2.13 * 0.01,
        notional: 48632 * 2.13 * 0.01,
      },
    ]);
    // The recorded pushes were hours old on arrival: a replay of the latest liquidation per contract.
    expect(parseLiquidations([btc], (s) => SIZES.get(s), at + LIQUIDATION_REPLAY_MS + 1)).toEqual([]);
    const net = { ...btc, details: [{ ...btc.details[0], posSide: 'net', side: 'buy' }] };
    expect(parseLiquidations([net], (s) => SIZES.get(s), at)[0]!.side).toBe('short');
  });
});

describe('OkxConnector against a local replay of recorded traffic', () => {
  let ex: ReplayExchange | null = null;
  let connector: OkxConnector | null = null;
  afterEach(async () => {
    await connector?.stop();
    await ex?.close();
    connector = null;
    ex = null;
  });

  it('bootstraps from REST, subscribes per instrument and normalises pushes', async () => {
    const args: { channel: string; instId?: string; instType?: string }[] = [];
    ex = await startReplayExchange({
      rest: {
        '/api/v5/public/instruments': instruments,
        '/api/v5/market/tickers': tickers,
        '/api/v5/public/mark-price': marks,
        '/api/v5/public/open-interest': oi,
      },
      onMessage: (text, send) => {
        if (text === 'ping') return send('pong');
        const msg = JSON.parse(text);
        if (msg.op !== 'subscribe') return;
        args.push(...msg.args);
        for (const a of msg.args) send({ event: 'subscribe', arg: a, connId: 'test' });
        for (const kind of ['tickers', 'mark-price', 'open-interest', 'funding-rate', 'index-tickers'])
          for (const m of wsFx[kind] ?? []) send(m);
      },
    });
    const rec = collectingSink();
    connector = new OkxConnector(
      { logger: silentLogger, sink: rec.sink },
      { restUrl: ex.restUrl, wsUrl: ex.wsUrl },
    );
    const boot = await connector.loadMarkets();
    expect(boot.instruments.map((i) => i.symbol).sort()).toEqual([
      'BTC-USDT-SWAP',
      'ETH-USDT-SWAP',
      'PEPE-USDT-SWAP',
    ]);
    expect(
      boot.updates.some((u) => u.symbol === 'ETH-USDT-SWAP' && u.values.openInterest !== undefined),
    ).toBe(true);

    connector.setTracked(['ETH-USDT-SWAP', 'PEPE-USDT-SWAP']);
    await connector.start();
    // 2 instruments × (4 channels + their index); no trade consumer.
    await waitFor(() => args.length >= 10, 3_000, 'subscriptions');
    expect(args).toContainEqual({ channel: 'tickers', instId: 'ETH-USDT-SWAP' });
    expect(args).toContainEqual({ channel: 'index-tickers', instId: 'PEPE-USDT' });
    // No trade or liquidation consumer: those channels are not subscribed.
    expect(args.some((a) => a.channel === 'trades' || a.channel === 'liquidation-orders')).toBe(false);
    await waitFor(
      () =>
        rec.updates.some(
          (u) => u.connection && u.symbol === 'ETH-USDT-SWAP' && u.values.fundingIntervalHours !== undefined,
        ),
      3_000,
      'funding push',
    );
    // Index pushes are keyed by the family (PEPE-USDT) and mapped onto the swap.
    const index = rec.updates.find(
      (u) => u.connection && u.symbol === 'PEPE-USDT-SWAP' && u.values.index !== undefined,
    )!;
    expect(index.values.index).toBeGreaterThan(0);
    // BTC is not tracked here but its pushes are still mapped (the market state ignores untracked rows).
    const book = rec.updates.find(
      (u) => u.connection && u.symbol === 'PEPE-USDT-SWAP' && u.values.bidSize !== undefined,
    )!;
    expect(book.values.bidSize).toBeCloseTo(42.4 * 10_000_000, 3);
  });
});
