import { describe, expect, it } from 'vitest';
import type { SimVariantDto, StoredSimLive } from '@mip/core';
import {
  assembleSimLive,
  decisionsOf,
  exchangeStates,
  type LiveIntent,
  type LiveLedger,
  type LiveState,
  type LiveTrade,
} from './sim-live.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.UTC(2027, 0, 5, 2, 0, 0);

const variant = (id: string, p: Partial<SimVariantDto> = {}): SimVariantDto =>
  ({
    id,
    name: id.endsWith('-H') ? 'Cascade reversal · BTC hedge' : 'Cascade reversal',
    scanner: 'liquidations',
    hedged: id.endsWith('-H'),
    enabled: true,
    verdict: 'insufficient_data',
    delays: [{ delaySec: 30, failed: 1, summary: { trades: 2, clusters: 2, net: -5 } }],
    ...p,
  }) as unknown as SimVariantDto;

const trade = (id: string, p: Partial<LiveTrade> = {}): LiveTrade => ({
  id,
  variantId: 'B1',
  asset: 'ETH',
  status: 'open',
  reason: 'because',
  decidedAt: NOW - 31 * MIN,
  openedAt: NOW - 30 * MIN,
  closedAt: null,
  expiresAt: NOW + HOUR,
  stop: 90,
  target: 120,
  exitReason: null,
  exitDetail: null,
  net: null,
  flags: [],
  legs: [
    {
      exchange: 'okx',
      symbol: 'ETH-USDT-SWAP',
      market: 'perp',
      asset: 'ETH',
      side: 1,
      multiplier: 1,
      entry: 100,
      fills: [{ at: NOW - 30 * MIN, cost: 0.8 }],
    },
  ],
  ...p,
});
const intent = (id: string, p: Partial<LiveIntent> = {}): LiveIntent => ({
  id,
  variantId: 'B1',
  asset: 'ETH',
  dedupeKey: `k${id}`,
  decidedAt: NOW - 10 * MIN,
  resolvedAt: NOW - 10 * MIN,
  status: 'skipped',
  skipReason: 'rule',
  detail: 'open interest did not fall',
  ...p,
});
const ledger = (p: Partial<LiveLedger> = {}): LiveLedger => ({
  delaySec: 30,
  report: [variant('B1'), variant('B1-H')],
  trades: [],
  intents: [],
  triggers: [],
  curves: new Map(),
  ...p,
});
const value = (net: number, at = NOW) => ({
  price: { last: 101, bid: 101, ask: 101, at },
  pnl: { net, gross: net + 1, fees: 1, funding: 0, at },
  exits: [],
});
const state = (values: StoredSimLive['values'] = {}, p: Partial<LiveState> = {}): LiveState => ({
  now: NOW,
  live: { ts: NOW, values, expensive: { coins: 3, nextSettlementAt: NOW + HOUR } },
  simulator: { running: true, lastSeenAt: NOW },
  health: [],
  active: new Map([['liquidations', 4]]),
  ...p,
});

describe('open positions', () => {
  it("shows the simulator's value unchanged", () => {
    const r = assembleSimLive(ledger({ trades: [trade('1')] }), state({ 1: value(7.5) }));
    expect(r.positions[0]).toMatchObject({ stale: false, entry: 100, pnl: { net: 7.5 } });
    expect(r.totals).toMatchObject({ open: 1, openNet: 7.5, openStale: 0 });
  });

  it('marks an old value, keeps its time, and leaves it out of every sum', () => {
    const old = value(7.5, NOW - 20_000);
    const r = assembleSimLive(ledger({ trades: [trade('1'), trade('2')] }), state({ 1: old, 2: value(-2) }));
    expect(r.positions[0]).toMatchObject({ stale: true, pnl: { at: NOW - 20_000 } });
    expect(r.totals).toMatchObject({ open: 2, openNet: -2, openStale: 1 });
    expect(r.strategies[0]).toMatchObject({ open: 2, openNet: -2, openStale: 1 });
  });

  it('has no result, not zero, without any value', () => {
    const r = assembleSimLive(ledger({ trades: [trade('1')] }), state({}, { live: null }));
    expect(r.positions[0]).toMatchObject({ stale: true, pnl: null, price: null });
    expect(r.totals.openNet).toBeNull();
  });
});

describe('today and 24 hours', () => {
  it('counts closed trades since 00:00 UTC and the costs of every fill of the day', () => {
    const closed = (id: string, closedAt: number, net: number) =>
      trade(id, {
        status: 'closed',
        openedAt: closedAt - HOUR,
        closedAt,
        net,
        legs: [
          {
            ...trade('x').legs[0]!,
            fills: [
              { at: closedAt - HOUR, cost: 1 },
              { at: closedAt, cost: 1 },
            ],
          },
        ],
      });
    const r = assembleSimLive(
      ledger({
        // 01:30 today (opened 00:30), 00:30 today (opened yesterday), 23:00 yesterday.
        trades: [
          closed('1', NOW - 30 * MIN, 4),
          closed('2', NOW - 90 * MIN, -1),
          closed('3', NOW - 3 * HOUR, 9),
        ],
      }),
      state(),
    );
    expect(r.totals).toMatchObject({ closedToday: 2, netToday: 3, trades24h: 3, costsToday: 3 });
    expect(r.strategies[0]!.netToday).toBe(3);
  });
});

