import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { LiquidationEvent } from '@mip/core';
import { parseForceOrder } from './binance/parse.js';
import { parseLiquidations as bitgetLiquidations } from './bitget/parse.js';
import { parseLiquidations as bybitLiquidations } from './bybit/parse.js';
import { parseLiquidates } from './gate/parse.js';
import { LIQUIDATION_FEEDS } from './registry.js';

// Liquidation messages recorded live with tools/record-liquidations.mjs (2026-11-22). In the
// recording the market was rising, so every exchange reported short liquidations; a five-minute
// cross-check the same day saw all four switch to long liquidations in the minute BTC fell.
const fx = (exchange: string) =>
  JSON.parse(
    readFileSync(new URL(`./${exchange}/fixtures/ws-liquidations.json`, import.meta.url), 'utf8'),
  ) as Record<string, any[]>;

function sane(events: LiquidationEvent[], exchange: string) {
  expect(events.length).toBeGreaterThan(0);
  for (const e of events) {
    expect(e.exchange).toBe(exchange);
    expect(['long', 'short']).toContain(e.side);
    expect(e.size).toBeGreaterThan(0);
    expect(e.price).toBeGreaterThan(0);
    expect(e.notional).toBeCloseTo(e.price * e.size, 6);
    expect(e.ts).toBeGreaterThan(1_790_000_000_000);
  }
}

describe('liquidation parsing (recorded payloads)', () => {
  it('Bybit allLiquidation: S is the liquidated position (Buy = long), v base units, p bankruptcy price', () => {
    const msgs = fx('bybit')['allLiquidation:snapshot']!;
    const events = msgs.flatMap((m) => bybitLiquidations(m.data));
    sane(events, 'bybit');
    const first = msgs[0].data[0];
    expect(events[0]).toEqual({
      exchange: 'bybit',
      symbol: first.s,
      ts: first.T,
      side: first.S === 'Buy' ? 'long' : 'short',
      price: Number(first.p),
      size: Number(first.v),
      notional: Number(first.p) * Number(first.v),
    });
    expect(bybitLiquidations([{ s: 'X', S: 'Buy', v: '0', p: '1', T: 1 }])).toEqual([]);
  });

  it('Binance forceOrder: S is the order side (SELL closes a long), filled size at the average price', () => {
    const msgs = fx('binance')['!forceOrder@arr']!;
    const events = msgs.map((m) => parseForceOrder(m.data)).filter((e) => e !== null);
    sane(events, 'binance');
    const o = msgs[0].data.o;
    expect(events[0]).toMatchObject({
      symbol: o.s,
      ts: o.T,
      side: o.S === 'SELL' ? 'long' : 'short',
      price: Number(o.ap),
      size: Number(o.z),
    });
    expect(parseForceOrder({ e: 'aggTrade', s: 'BTCUSDT' })).toBeNull();
  });

  it('Bitget UTA liquidation: side is the liquidated position (buy = long), amount is the USDT value', () => {
    const msgs = fx('bitget')['liquidation:update']!;
    const events = msgs.flatMap((m) => bitgetLiquidations(m.data));
    sane(events, 'bitget');
    const d = msgs[0].data[0];
    expect(events[0]).toMatchObject({
      symbol: d.symbol,
      side: d.side === 'buy' ? 'long' : 'short',
      notional: Number(d.amount),
      price: Number(d.price),
    });
    expect(events[0]!.size).toBeCloseTo(Number(d.amount) / Number(d.price), 12);
  });

  it('Gate public_liquidates: sign of size is the order direction (negative closes a long), contracts × multiplier', () => {
    const msgs = fx('gate')['futures.public_liquidates:update']!;
    const sizes: Record<string, number> = { ETH_USDT: 0.01, BTC_USDT: 0.0001, SOL_USDT: 1 };
    const events = msgs.flatMap((m) => parseLiquidates(m.result, (s) => sizes[s]));
    sane(events, 'gate');
    const eth = msgs.flatMap((m) => m.result).find((r) => r.contract === 'ETH_USDT');
    const parsed = events.find((e) => e.symbol === 'ETH_USDT')!;
    expect(parsed.size).toBeCloseTo(Math.abs(Number(eth.size)) * 0.01, 12);
    expect(parsed.side).toBe(Number(eth.size) < 0 ? 'long' : 'short');
    // Contracts without a known size cannot be converted and are skipped.
    expect(parseLiquidates(msgs[0].result, () => undefined)).toEqual([]);
  });

  it('describes every exchange, with no feed where none is published', () => {
    expect(Object.keys(LIQUIDATION_FEEDS).sort()).toEqual(
      ['binance', 'bingx', 'bitget', 'bybit', 'gate', 'hyperliquid', 'mexc', 'okx'].sort(),
    );
    expect(LIQUIDATION_FEEDS.okx.coverage).toBe('sampled');
    expect(LIQUIDATION_FEEDS.bybit.coverage).toBe('all');
    expect(LIQUIDATION_FEEDS.gate.coverage).toBe('all');
    expect(LIQUIDATION_FEEDS.binance.coverage).toBe('sampled');
    expect(LIQUIDATION_FEEDS.bitget.coverage).toBe('sampled');
    for (const ex of ['mexc', 'bingx', 'hyperliquid'] as const)
      expect(LIQUIDATION_FEEDS[ex].coverage).toBe('none');
  });
});
