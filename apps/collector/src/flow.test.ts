import { describe, expect, it } from 'vitest';
import { createLogger, type ConnectorHealth, type ExchangeId, type TradeEvent } from '@mip/core';
import { TradeFlowRecorder, type FlowRow } from './flow.js';

const logger = createLogger({ service: 'test', level: 'silent' });
const MIN = 60_000;
const T0 = 1_800_000_000_000 - (1_800_000_000_000 % MIN);

const health = (
  exchange: ExchangeId,
  state: ConnectorHealth['state'],
  latencyMs: number | null = 300,
): ConnectorHealth => ({
  exchange,
  state,
  detail: null,
  connections: [],
  rest: null,
  updatedAt: 0,
  data: { latencyMs } as ConnectorHealth['data'],
});

const trade = (over: Partial<TradeEvent> = {}): TradeEvent => ({
  exchange: 'bybit',
  symbol: 'BTCUSDT',
  ts: T0,
  price: 100,
  size: 1,
  side: 'buy',
  ...over,
});

function setup(tracked: Partial<Record<ExchangeId, string[]>> = { bybit: ['BTCUSDT', 'ETHUSDT'] }) {
  const rows: FlowRow[] = [];
  const rec = new TradeFlowRecorder(
    { tradeFlow1m: { createMany: async ({ data }) => void rows.push(...data) } },
    logger,
    { tracked: (ex) => tracked[ex] ?? [], exchanges: ['bybit', 'gate'] },
  );
  /** One health sample per second over the minute starting at `minute`. */
  const sampleMinute = (minute: number, state: (ex: ExchangeId) => ConnectorHealth['state']) => {
    for (let s = 0; s < 60; s++)
      rec.sample([health('bybit', state('bybit')), health('gate', state('gate'))], minute + s * 1000 + 500);
  };
  return { rec, rows, sampleMinute };
}

describe('TradeFlowRecorder', () => {
  it('sums volume, taker buys, trades, high and low per instrument and minute', async () => {
    const { rec, rows, sampleMinute } = setup();
    sampleMinute(T0, () => 'ok');
    rec.push(trade({ price: 100, size: 2, side: 'buy' }), T0 + 1_000);
    rec.push(trade({ price: 103, size: 1, side: 'sell' }), T0 + 2_000);
    rec.push(trade({ price: 99, size: 0.5, side: 'buy' }), T0 + 59_000);
    rec.sample([health('bybit', 'ok'), health('gate', 'ok')], T0 + MIN + 500); // closes the minute
    await rec.flush();
    const btc = rows.find((r) => r.symbol === 'BTCUSDT')!;
    expect(btc).toMatchObject({ volume: 3.5, buyVolume: 2.5, trades: 3, high: 103, low: 99 });
    expect(btc.openTime.getTime()).toBe(T0);
    // A tracked instrument without trades in a covered minute is a quiet minute, not a gap.
    expect(rows.find((r) => r.symbol === 'ETHUSDT')).toMatchObject({ volume: 0, trades: 0, high: null });
  });

  it('buckets by receive time, so a late trade lands in the minute it arrived', async () => {
    const { rec, rows, sampleMinute } = setup();
    sampleMinute(T0, () => 'ok');
    sampleMinute(T0 + MIN, () => 'ok');
    rec.push(trade({ ts: T0 + 59_500, size: 4 }), T0 + MIN + 2_000);
    rec.sample([health('bybit', 'ok'), health('gate', 'ok')], T0 + 2 * MIN + 500);
    await rec.flush();
    const btc = rows.filter((r) => r.symbol === 'BTCUSDT');
    expect(btc.map((r) => [r.openTime.getTime() - T0, r.volume])).toEqual([
      [0, 0],
      [MIN, 4],
    ]);
  });

  it('skips trades sent again on subscribe or reconnect', async () => {
    const { rec, rows, sampleMinute } = setup();
    sampleMinute(T0, () => 'ok');
    // Subscription snapshot: trades from minutes ago arrive first.
    rec.push(trade({ ts: T0 - 5 * MIN, size: 50 }), T0 + 1_000);
    rec.push(trade({ ts: T0 + 900, size: 1 }), T0 + 1_000);
    rec.push(trade({ ts: T0 + 2_000, size: 2 }), T0 + 2_100);
    // A reconnect replays the last trades: older ones are skipped; one in exactly the newest
    // millisecond cannot be told from a new fill there and counts (a known small overcount).
    rec.push(trade({ ts: T0 + 900, size: 1 }), T0 + 30_000);
    rec.push(trade({ ts: T0 + 2_000, size: 2 }), T0 + 30_000);
    // Same-millisecond fills are kept.
    rec.push(trade({ ts: T0 + 2_000, size: 4 }), T0 + 30_000);
    rec.sample([health('bybit', 'ok'), health('gate', 'ok')], T0 + MIN + 500);
    await rec.flush();
    expect(rows.find((r) => r.symbol === 'BTCUSDT')).toMatchObject({ volume: 1 + 2 + 2 + 4, trades: 4 });
    expect(rec.replayed).toBe(2);
  });

  it('stores nothing for a minute in which the feed was down, or only partly recorded', async () => {
    const { rec, rows, sampleMinute } = setup();
    // The collector started mid-minute: too few samples.
    for (let s = 40; s < 60; s++) rec.sample([health('bybit', 'ok')], T0 + s * 1000);
    rec.push(trade(), T0 + 50_000);
    // A dropped connection in the next minute.
    sampleMinute(T0 + MIN, (ex) => (ex === 'bybit' ? 'degraded' : 'ok'));
    rec.push(trade(), T0 + MIN + 5_000);
    rec.sample([health('bybit', 'ok'), health('gate', 'ok')], T0 + 2 * MIN + 500);
    await rec.flush();
    expect(rows.filter((r) => r.exchange === 'bybit')).toEqual([]);
  });

  it('does not count minutes in which the feed was open but late or silent', async () => {
    const { rec, rows } = setup();
    for (let i = 0; i < 60; i++)
      rec.sample([health('bybit', 'ok', 30_000), health('gate', 'ok', null)], T0 + i * 1000);
    rec.push(trade(), T0 + 5_000);
    rec.sample([health('bybit', 'ok'), health('gate', 'ok')], T0 + MIN + 500);
    await rec.flush();
    expect(rows).toEqual([]);
  });

  it('keeps rows when the database fails and writes them on the next flush', async () => {
    const rows: FlowRow[] = [];
    let fail = true;
    const rec = new TradeFlowRecorder(
      {
        tradeFlow1m: {
          createMany: async ({ data }) => {
            if (fail) throw new Error('db down');
            rows.push(...data);
          },
        },
      },
      logger,
      { tracked: () => ['BTCUSDT'], exchanges: ['bybit'] },
    );
    for (let s = 0; s < 60; s++) rec.sample([health('bybit', 'ok')], T0 + s * 1000);
    rec.push(trade(), T0 + 1_000);
    rec.sample([health('bybit', 'ok')], T0 + MIN + 1);
    await rec.flush();
    expect(rows).toEqual([]);
    fail = false;
    await rec.flush();
    expect(rows).toHaveLength(1);
  });
});