describe('strategies and sources', () => {
  it('puts the versions of a strategy together and sums their accounts', () => {
    const r = assembleSimLive(ledger(), state());
    expect(r.strategies).toHaveLength(1);
    expect(r.strategies[0]).toMatchObject({
      id: 'B1',
      name: 'Cascade reversal',
      trades: 4,
      failed: 2,
      net: -10,
    });
    expect(r.strategies[0]!.variants.map((v) => v.id)).toEqual(['B1', 'B1-H']);
    expect(r.sources).toMatchObject([{ id: 'liquidations', active: 4 }]);
  });

  it('shows the funding schedule as its own source, unknown when the simulator is silent', () => {
    const l = ledger({
      report: [variant('B6-PRE', { scanner: null, name: 'Funding time · before' })],
      intents: [intent('1', { variantId: 'B6-PRE' })],
    });
    expect(assembleSimLive(l, state()).sources[0]).toMatchObject({
      id: 'funding-time',
      active: 3,
      events: [NOW - 10 * MIN],
      nextSettlementAt: NOW + HOUR,
    });
    const silent = state();
    silent.live!.ts = NOW - MIN;
    expect(assembleSimLive(l, silent).sources[0]).toMatchObject({ active: null, nextSettlementAt: null });
  });

  it('gives A1 a source of its own, and names the spot leg', () => {
    const leg = trade('x').legs[0]!;
    const r = assembleSimLive(
      ledger({
        report: [{ ...variant('A1'), scanner: null, source: 'spot-carry' }],
        trades: [
          trade('1', {
            variantId: 'A1',
            legs: [
              { ...leg, symbol: 'ETH-USDT', market: 'spot' },
              { ...leg, side: -1 },
            ],
          }),
        ],
      }),
      state({}, { live: { ts: NOW, values: {}, expensive: null, spotCarry: { coins: 2 } } }),
    );
    expect(r.sources).toMatchObject([
      { id: 'spot-carry', name: 'Spot and funding', active: 2, nextSettlementAt: null },
    ]);
    expect(r.strategies[0]).toMatchObject({ id: 'A1', source: 'spot-carry' });
    expect(r.positions[0]!.legs.map((l) => l.market)).toEqual(['spot', 'perp']);
    expect(r.events.find((e) => e.kind === 'entry')!.text).toBe('long OKX spot / short OKX');
  });

  it('counts an opportunity once: entered by one version beats skipped by the other', () => {
    expect(
      decisionsOf([
        intent('1', { dedupeKey: 'a' }),
        intent('2', { dedupeKey: 'a', status: 'opened' }),
        intent('3', { dedupeKey: 'b', status: 'pending', decidedAt: NOW - 20 * MIN }),
      ]),
    ).toEqual([
      { at: NOW - 20 * MIN, outcome: 'waiting' },
      { at: NOW - 10 * MIN, outcome: 'entered' },
    ]);
  });
});

describe('events', () => {
  it('lists signals, entries, skips and exits, newest first', () => {
    const r = assembleSimLive(
      ledger({
        trades: [
          trade('1', { status: 'closed', closedAt: NOW - MIN, exitReason: 'stop', net: -12 }),
          trade('2', { status: 'failed', closedAt: NOW - 2 * MIN, exitDetail: 'no candles' }),
        ],
        intents: [intent('3'), intent('4', { status: 'pending', resolvedAt: null })],
        triggers: [
          {
            id: '9',
            at: NOW - 40 * MIN,
            scanner: 'liquidations',
            asset: 'ETH',
            exchange: 'okx',
            direction: 'LONG',
          },
        ],
      }),
      state(),
    );
    expect(r.events.map((e) => [e.id, e.kind])).toEqual([
      ['c1', 'exit'],
      ['c2', 'failed'],
      ['i3', 'skip'],
      ['o2', 'entry'],
      ['o1', 'entry'],
      ['s9', 'signal'],
    ]);
    expect(r.events[0]).toMatchObject({ text: 'stop', net: -12 });
    expect(r.events[2]!.text).toBe('rule: open interest did not fall');
    expect(r.events[5]).toMatchObject({ source: 'liquidations', text: 'long · OKX' });
  });

  it('keeps entries in the feed when signals flood it', () => {
    const r = assembleSimLive(
      ledger({
        trades: [trade('1')],
        triggers: Array.from({ length: 200 }, (_, i) => ({
          id: String(i),
          at: NOW - 200_000 + i * 1000,
          scanner: 'liquidations',
          asset: 'X',
          exchange: null,
          direction: null,
        })),
      }),
      state(),
    );
    expect(r.events.filter((e) => e.kind === 'signal')).toHaveLength(40);
    expect(r.events.some((e) => e.kind === 'entry')).toBe(true);
  });
});

it('shows every exchange as down when the collector does not report', () => {
  const all = exchangeStates(null);
  expect(all).toHaveLength(8);
  expect(all.every((e) => e.state === 'down')).toBe(true);
});
