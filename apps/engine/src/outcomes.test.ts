import { describe, expect, it } from 'vitest';
import {
  available,
  createLogger,
  MARKET_FIELDS,
  unavailable,
  type ExchangeId,
  type Field,
  type MarketField,
  type OutcomeHorizon,
  type SignalDto,
} from '@mip/core';
import {
  OutcomeTracker,
  subjectOf,
  type OutcomeState,
  type OutcomeStore,
  type OutcomeValues,
  type PendingHorizon,
} from './outcomes.js';
import {
  PaperTrader,
  paperEntry,
  type PaperStore,
  type PaperTradeClose,
  type PaperTradeOpen,
} from './paper.js';
import type { MarketView } from './view.js';

const logger = createLogger({ service: 'test', level: 'silent' });
const T0 = 1_800_000_000_000;
const MIN = 60_000;

type Quote = Partial<Record<MarketField, number>>;

/** A market view with the given instruments; `stale` exchanges are reported stale. */
function view(now: number, quotes: Record<string, Quote>, stale: ExchangeId[] = []): MarketView {
  const rows = Object.entries(quotes).map(([key, q]) => {
    const [exchange, symbol] = key.split(':') as [ExchangeId, string];
    const fields = Object.fromEntries(
      MARKET_FIELDS.map((f) => [f, q[f] === undefined ? unavailable('not_received') : available(q[f]!, now)]),
    ) as Record<MarketField, Field<number>>;
    return { exchange, symbol, instrument: null, asset: null, fields };
  });
  return { ts: now, rows, byAsset: new Map(), universe: null, staleExchanges: stale };
}

function signal(over: Partial<SignalDto>): SignalDto {
  return {
    id: '7',
    scanner: 'fair-price',
    key: 'k',
    exchange: 'bybit',
    symbol: 'BTCUSDT',
    asset: 'BTC',
    direction: 'LONG',
    title: 't',
    value: -1,
    peakValue: 1,
    status: 'active',
    firstSeenAt: T0,
    lastSeenAt: T0,
    resolvedAt: null,
    updates: 0,
    reopens: 0,
    importance: 'normal',
    importanceReason: null,
    related: [],
    strength: 1.2,
    data: { exchange: 'bybit', symbol: 'BTCUSDT' },
    telegram: { state: 'sent', messageId: 1, detail: null },
    ...over,
  };
}

class MemoryOutcomes implements OutcomeStore {
  state = new Map<string, OutcomeState | null>();
  rows = new Map<string, { status: string; dueAt: number; reason: string | null; values?: OutcomeValues }>();
  async start(
    id: string,
    s: OutcomeState | null,
    rows: (PendingHorizon & { status: 'pending' | 'missing'; reason: string | null })[],
  ) {
    this.state.set(id, s && structuredClone(s));
    for (const r of rows)
      this.rows.set(`${id}:${r.horizon}`, { status: r.status, dueAt: r.dueAt, reason: r.reason });
  }
  async record(id: string, h: OutcomeHorizon, v: OutcomeValues) {
    this.rows.set(`${id}:${h}`, {
      ...this.rows.get(`${id}:${h}`)!,
      status: v.status,
      reason: v.reason,
      values: v,
    });
  }
  async saveState(id: string, s: OutcomeState) {
    this.state.set(id, structuredClone(s));
  }
  async loadPending() {
    const out = [];
    for (const [id, s] of this.state) {
      if (!s) continue;
      const pending = [...this.rows]
        .filter(([k, r]) => k.startsWith(`${id}:`) && r.status === 'pending')
        .map(([k, r]) => ({ horizon: k.split(':')[1] as OutcomeHorizon, dueAt: r.dueAt }));
      if (pending.length)
        out.push({ signalId: id, scanner: 'fair-price', firstSeenAt: T0, state: s, pending });
    }
    return out;
  }
  get(h: string) {
    return this.rows.get(`7:${h}`)!;
  }
}

