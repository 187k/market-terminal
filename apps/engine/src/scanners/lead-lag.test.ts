import { describe, expect, it } from 'vitest';
import { defaultSettings, type LeadLagData, type LeadLagMove, type LeadLagSettings } from '@mip/core';
import { buildLeadLagStats, laggingLegNote } from '../lead-lag-book.js';
import { evaluateLeadLag, formatLeadLag } from './lead-lag.js';
import { makeView } from './test-view.js';

const s = defaultSettings('lead-lag') as LeadLagSettings;
const now = Date.UTC(2026, 11, 11, 12, 0, 0);

const move = (o: Partial<LeadLagMove> = {}): LeadLagMove => ({
  id: 'btc:1',
  assetId: 'btc',
  asset: 'BTC',
  direction: 'up',
  detectedAt: now - 2_000,
  leader: 'binance',
  leaderAt: now - 3_000,
  leaderMovePct: 0.8,
  thresholdPct: 0.3,
  windowMs: 10_000,
  venues: [
    {
      exchange: 'binance',
      symbol: 'BTCUSDT',
      refMid: 100_000,
      movePct: 0.8,
      crossAt: now - 3_000,
      delayMs: 0,
      timing: 'exchange',
    },
    {
      exchange: 'gate',
      symbol: 'BTC_USDT',
      refMid: 100_000,
      movePct: 0,
      crossAt: null,
      delayMs: null,
      timing: 'exchange',
    },
    {
      exchange: 'bybit',
      symbol: 'BTCUSDT',
      refMid: 100_000,
      movePct: 0.7,
      crossAt: now - 2_800,
      delayMs: 200,
      timing: 'exchange',
    },
  ],
  final: false,
  ...o,
});

const view = makeView(
  [
    { exchange: 'binance', symbol: 'BTCUSDT', values: { bid: 100_799, ask: 100_801 } },
    {
      exchange: 'gate',
      symbol: 'BTC_USDT',
      values: { bid: 100_009, ask: 100_011, askSize: 0.5, turnover24h: 5e8 },
    },
    { exchange: 'bybit', symbol: 'BTCUSDT', values: { bid: 100_699, ask: 100_701, askSize: 1 } },
  ],
  now,
);
const latency = {
  binance: { latencyMs: 50, latencyP95Ms: 120 },
  gate: { latencyMs: 80, latencyP95Ms: 200 },
  bybit: { latencyMs: 40, latencyP95Ms: 90 },
};

describe('Lead-lag bot (Stage 7, Phase 4.4)', () => {
  it('signals the venue that has not followed, with depth and feed delay checked', () => {
    const r = evaluateLeadLag(
      view,
      s,
      { moves: () => ({ ts: now, moves: [move()] }), stats: () => null, latency: () => latency },
      now,
    );
    expect(r.candidates).toHaveLength(1);
    const c = r.candidates[0]!;
    const d = c.data as LeadLagData;
    expect(c.exchange).toBe('gate');
    expect(c.direction).toBe('LONG');
    expect(d.leaderMovePct).toBeCloseTo(0.8, 6);
    expect(d.laggardMovePct).toBeCloseTo(0.01, 6);
    expect(c.strength).toBeCloseTo(0.8 / s.minMovePct, 6);
    expect(formatLeadLag(c, { state: 'active', firstSeenAt: now, updatedAt: now, updates: 0 })).toContain(
      'Lagging venue',
    );
  });

  it("stays quiet when depth, feed delay or the leader's move are not good enough", () => {
    const base = { moves: () => ({ ts: now, moves: [move()] }), stats: () => null };
    expect(
      evaluateLeadLag(view, { ...s, minDepthUsd: 1e6 }, { ...base, latency: () => latency }, now).candidates,
    ).toHaveLength(0);
    const slowGate = { ...latency, gate: { latencyMs: 2_000, latencyP95Ms: 5_000 } };
    expect(evaluateLeadLag(view, s, { ...base, latency: () => slowGate }, now).candidates).toHaveLength(0);
    const unknownLeader = { gate: latency.gate, bybit: latency.bybit };
    expect(evaluateLeadLag(view, s, { ...base, latency: () => unknownLeader }, now).candidates).toHaveLength(
      0,
    );
    const r = evaluateLeadLag(
      view,
      s,
      { moves: () => ({ ts: now - 10_000, moves: [move()] }), stats: () => null, latency: () => latency },
      now,
    );
    expect(r.warnings[0]).toMatch(/no lead-lag data/);
  });

  it('builds per-coin statistics and the lagging-leg note for Spread', () => {
    const rows = Array.from({ length: 6 }, (_, i) => ({
      assetId: 'btc',
      asset: 'BTC',
      leader: i < 5 ? 'binance' : 'gate',
      venues: [
        { exchange: 'binance' as const, delayMs: i < 5 ? 0 : 100 },
        { exchange: 'gate' as const, delayMs: i < 5 ? 600 : 0 },
      ],
    }));
    const stats = buildLeadLagStats(rows, 24).get('btc')!;
    expect(stats.moves).toBe(6);
    expect(stats.venues[0]).toMatchObject({ exchange: 'binance', led: 5, moves: 6 });
    expect(laggingLegNote(stats, 'gate', 'binance')).toEqual({
      slow: 'gate',
      fast: 'binance',
      delayMs: 600,
      moves: 6,
    });
    expect(laggingLegNote(stats, 'gate', 'binance', 1_000)).toBeNull();
    expect(laggingLegNote({ ...stats, moves: 3 }, 'gate', 'binance')).toBeNull();
  });
});
