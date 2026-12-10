import { describe, expect, it } from 'vitest';
import { LONG_SHORT_SOURCES } from '@mip/core';
import { loadFixture } from '../test-support/replay.js';
import { longShortRequests, parseLongShort } from './index.js';

// Recorded with tools/record-long-short.mjs (2026-12-10), ETHUSDT, 5-minute periods.
const fx = (name: string) => loadFixture(import.meta.url, name);

describe('long/short ratios (recorded payloads)', () => {
  it('Binance: ratio and long share per kind, oldest first', () => {
    const raw = fx('binance-top_positions');
    const pts = parseLongShort('binance', ['top_positions'], raw);
    expect(pts).toHaveLength(raw.length);
    expect(pts[0]).toEqual({
      kind: 'top_positions',
      ts: raw[0].timestamp,
      ratio: Number(raw[0].longShortRatio),
      longShare: Number(raw[0].longAccount),
    });
    expect(pts[1]!.ts).toBeGreaterThan(pts[0]!.ts);
  });

  it('Bybit: long share of accounts; ratio derived as s / (1 − s)', () => {
    const raw = fx('bybit-accounts').result.list;
    const pts = parseLongShort('bybit', ['accounts'], fx('bybit-accounts'));
    const newest = pts.at(-1)!;
    expect(newest.ts).toBe(Number(raw[0].timestamp));
    expect(newest.longShare).toBe(Number(raw[0].buyRatio));
    expect(newest.ratio).toBeCloseTo(Number(raw[0].buyRatio) / Number(raw[0].sellRatio), 3);
  });

  it('Gate: one contract_stats row gives all three kinds', () => {
    const raw = fx('gate-stats');
    const pts = parseLongShort('gate', ['accounts', 'top_accounts', 'top_positions'], raw);
    expect(pts).toHaveLength(raw.length * 3);
    const first = pts.filter((p) => p.ts === raw[0].time * 1000);
    expect(first.find((p) => p.kind === 'accounts')!.ratio).toBe(raw[0].lsr_account);
    // lsr_account is long_users / short_users.
    expect(raw[0].lsr_account).toBeCloseTo(raw[0].long_users / raw[0].short_users, 6);
    const top = first.find((p) => p.kind === 'top_positions')!;
    expect(top.longShare).toBeCloseTo(raw[0].top_lsr_size / (1 + raw[0].top_lsr_size), 9);
  });

  it('OKX: [ts, ratio] rows, newest first on the wire', () => {
    const raw = fx('okx-accounts').data;
    const pts = parseLongShort('okx', ['accounts'], fx('okx-accounts'));
    expect(pts.at(-1)!).toMatchObject({ ts: Number(raw[0][0]), ratio: Number(raw[0][1]) });
  });

  it('asks every exchange for what it publishes and nothing for the others', () => {
    for (const [ex, kinds] of Object.entries(LONG_SHORT_SOURCES)) {
      const covered = longShortRequests(ex as never, 'X', 10).flatMap((r) => r.kinds);
      expect(covered.sort()).toEqual([...kinds!].sort());
    }
    expect(longShortRequests('mexc', 'X', 10)).toEqual([]);
    expect(longShortRequests('bitget', 'X', 10)).toEqual([]);
  });
});