describe('outcome subjects', () => {
  it('picks the instrument and direction per scanner', () => {
    expect(subjectOf(signal({}))).toEqual({ kind: 'price', exchange: 'bybit', symbol: 'BTCUSDT', side: 1 });
    expect(subjectOf(signal({ scanner: 'twap', direction: 'SELL' }))).toMatchObject({ side: -1 });
    // positive funding: the short side receives it
    const leg = { exchange: 'gate', symbol: 'BTC_USDT', rate: 0.001 };
    expect(subjectOf(signal({ scanner: 'funding', data: { kind: 'extreme', leg } }))).toMatchObject({
      exchange: 'gate',
      side: -1,
    });
    // OI: price direction during the OI move
    const oi = {
      exchange: 'bybit',
      symbol: 'X',
      primaryWindow: '1h',
      windows: { '1h': { available: true, priceChangePct: -2 } },
    };
    expect(subjectOf(signal({ scanner: 'open-interest', data: oi }))).toMatchObject({ side: -1 });
    expect(
      subjectOf(
        signal({
          scanner: 'spread',
          data: { buy: { exchange: 'gate', symbol: 'A' }, sell: { exchange: 'bybit', symbol: 'B' } },
        }),
      ),
    ).toEqual({
      kind: 'pair',
      long: { exchange: 'gate', symbol: 'A' },
      short: { exchange: 'bybit', symbol: 'B' },
    });
  });
});

describe('outcome subjects of the Phase 3 bots', () => {
  it('continuation for cascades and activity, reversal for exhaustion, contrarian for a crowded side', () => {
    const liq = (kind: string, side: string) => ({ kind, side, exchange: 'bybit', symbol: 'BTCUSDT' });
    expect(subjectOf(signal({ scanner: 'liquidations', data: liq('cascade', 'long') }))).toMatchObject({
      side: -1,
    });
    expect(subjectOf(signal({ scanner: 'liquidations', data: liq('exhausting', 'long') }))).toMatchObject({
      side: 1,
    });
    expect(
      subjectOf(
        signal({ scanner: 'activity', data: { exchange: 'gate', symbol: 'X', priceChangePct: 0.4 } }),
      ),
    ).toMatchObject({ exchange: 'gate', side: 1 });
    const crowd = (kind: string, side: string) => ({ kind, side, exchange: 'binance', symbol: 'BTCUSDT' });
    expect(subjectOf(signal({ scanner: 'crowd', data: crowd('crowded', 'long') }))).toMatchObject({
      side: -1,
    });
    expect(subjectOf(signal({ scanner: 'crowd', data: crowd('divergence', 'long') }))).toMatchObject({
      side: 1,
    });
    expect(
      subjectOf(
        signal({
          scanner: 'carry',
          data: { long: { exchange: 'gate', symbol: 'A' }, short: { exchange: 'bybit', symbol: 'B' } },
        }),
      ),
    ).toEqual({
      kind: 'pair',
      long: { exchange: 'gate', symbol: 'A' },
      short: { exchange: 'bybit', symbol: 'B' },
    });
  });
});

