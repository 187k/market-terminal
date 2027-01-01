import { describe, expect, it } from 'vitest';
import type { ControlCandle } from '@mip/analytics';
import { directionalControls, plannedHold, type ControlInput } from './controls.js';

const M = 60_000;
const H = 60 * M;
const MONDAY = Date.UTC(2027, 0, 4);
/** A price that rises steadily through the week. */
const week = (f = (i: number) => 100 + i * 0.001): ControlCandle[] =>
  Array.from({ length: 11 * 1440 }, (_, i) => ({
    openTime: MONDAY + i * M,
    open: f(i),
    high: f(i) + 0.01,
    low: f(i) - 0.01,
    close: f(i),
  }));

const input = (p: Partial<ControlInput> = {}, candles = week()): ControlInput => ({
  id: '7',
  openedAt: MONDAY + 30 * H,
  closedAt: MONDAY + 34 * H,
  exitReason: 'time',
  expiresAt: MONDAY + 34 * H,
  stop: null,
  target: null,
  legs: [
    {
      exchange: 'bybit',
      market: 'perp',
      side: 1,
      notional: 1_000,
      entry: 101.8,
      feeRate: 0.0005,
      slippagePct: 0.02,
      candles,
      funding: [],
    },
  ],
  signals: [MONDAY + 30 * H],
  ...p,
});

describe('plannedHold', () => {
  it('is the limit for stops and targets, the real time otherwise', () => {
    const t = { openedAt: 0, closedAt: H, expiresAt: 4 * H };
    expect(plannedHold({ ...t, exitReason: 'stop' })).toBe(4 * H);
    expect(plannedHold({ ...t, exitReason: 'strategy' })).toBe(H);
    expect(plannedHold({ ...t, exitReason: 'stop', expiresAt: null })).toBe(H);
  });
});

describe('directionalControls', () => {
  const now = MONDAY + 9 * 24 * H;

  it('computes the trade, one hour later, flipped, and 20 random moments the same way', () => {
    const { rows, note } = directionalControls(input(), now);
    expect(note).toBeNull();
    const of = (k: string) => rows.filter((r) => r.kind === k);
    expect([of('replay').length, of('late').length, of('flipped').length, of('random').length]).toEqual([
      1, 1, 1, 20,
    ]);
    const [replay, flipped] = [of('replay')[0]!, of('flipped')[0]!];
    // Costs are paid both ways: the two directions add up to twice the costs.
    expect(replay.netPct + flipped.netPct).toBeCloseTo(-2 * (0.1 + 0.02), 2);
    expect(of('late')[0]!.entryAt - replay.entryAt).toBe(H);
    for (const r of of('random')) {
      expect(Math.abs(r.entryAt - (MONDAY + 30 * H))).toBeGreaterThanOrEqual(4 * H);
      expect(r.entryAt).toBeGreaterThanOrEqual(MONDAY);
      expect(r.entryAt).toBeLessThan(MONDAY + 7 * 24 * H);
      expect(r.exitAt - r.entryAt).toBe(4 * H);
    }
    expect(directionalControls(input(), now).rows).toEqual(rows);
  });

  it('uses the distances of stop and target for every version', () => {
    const falling = week((i) => 100 - i * 0.002);
    const { rows } = directionalControls(
      input({ stop: 101.8 * 0.998, legs: [{ ...input().legs[0]!, candles: falling }] }),
      now,
    );
    expect(rows.find((r) => r.kind === 'replay')!.reason).toBe('stop');
    expect(rows.filter((r) => r.kind === 'random').every((r) => r.reason === 'stop')).toBe(true);
    expect(rows.find((r) => r.kind === 'flipped')!.reason).toBe('time');
  });

  it('says why a trade cannot be compared', () => {
    const signals = Array.from({ length: 7 * 24 }, (_, i) => MONDAY + i * H);
    const dense = directionalControls(input({ signals }), now);
    expect(dense.rows.some((r) => r.kind === 'random')).toBe(false);
    expect(dense.note).toMatch(/only 0 usable moments/);
    expect(directionalControls(input({}, []), now)).toEqual({
      rows: [],
      note: 'candles of the trade itself are missing',
    });
  });
});
