import { describe, expect, it } from 'vitest';
import {
  buildSimDetail,
  buildSimReport,
  regimeOf,
  type ReportTrade,
  type ReportVariant,
} from './sim-report.js';

const H = 3_600_000;
const T0 = Date.UTC(2027, 0, 4);
const trade = (i: number, net: number, p: Partial<ReportTrade> = {}): ReportTrade => ({
  id: String(i),
  accountId: 1,
  asset: i % 2 ? 'ETH' : 'SOL',
  side: 1,
  venue: 'okx',
  openedAt: T0 + i * 6 * H,
  closedAt: T0 + i * 6 * H + H,
  exitReason: 'time',
  provisional: false,
  assumedFees: false,
  btc24hPct: 0,
  net,
  gross: net + 1,
  fees: 1,
  slippage: 0,
  funding: 0,
  mfePct: 1,
  maePct: -1,
  controlsDone: true,
  replay: net,
  control: net - 1,
  late: net - 0.5,
  flipped: -net,
  ...p,
});
const variant = (
  p: Partial<ReportVariant> = {},
  trades = Array.from({ length: 60 }, (_, i) => trade(i, 2 + (i % 3))),
): ReportVariant => ({
  id: 'B1',
  version: 1,
  stage: 'confirmation',
  stageSince: T0,
  enabled: true,
  wave: 1,
  params: {},
  hypothesis: '',
  meta: { horizonMs: H },
  accounts: [0, 30, 300].map((delaySec, i) => ({
    id: i + 1,
    delaySec,
    balance: 10_000,
    open: 0,
    failed: 0,
    skipped: {},
    trades,
  })),
  ...p,
});
const NOW = T0 + 60 * 6 * H;

describe('buildSimReport', () => {
  it('passes a variant that meets every condition', () => {
    const [v] = buildSimReport([variant()], NOW);
    expect(v!.checks.filter((c) => c.ok !== true)).toEqual([]);
    expect(v!.verdict).toBe('passed');
    expect(v!.control).toMatchObject({ kind: 'random', compared: 60, waiting: 0 });
    expect(v!.control.difference!.mean).toBeCloseTo(1, 10);
  });
  it('never passes in exploration, whatever the result', () => {
    expect(buildSimReport([variant({ stage: 'exploration' })], NOW)[0]!.verdict).toBe('insufficient_data');
  });
  it('judges only trades with a final result', () => {
    const trades = Array.from({ length: 60 }, (_, i) => trade(i, 3, { provisional: i < 20 }));
    expect(buildSimReport([variant({}, trades)], NOW)[0]!.verdict).toBe('insufficient_data');
  });
  it('tightens the bound when more variants are in confirmation', () => {
    // A weak result: fine alone, not among ten.
    const weak = Array.from({ length: 60 }, (_, i) => trade(i, i % 8 === 0 ? -4 : 1.1));
    const mean = (n: number) =>
      buildSimReport(
        Array.from({ length: n }, (_, i) => variant({ id: `V${i}` }, weak)),
        NOW,
      )[0]!.checks.find((c) => c.id === 'mean')!.ok;
    expect(mean(1)).toBe(true);
    expect(mean(10)).toBe(false);
  });
  it('compares group A with unselected carry and asks for no late entry', () => {
    const trades = Array.from({ length: 60 }, (_, i) => trade(i, 3, { late: null, flipped: null }));
    const [v] = buildSimReport([variant({ meta: { horizonMs: H, carry: true } }, trades)], NOW);
    expect(v!.control.kind).toBe('carry');
    expect(v!.checks.some((c) => c.id === 'late')).toBe(false);
    expect(v!.verdict).toBe('passed');
  });
  it('counts failed trades against the variant', () => {
    const v = variant();
    v.accounts[1]!.failed = 4;
    expect(buildSimReport([v], NOW)[0]!).toMatchObject({ verdict: 'failed' });
  });
});

describe('buildSimDetail', () => {
  it('adds up the curve and groups the trades by size, not by result', () => {
    const v = variant({}, [trade(0, 5), trade(1, -2), trade(3, -1, { control: null, controlsDone: false })]);
    const [dto] = buildSimReport([v], NOW);
    const d = buildSimDetail(v, dto!, 30, []);
    expect(d.curve.map((c) => [c.net, c.control])).toEqual([
      [5, 4],
      [3, 1],
      [2, null],
    ]);
    expect(d.breakdowns.find((b) => b.id === 'asset')!.rows.map((r) => [r.group, r.trades, r.net])).toEqual([
      ['ETH', 2, -3],
      ['SOL', 1, 5],
    ]);
  });
  it('names the market regime by BTC over 24 h', () => {
    expect([null, 3, -3, 1].map((x) => regimeOf(x).split(' (')[0])).toEqual([
      'unknown',
      'BTC rising',
      'BTC falling',
      'BTC quiet',
    ]);
  });
});
