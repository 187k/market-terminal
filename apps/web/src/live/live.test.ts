import { describe, expect, it } from 'vitest';
import type { SimLiveDto, SimLiveEvent, SimTradeDto } from '@mip/core/types';
import { asOld } from './old';
import { candleInterval, gapSeries, isPair } from './position';
import { along, NewEvents, pathOf, pulseOf } from './pulses';
import { search, searchItems } from './search';

const T0 = 1_800_000_000_000;
const event = (id: string, p: Partial<SimLiveEvent> = {}): SimLiveEvent => ({
  id,
  at: T0,
  kind: 'entry',
  variantId: 'B1-H',
  source: null,
  asset: 'ETH',
  text: '',
  net: null,
  ...p,
});
const answer = (events: SimLiveEvent[], ts = T0, delaySec: 0 | 30 | 300 = 30) => ({ events, ts, delaySec });

describe('NewEvents', () => {
  it('reports an event once, oldest first, and none of the first answer', () => {
    const n = new NewEvents();
    expect(n.take(answer([event('o1')]))).toEqual([]);
    const later = answer([event('o3'), event('o2'), event('o1')]);
    expect(n.take(later).map((e) => e.id)).toEqual(['o2', 'o3']);
    expect(n.take(later)).toEqual([]);
  });

  it('starts again with another entry delay', () => {
    const n = new NewEvents();
    n.take(answer([event('o1')]));
    expect(n.take(answer([event('o9')], T0, 0))).toEqual([]);
  });

  it('does not replay what happened while the page was not connected', () => {
    const n = new NewEvents();
    n.take(answer([]));
    const r = n.take(answer([event('o3', { at: T0 + 59_000 }), event('o2')], T0 + 60_000));
    expect(r.map((e) => e.id)).toEqual(['o3']);
  });
});

describe('pulseOf', () => {
  it('runs along the lines the event belongs to', () => {
    expect(pulseOf(event('s1', { kind: 'signal', variantId: null, source: 'carry' }))).toMatchObject({
      lines: ['source:carry'],
      tone: 'ice',
    });
    expect(pulseOf(event('i5', { kind: 'skip' }))).toMatchObject({ lines: ['strategy:B1'], tone: 'none' });
    expect(pulseOf(event('o7'))).toMatchObject({
      lines: ['strategy:B1', 'position:7'],
      reversed: false,
    });
  });

  it('comes back from a closed position in the colour of its result', () => {
    expect(pulseOf(event('c7', { kind: 'exit', net: 3 }))).toMatchObject({ reversed: true, tone: 'pos' });
    expect(pulseOf(event('c7', { kind: 'exit', net: -3 }))).toMatchObject({ tone: 'neg' });
    expect(pulseOf(event('c7', { kind: 'failed' }))).toMatchObject({ tone: 'warn' });
  });
});

it('follows a line from end to end', () => {
  const path = pathOf({ from: { x: 0, y: 0 }, to: { x: 100, y: 40 }, lane: { x: 160, y: 44 } });
  expect(along(path, 0)).toEqual({ x: 0, y: 0 });
  expect(along(path, 1).x).toBeCloseTo(160);
  expect(along(path, 1).y).toBeCloseTo(44);
  const half = along(path, 0.5);
  expect(half.x).toBeGreaterThan(50);
  expect(half.x).toBeLessThan(110);
});

const leg = (exchange: 'okx' | 'gate', side: 1 | -1, asset = 'ETH') => ({
  exchange,
  symbol: `${asset}_${exchange}`,
  market: 'perp' as const,
  asset,
  side,
  multiplier: 1,
});
const data = {
  ts: T0,
  delaySec: 30,
  simulator: { running: true, lastSeenAt: T0 },
  exchanges: [{ exchange: 'okx', state: 'ok' }],
  totals: { open: 1, openNet: 5, openStale: 0 },
  strategies: [
    {
      id: 'A2',
      name: 'Perp–perp carry',
      open: 1,
      trades: 3,
      openNet: 5,
      variants: [{ id: 'A2', name: 'Carry' }],
    },
    {
      id: 'B1',
      name: 'Cascade reversal',
      open: 0,
      trades: 0,
      openNet: null,
      variants: [{ id: 'B1-H', name: 'hedge' }],
    },
  ],
  sources: [{ id: 'carry', name: 'Carry', events: [] }],
  positions: [
    { id: '7', asset: 'ETH', variantId: 'A2', stale: false, pnl: { net: 5, at: T0 }, legs: [leg('okx', 1)] },
  ],
} as unknown as SimLiveDto;

describe('asOld', () => {
  it('keeps the last value with its time but presents no sum as current', () => {
    const d = asOld(data);
    expect(d.positions[0]).toMatchObject({ stale: true, pnl: { net: 5, at: T0 } });
    expect(d.totals).toMatchObject({ openNet: null, openStale: 1 });
    expect(d.strategies[0]).toMatchObject({ openNet: null, openStale: 1 });
    expect(d.simulator).toEqual({ running: null, lastSeenAt: T0 });
    expect(d.exchanges[0]!.state).toBe('down');
    expect(data.positions[0]!.stale).toBe(false);
  });
});

describe('search', () => {
  const trades = [
    { id: '7', asset: 'ETH', variantId: 'A2', status: 'open', legs: [] },
    { id: '4', asset: 'SOL', variantId: 'B1-H', status: 'closed', legs: [leg('gate', -1, 'SOL')] },
  ] as unknown as SimTradeDto[];
  const items = searchItems(data, trades);
  const keys = (q: string) => search(items, q).map((i) => i.key);

  it('finds strategies by version, positions by coin and exchange, finished trades by number', () => {
    expect(keys('b1-h')).toEqual(['strategy-B1', 'trade-4']);
    expect(keys('eth okx')).toEqual(['position-7']);
    expect(keys('trade 4')).toEqual(['trade-4']);
    expect(keys('nothing like this')).toEqual([]);
  });

  it('lists an open trade once, as a position', () => {
    expect(keys('eth')).toEqual(['position-7']);
  });
});

describe('position chart', () => {
  it('tells a pair from a hedged trade', () => {
    expect(isPair({ legs: [leg('okx', 1), leg('gate', -1)] })).toBe(true);
    expect(isPair({ legs: [leg('okx', 1), leg('okx', -1, 'BTC')] })).toBe(false);
    expect(isPair({ legs: [leg('okx', 1)] })).toBe(false);
  });

  it('fits the candle length to the holding time', () => {
    const held = (h: number) => candleInterval({ openedAt: T0, expiresAt: T0 + h * 3_600_000 });
    expect([1, 4, 24, 72, 14 * 24].map(held)).toEqual(['1m', '1m', '5m', '15m', '1h']);
  });

  it('computes the gap only where both exchanges have a candle', () => {
    const c = (openTime: number, close: number) => ({ openTime, close });
    expect(gapSeries([c(1, 100), c(2, 100), c(3, 100)], [c(1, 101), c(3, 99)])).toEqual([
      { at: 1, pct: 1 },
      { at: 3, pct: -1 },
    ]);
  });
});