describe('OutcomeTracker', () => {
  const q = (last: number, extra: Quote = {}) => ({
    'bybit:BTCUSDT': { last, mark: 100, nextFundingTime: T0 + 30 * MIN, ...extra },
  });

  it('records each horizon with the move, MFE and MAE from fresh data', async () => {
    const store = new MemoryOutcomes();
    const tr = new OutcomeTracker(store, logger);
    tr.onOpened(signal({}));
    tr.tick(view(T0 + 1000, q(100)), T0 + 1000); // entry 100
    tr.tick(view(T0 + 20_000, q(101.5)), T0 + 20_000); // +1.5 %
    tr.tick(view(T0 + 40_000, q(99)), T0 + 40_000); // −1 %
    tr.tick(view(T0 + MIN, q(100.5)), T0 + MIN); // 1m due: +0.5 %
    await tr.settle();
    expect(store.state.get('7')).toMatchObject({ entry: { a: 100 }, venue: 'bybit' });
    const m1 = store.get('1m');
    expect(m1.status).toBe('done');
    expect(m1.values).toMatchObject({ last: 100.5, mark: 100, pathComplete: true });
    expect(m1.values!.movePct).toBeCloseTo(0.5, 9);
    expect(m1.values!.maxFavourablePct).toBeCloseTo(1.5, 9);
    expect(m1.values!.maxAdversePct).toBeCloseTo(-1, 9);
    expect(m1.values!.metric).toBeCloseTo(0.5, 9); // deviation of last from mark
    expect(store.get('5m').status).toBe('pending');
    // funding horizon: just after the next settlement
    expect(store.get('funding').dueAt).toBe(T0 + 31 * MIN);
  });

  it('waits for fresh data within the grace period, then stores the reason instead of a value', async () => {
    const store = new MemoryOutcomes();
    const tr = new OutcomeTracker(store, logger);
    tr.onOpened(signal({}));
    tr.tick(view(T0 + 1000, q(100)), T0 + 1000);
    // stale at the 1m horizon and for its whole 10 s grace period
    tr.tick(view(T0 + MIN, q(100), ['bybit']), T0 + MIN);
    await tr.settle();
    expect(store.get('1m').status).toBe('pending');
    tr.tick(view(T0 + MIN + 11_000, q(100), ['bybit']), T0 + MIN + 11_000);
    await tr.settle();
    expect(store.get('1m')).toMatchObject({ status: 'missing', reason: 'no fresh data from bybit' });
    // fresh again within the 5m grace period: recorded
    tr.tick(view(T0 + 5 * MIN + 5_000, q(102)), T0 + 5 * MIN + 5_000);
    await tr.settle();
    expect(store.get('5m').values!.movePct).toBeCloseTo(2, 9);
  });

  it('does not track a signal without a fresh price at opening', async () => {
    const store = new MemoryOutcomes();
    const tr = new OutcomeTracker(store, logger);
    tr.onOpened(signal({}));
    tr.tick(view(T0 + 1000, {}), T0 + 1000);
    tr.tick(view(T0 + 31_000, {}), T0 + 31_000);
    await tr.settle();
    expect(tr.size).toBe(0);
    expect(store.state.get('7')).toBeNull();
    expect(store.get('1h')).toMatchObject({
      status: 'missing',
      reason: 'not tracked: bybit BTCUSDT not in the market data at opening',
    });
  });

  it('survives a restart: continues pending horizons, marks the gap, never fills a missed horizon', async () => {
    const store = new MemoryOutcomes();
    const tr = new OutcomeTracker(store, logger);
    tr.onOpened(signal({}));
    tr.tick(view(T0 + 1000, q(100)), T0 + 1000);
    tr.tick(view(T0 + MIN, q(101)), T0 + MIN);
    await tr.settle();
    // engine down from 1 min to 20 min
    const tr2 = new OutcomeTracker(store, logger);
    expect(await tr2.restore(T0 + 20 * MIN)).toBe(1);
    tr2.tick(view(T0 + 20 * MIN, q(103)), T0 + 20 * MIN);
    await tr2.settle();
    expect(store.get('5m')).toMatchObject({
      status: 'missing',
      reason: 'engine was not running at the horizon',
    });
    expect(store.get('15m')).toMatchObject({
      status: 'missing',
      reason: 'engine was not running at the horizon',
    });
    tr2.tick(view(T0 + 60 * MIN, q(104)), T0 + 60 * MIN);
    await tr2.settle();
    expect(store.get('1h').values).toMatchObject({ status: 'done', pathComplete: false });
    expect(store.get('1h').values!.movePct).toBeCloseTo(4, 9);
  });

  it('measures a pair as long-leg return minus short-leg return, and the gross spread', async () => {
    const store = new MemoryOutcomes();
    const tr = new OutcomeTracker(store, logger);
    tr.onOpened(
      signal({
        scanner: 'spread',
        exchange: null,
        symbol: null,
        data: { buy: { exchange: 'gate', symbol: 'A' }, sell: { exchange: 'bybit', symbol: 'B' } },
      }),
    );
    const pair = (l: number, s: number) => ({
      'gate:A': { last: l, bid: l - 0.1, ask: l + 0.1 },
      'bybit:B': { last: s, bid: s - 0.1, ask: s + 0.1 },
    });
    tr.tick(view(T0 + 1000, pair(100, 101)), T0 + 1000);
    tr.tick(view(T0 + MIN, pair(100.5, 100.8)), T0 + MIN);
    await tr.settle();
    const v = store.get('1m').values!;
    expect(v.movePct).toBeCloseTo((0.5 / 100 - -0.2 / 101) * 100, 9);
    expect(v.metric).toBeCloseTo(((100.7 - 100.6) / 100.6) * 100, 9);
    expect(store.state.get('7')!.venue).toBe('gate/bybit');
    expect(store.get('funding')).toMatchObject({ status: 'missing', reason: 'next funding time not known' });
  });
});

