import { describe, expect, it } from 'vitest';
import { unavailable, type InstrumentInfo, type PriceAlertDto } from '@mip/core';
import { createAlertSource, createNotificationSource, type AlertStore, type NewAlert } from './alerts.js';

const T0 = Date.UTC(2026, 11, 16, 12);

const inst: InstrumentInfo = {
  exchange: 'bybit',
  symbol: 'BTCUSDT',
  base: 'BTC',
  asset: 'BTC',
  multiplier: 1,
  quote: 'USDT',
  contractSize: 1,
  tickSize: 0.1,
  maxLeverage: unavailable('not_provided'),
  indexKind: 'index',
  launchTime: null,
  url: '',
};

function memoryStore(): AlertStore & { rows: PriceAlertDto[] } {
  const rows: PriceAlertDto[] = [];
  let next = 1;
  return {
    rows,
    async list(since) {
      return rows.filter((r) => r.status === 'active' || (r.triggeredAt ?? 0) >= since);
    },
    async active() {
      return rows.filter((r) => r.status === 'active');
    },
    async countActive() {
      return rows.filter((r) => r.status === 'active').length;
    },
    async create(a: NewAlert) {
      const row: PriceAlertDto = {
        ...a,
        id: String(next++),
        status: 'active',
        triggeredAt: null,
        triggerPrice: null,
      };
      rows.push(row);
      return row;
    },
    async remove(id) {
      const i = rows.findIndex((r) => r.id === id);
      if (i === -1) return false;
      rows.splice(i, 1);
      return true;
    },
    async trigger(id, at, price) {
      const r = rows.find((x) => x.id === id && x.status === 'active');
      if (!r) return false;
      Object.assign(r, { status: 'triggered', triggeredAt: at, triggerPrice: price });
      return true;
    },
    async triggered(since) {
      return rows.filter((r) => r.status === 'triggered' && (r.triggeredAt ?? 0) >= since);
    },
    async purge() {
      return 0;
    },
  };
}

function setup(lastPrice: number | null = 100) {
  const store = memoryStore();
  const prices = { last: lastPrice };
  const src = createAlertSource({
    store,
    instrument: async (exchange, symbol) => (exchange === 'bybit' && symbol === 'BTCUSDT' ? inst : null),
    lastPrices: async () => new Map(prices.last === null ? [] : [['bybit:BTCUSDT', prices.last]]),
    now: () => T0,
  });
  return { store, src, prices };
}

describe('createAlertSource', () => {
  it('derives the side from the current price and fires once the price gets there', async () => {
    const { src, store, prices } = setup(100);
    const r = await src.create({ exchange: 'bybit', symbol: 'BTCUSDT', price: 105, note: '  breakout  ' });
    expect(r).toMatchObject({
      ok: true,
      value: { condition: 'above', asset: 'BTC', note: 'breakout', createdLast: 100 },
    });
    expect(await src.check()).toEqual([]);
    prices.last = 105.5;
    const fired = await src.check();
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ status: 'triggered', triggerPrice: 105.5 });
    expect(await src.check()).toEqual([]);
    expect(store.rows[0]!.status).toBe('triggered');
  });

  it('never fires without a fresh price', async () => {
    const { src, prices } = setup(100);
    await src.create({ exchange: 'bybit', symbol: 'BTCUSDT', price: 90 });
    prices.last = null;
    expect(await src.check()).toEqual([]);
  });

  it('refuses bad input, unknown instruments and an undecidable side', async () => {
    const { src } = setup(null);
    expect(await src.create({ exchange: 'nope', symbol: 'BTCUSDT', price: 1 })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await src.create({ exchange: 'bybit', symbol: 'BTCUSDT', price: -1 })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await src.create({ exchange: 'bybit', symbol: 'ETHUSDT', price: 1 })).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(await src.create({ exchange: 'bybit', symbol: 'BTCUSDT', price: 1 })).toMatchObject({
      ok: false,
      status: 400,
      message: expect.stringMatching(/No fresh last price/),
    });
    expect(
      await src.create({ exchange: 'bybit', symbol: 'BTCUSDT', price: 1, condition: 'below' }),
    ).toMatchObject({
      ok: true,
    });
  });

  it('deletes alerts by id', async () => {
    const { src } = setup(100);
    const r = await src.create({ exchange: 'bybit', symbol: 'BTCUSDT', price: 90 });
    if (!r.ok) throw new Error('create failed');
    expect(await src.remove('x')).toBe(false);
    expect(await src.remove(r.value.id)).toBe(true);
    expect((await src.list()).alerts).toEqual([]);
  });
});

describe('createNotificationSource', () => {
  it('merges signals and fired alerts, newest first', async () => {
    const { src, store, prices } = setup(100);
    await src.create({ exchange: 'bybit', symbol: 'BTCUSDT', price: 95 });
    prices.last = 94;
    await src.check();
    const feed = createNotificationSource({
      signals: async () => [
        {
          kind: 'signal',
          id: 'signal:7',
          at: T0 + 1,
          signalId: '7',
          scanner: 'funding',
          asset: 'BTC',
          exchange: 'bybit',
          symbol: 'BTCUSDT',
          direction: 'SHORT',
          title: 'BTC funding',
          importance: 'high',
          telegram: 'sent',
        },
      ],
      alerts: store,
      now: () => T0 + 2,
    });
    const res = await feed.notifications();
    expect(res.items.map((i) => i.id)).toEqual(['signal:7', 'alert:1']);
    expect(res.items[1]).toMatchObject({ kind: 'alert', condition: 'below', price: 95, triggerPrice: 94 });
  });
});
