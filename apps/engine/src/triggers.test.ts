import { describe, expect, it } from 'vitest';
import {
  createLogger,
  defaultSettings,
  detectionHash,
  type CommonSettings,
  type OpenInterestSettings,
} from '@mip/core';
import { createOpenInterestScanner } from './scanners/open-interest.js';
import type { Candidate, ScannerDefinition } from './scanners/types.js';
import { TriggerRecorder, WARMUP_MS, type TriggerRow, type TriggerStore } from './triggers.js';

const logger = createLogger({ service: 'test', level: 'silent' });
const T0 = 1_800_000_000_000;

function setup(open: Awaited<ReturnType<TriggerStore['open']>> = []) {
  const rows: TriggerRow[] = [];
  let fail = false;
  const store: TriggerStore = {
    async insert(r) {
      if (fail) throw new Error('database down');
      rows.push(...r);
      return String(rows.length);
    },
    open: async () => open,
  };
  const woken: string[] = [];
  return {
    rows,
    woken,
    setFail: (v: boolean) => (fail = v),
    recorder: new TriggerRecorder(store, logger, (id) => woken.push(id)),
  };
}

const def = { id: 'spread', intervalMs: 1_000 } as ScannerDefinition<any>;
const settings = {
  ...defaultSettings('spread'),
  confirmSec: 0,
  resolveAfterSec: 30,
  resolveRatio: 0.5,
} as CommonSettings;
const cand = (strength: number, data: Record<string, unknown> = {}, key = 'k'): Candidate => ({
  key,
  exchange: null,
  symbol: null,
  asset: 'BTC',
  direction: 'BUY a / SELL b',
  value: strength,
  title: '',
  data,
  strength,
});

/** Evaluates once a second from `from` for `seconds`. */
function run(
  t: ReturnType<typeof setup>,
  from: number,
  seconds: number,
  c: (i: number) => Candidate[],
  s = settings,
  d = def,
) {
  for (let i = 0; i < seconds; i++) t.recorder.record(d, s, c(i), from + i * 1_000);
  return from + seconds * 1_000;
}
const kinds = (t: ReturnType<typeof setup>) => t.rows.map((r) => r.kind);

describe('TriggerRecorder', () => {
  it('fires once per occurrence and again after the finding ended', async () => {
    const t = setup();
    let now = run(t, T0, 200, () => []);
    now = run(t, now, 60, (i) => [cand(i % 2 ? 1.2 : 0.8)]); // flapping around the threshold
    now = run(t, now, 40, () => []); // absent for more than resolveAfterSec
    run(t, now, 3, () => [cand(1.5)]);
    await t.recorder.settle();
    expect(kinds(t)).toEqual(['fired', 'ended', 'fired']);
    expect(t.rows[0]!.ageKnown).toBe(true);
    expect(t.woken.at(-1)).toBe('3');
  });

  it('waits for the confirmation time without a break', async () => {
    const t = setup();
    const s = { ...settings, confirmSec: 5 };
    let now = run(t, T0, 200, () => [], s);
    now = run(t, now, 10, (i) => (i === 3 ? [cand(0.7)] : [cand(1)]), s);
    await t.recorder.settle();
    expect(t.rows.map((r) => r.at)).toEqual([now - 1_000]); // counted from the 5th second on
  });

  it('keeps the data as it was when the finding fired', async () => {
    const t = setup();
    const data = { price: 1 };
    let now = run(t, T0, 200, () => []);
    now = run(t, now, 1, () => [cand(1, data)]);
    data.price = 2;
    run(t, now, 1, () => [cand(1, data)]);
    await t.recorder.settle();
    expect(JSON.parse(t.rows[0]!.data)).toEqual({ price: 1 });
  });

  it('marks findings that were already there at a start, or after the PC slept', async () => {
    const t = setup();
    let now = run(t, T0, 5, () => [cand(1)]);
    now = run(t, now, WARMUP_MS / 1000, () => [cand(1)]);
    now = run(t, now, 1, () => [cand(1), cand(1, {}, 'later')]);
    run(t, now + 3_600_000, 1, () => [cand(1), cand(1, {}, 'later'), cand(1, {}, 'after-sleep')]);
    await t.recorder.settle();
    expect(t.rows.map((r) => [r.findingKey, r.ageKnown])).toEqual([
      ['k', false],
      ['later', true],
      ['after-sleep', false],
    ]);
  });

  it('does not fire again after an engine restart', async () => {
    const t = setup([{ scanner: 'spread', findingKey: 'k' }]);
    expect(await t.recorder.restore(T0)).toBe(1);
    const now = run(t, T0, 5, () => [cand(2)]);
    run(t, now, 40, () => []);
    await t.recorder.settle();
    expect(kinds(t)).toEqual(['ended']);
  });

  it('records a changed state of an open finding', async () => {
    const t = setup();
    const d = { ...def, triggerState: (c: Candidate) => String(c.data.status) } as ScannerDefinition<any>;
    run(t, T0, 6, (i) => [cand(1, { status: i < 3 ? 'unknown' : 'active' })], settings, d);
    await t.recorder.settle();
    expect(t.rows.map((r) => [r.kind, JSON.parse(r.data).status])).toEqual([
      ['fired', 'unknown'],
      ['updated', 'active'],
    ]);
  });

  it('keeps rows in order through a database outage', async () => {
    const t = setup();
    t.setFail(true);
    let now = run(t, T0, 1, () => [cand(1, {}, 'a')]);
    await t.recorder.settle();
    now = run(t, now, 1, () => [cand(1, {}, 'a'), cand(1, {}, 'b')]);
    await t.recorder.settle();
    t.setFail(false);
    run(t, now, 1, () => [cand(1, {}, 'a'), cand(1, {}, 'b')]);
    await t.recorder.settle();
    expect(t.rows.map((r) => r.findingKey)).toEqual(['a', 'b']);
  });

  it('ignores message settings in the settings hash, not detection settings', () => {
    const s = defaultSettings('spread') as CommonSettings & Record<string, unknown>;
    expect(detectionHash({ ...s, cooldownMinutes: 999, notifyTelegram: false })).toBe(detectionHash(s));
    expect(detectionHash({ ...s, minNetSpreadPct: 0.2 })).not.toBe(detectionHash(s));
  });

  it('Open Interest: every window past its threshold is its own finding', async () => {
    const t = setup();
    const oi = createOpenInterestScanner({ history: { series: () => [], coverageMs: () => 0 } });
    const s = { ...defaultSettings('open-interest'), resolveAfterSec: 30 } as OpenInterestSettings;
    const w = (changePct: number, z: number) => ({
      available: true,
      changePct,
      z,
      zNote: null,
      priceChangePct: 1,
    });
    const none = { available: false, reason: 'no_snapshot' };
    const c = (thirty: object) => ({
      ...cand(3),
      key: 'gate:BTC_USDT:OI_UP',
      data: {
        exchange: 'gate',
        symbol: 'BTC_USDT',
        windows: { '5m': w(9, 12), '30m': thirty, '1h': none, '4h': none },
      },
    });
    run(t, T0, 3, (i) => [c(i < 2 ? w(1, 0.5) : w(10, 6))], s, oi as ScannerDefinition<any>);
    await t.recorder.settle();
    expect(t.rows.map((r) => [r.findingKey, r.value, r.at - T0])).toEqual([
      ['gate:BTC_USDT:OI_UP:5m', 9, 0],
      ['gate:BTC_USDT:OI_UP:30m', 10, 2_000],
    ]);
  });
});