class MemoryPaper implements PaperStore {
  open_ = new Map<string, PaperTradeOpen>();
  closed = new Map<string, PaperTradeClose>();
  async open(t: PaperTradeOpen) {
    this.open_.set(t.signalId, t);
  }
  async close(id: string, c: PaperTradeClose) {
    this.closed.set(id, c);
    this.open_.delete(id);
  }
  async loadOpen() {
    return [...this.open_.values()];
  }
}

describe('PaperTrader', () => {
  const H = 3_600_000;
  const spreadSignal = () =>
    signal({
      id: '9',
      scanner: 'spread',
      exchange: null,
      symbol: null,
      data: {
        buy: { exchange: 'gate', symbol: 'A_USDT', multiplier: 1, contractSize: 1, ask: 100, quote: 'USDT' },
        sell: { exchange: 'bybit', symbol: 'AUSDT', multiplier: 1, contractSize: 1, bid: 101, quote: 'USDT' },
        qty: 10,
        positionUsd: 1000,
        buyFeeRate: 0.0005,
        sellFeeRate: 0.00055,
        execution: { buyVwap: 100.05, sellVwap: 100.95, buyComplete: true, sellComplete: true, error: null },
      },
    });
  const books = {
    async fetch(exchange: ExchangeId) {
      // long leg (gate) is sold into bids at 100.6; short leg (bybit) bought back from asks at 100.7
      return exchange === 'gate'
        ? { bids: [[100.6, 50]] as [number, number][], asks: [[100.8, 50]] as [number, number][] }
        : { bids: [[100.5, 50]] as [number, number][], asks: [[100.7, 50]] as [number, number][] };
    },
  };
  // one settlement at T0 + 4 h: gate +0.01 %, bybit +0.03 % (the short receives more than the long pays)
  const history = {
    async settlements() {
      return [];
    },
    async series(exchange: string) {
      const rate = exchange === 'gate' ? 0.0001 : 0.0003;
      const pts = [];
      for (let t = T0 - 10 * MIN; t <= T0 + 5 * H; t += 5 * MIN)
        pts.push({
          ts: t,
          fundingRate: rate,
          nextFundingTime: t < T0 + 4 * H ? T0 + 4 * H : T0 + 12 * H,
          mark: 100,
        });
      return pts;
    },
  };

  it('takes the entry from the signal execution', () => {
    expect(paperEntry(spreadSignal())).toMatchObject({
      entryLong: 100.05,
      entryShort: 100.95,
      qty: 10,
      notes: [],
    });
  });

  it('closes when the signal resolves: VWAP exit, four fees, funding between entry and exit', async () => {
    const store = new MemoryPaper();
    const p = new PaperTrader(store, books, history, logger);
    p.onOpened(spreadSignal());
    p.tick(view(T0 + 1000, {}), T0 + 1000, new Set(['9']), 24);
    await p.settle();
    expect(store.open_.get('9')).toMatchObject({ entryLong: 100.05, entryShort: 100.95 });
    p.tick(view(T0 + 5 * H, {}), T0 + 5 * H, new Set(), 24);
    await p.settle();
    const c = store.closed.get('9')!;
    expect(c).toMatchObject({ status: 'closed', exitReason: 'resolved', exitLong: 100.6, exitShort: 100.7 });
    expect(c.grossUsd).toBeCloseTo(10 * (100.6 - 100.05) + 10 * (100.95 - 100.7), 9);
    expect(c.feesUsd).toBeCloseTo(10 * (100.05 + 100.6) * 0.0005 + 10 * (100.95 + 100.7) * 0.00055, 9);
    expect(c.fundingUsd).toBeCloseTo(10 * 100 * 0.0001 - 10 * 100 * 0.0003, 9);
    expect(c.netUsd).toBeCloseTo(c.grossUsd! - c.feesUsd! - c.fundingUsd!, 9);
    expect(c.notes).toContain('funding inferred from stored snapshots (live rate taken as the settled rate)');
    expect(p.openCount).toBe(0);
  });

  it('prefers settled rates from the exchange history and says when one leg is still inferred', async () => {
    const store = new MemoryPaper();
    // Gate's settled rate (0.02 %) differs from the live rate the snapshots showed (0.01 %).
    const withHistory = {
      ...history,
      async settlements(exchange: string) {
        return exchange === 'gate' ? [{ at: T0 + 4 * H, rate: 0.0002, mark: null }] : [];
      },
    };
    const p = new PaperTrader(store, books, withHistory, logger);
    p.onOpened(spreadSignal());
    p.tick(view(T0 + 1000, {}), T0 + 1000, new Set(['9']), 24);
    await p.settle();
    p.tick(view(T0 + 5 * H, {}), T0 + 5 * H, new Set(), 24);
    await p.settle();
    const c = store.closed.get('9')!;
    // Mark for the stored settlement comes from the snapshot just before it (100).
    expect(c.fundingUsd).toBeCloseTo(10 * 100 * 0.0002 - 10 * 100 * 0.0003, 9);
    expect(c.notes).toContain(
      'funding partly inferred from stored snapshots: 1 of 2 settlements not yet in the exchange history',
    );
  });

  it('closes after the maximum holding time and falls back to top of book without depth', async () => {
    const store = new MemoryPaper();
    const failing = { fetch: async () => Promise.reject(new Error('gate/rest paused for 60 s')) };
    const p = new PaperTrader(store, failing, history, logger);
    p.onOpened(spreadSignal());
    p.tick(view(T0 + 1000, {}), T0 + 1000, new Set(['9']), 2);
    const top = { 'gate:A_USDT': { bid: 100.4, ask: 100.5 }, 'bybit:AUSDT': { bid: 100.6, ask: 100.75 } };
    p.tick(view(T0 + 2 * H, top), T0 + 2 * H, new Set(['9']), 2);
    await p.settle();
    const c = store.closed.get('9')!;
    expect(c).toMatchObject({ status: 'closed', exitReason: 'max_hold', exitLong: 100.4, exitShort: 100.75 });
    expect(c.notes[0]).toMatch(/exit at top of book: order book unavailable/);
  });

  it('retries without any price and gives up after 15 minutes with no result', async () => {
    const store = new MemoryPaper();
    const failing = { fetch: async () => Promise.reject(new Error('down')) };
    const p = new PaperTrader(store, failing, history, logger);
    p.onOpened(spreadSignal());
    p.tick(view(T0 + 1000, {}), T0 + 1000, new Set(['9']), 24);
    p.tick(view(T0 + H, {}), T0 + H, new Set(), 24);
    await p.settle();
    expect(store.closed.size).toBe(0);
    p.tick(view(T0 + H + 16 * MIN, {}), T0 + H + 16 * MIN, new Set(), 24);
    await p.settle();
    expect(store.closed.get('9')).toMatchObject({ status: 'failed', netUsd: null });
  });

  it('restores open trades after a restart', async () => {
    const store = new MemoryPaper();
    const p = new PaperTrader(store, books, history, logger);
    p.onOpened(spreadSignal());
    p.tick(view(T0 + 1000, {}), T0 + 1000, new Set(['9']), 24);
    await p.settle();
    const p2 = new PaperTrader(store, books, history, logger);
    expect(await p2.restore()).toBe(1);
    p2.tick(view(T0 + H, {}), T0 + H, new Set(), 24);
    await p2.settle();
    expect(store.closed.get('9')?.status).toBe('closed');
  });
});
