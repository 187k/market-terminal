import { describe, expect, it } from 'vitest';
import {
  createLogger,
  defaultSettings,
  type CommonSettings,
  type ScannerId,
  type SignalDto,
} from '@mip/core';
import type { Candidate, ScannerDefinition } from './scanners/types.js';
import { SignalEngine, type SignalNotifier, type SignalStore } from './signals.js';

const logger = createLogger({ service: 'test', level: 'silent' });

class MemoryStore implements SignalStore {
  rows = new Map<string, SignalDto>();
  sentSince?: SignalStore['sentSince'];
  #id = 0;
  async insert(s: SignalDto) {
    const id = String(++this.#id);
    this.rows.set(id, structuredClone({ ...s, id }));
    return id;
  }
  async update(s: SignalDto) {
    this.rows.set(s.id, structuredClone(s));
  }
  async loadOpen(since: number) {
    return [...this.rows.values()]
      .filter((r) => r.status === 'active' || (r.resolvedAt ?? 0) >= since)
      .map((r) => structuredClone(r));
  }
}

class FakeNotifier implements SignalNotifier {
  sent: { scanner: ScannerId; html: string; silent: boolean }[] = [];
  edits: { messageId: number; html: string }[] = [];
  reason: string | null = null;
  fail = false;
  unavailableReason() {
    return this.reason;
  }
  async send(scanner: ScannerId, html: string, options?: { silent?: boolean }) {
    if (this.fail) throw new Error('Bad Request: chat not found');
    this.sent.push({ scanner, html, silent: options?.silent ?? false });
    return 100 + this.sent.length;
  }
  async edit(_s: ScannerId, messageId: number, html: string) {
    this.edits.push({ messageId, html });
  }
}

const def: ScannerDefinition = {
  id: 'fair-price',
  intervalMs: 1000,
  evaluate: () => ({ candidates: [], evaluated: 0, warnings: [] }),
  format: (s, st) => `${st.state}:${s.value}`,
};

const settings: CommonSettings = {
  ...(defaultSettings('fair-price') as CommonSettings),
  confirmSec: 5,
  resolveAfterSec: 60,
  cooldownMinutes: 30,
  minUpdateIntervalSec: 60,
  significantChangePct: 25,
  // Behaviour before Stage 7 for the lifecycle tests: one signal per finding, every signal
  // sent as its own message, no budget, importance only from strength.
  cooldownScope: 'signal',
  normalDelivery: 'message',
  maxSignalsPerDay: 0,
  highMinExchanges: 0,
};

const cand = (value: number, key = 'bybit:BTCUSDT:LONG'): Candidate => ({
  key,
  exchange: 'bybit',
  symbol: 'BTCUSDT',
  asset: 'BTC',
  direction: 'LONG',
  value,
  title: `t ${value}`,
  data: { v: value },
  strength: 1,
});

function setup(s: CommonSettings = settings, start = 1_000_000) {
  const store = new MemoryStore();
  const notifier = new FakeNotifier();
  const engine = new SignalEngine({ store, notifier, logger });
  engine.register(def);
  let now = start;
  const step = async (ms: number, ...cs: Candidate[]) => {
    now += ms;
    engine.process('fair-price', s, cs, now);
    await engine.settle();
  };
  return {
    store,
    notifier,
    engine,
    step,
    get now() {
      return now;
    },
  };
}

describe('SignalEngine', () => {
  it('opens a signal only after the condition held for confirmSec, then sends once', async () => {
    const t = setup();
    await t.step(0, cand(-0.6));
    await t.step(3000, cand(-0.6));
    expect(t.engine.active('fair-price')).toHaveLength(0);
    await t.step(2000, cand(-0.7));
    const [s] = t.engine.active('fair-price');
    expect(s).toMatchObject({ status: 'active', value: -0.7, telegram: { state: 'sent', messageId: 101 } });
    expect(t.notifier.sent).toHaveLength(1);
    expect(t.store.rows.get(s!.id)).toMatchObject({ status: 'active', telegram: { state: 'sent' } });
  });

  it('drops a condition that disappears before confirmation', async () => {
    const t = setup();
    await t.step(0, cand(-0.6));
    await t.step(1000);
    await t.step(5000, cand(-0.6));
    expect(t.engine.active('fair-price')).toHaveLength(0); // the timer restarted
  });

  it('edits the message only on significant change, at most once per minUpdateInterval', async () => {
    const t = setup();
    await t.step(0, cand(-1));
    await t.step(5000, cand(-1));
    await t.step(1000, cand(-1.1)); // +10 %: not significant
    await t.step(1000, cand(-1.5)); // +50 %, but only 2 s after opening
    expect(t.notifier.edits).toHaveLength(0);
    await t.step(60_000, cand(-1.6)); // significant vs the last notified value (-1), interval passed
    expect(t.notifier.edits).toEqual([{ messageId: 101, html: 'active:-1.6' }]);
    expect(t.engine.active('fair-price')[0]!.updates).toBe(1);
    expect(t.engine.active('fair-price')[0]!.peakValue).toBeCloseTo(1.6, 12);
  });

  it('resolves after resolveAfterSec without the condition and edits the message', async () => {
    const t = setup();
    await t.step(0, cand(-1));
    await t.step(5000, cand(-1));
    await t.step(59_000);
    expect(t.engine.active('fair-price')).toHaveLength(1);
    await t.step(2000);
    expect(t.engine.active('fair-price')).toHaveLength(0);
    expect(t.engine.recent('fair-price')[0]).toMatchObject({ status: 'resolved' });
    expect(t.notifier.edits.at(-1)!.html).toBe('resolved:-1');
  });

  it('reopens within the cooldown instead of announcing again; announces anew after it', async () => {
    const t = setup();
    await t.step(0, cand(-1));
    await t.step(5000, cand(-1));
    await t.step(61_000); // resolved
    await t.step(10 * 60_000, cand(-0.9)); // back within 30 min
    expect(t.engine.active('fair-price')).toHaveLength(1);
    expect(t.notifier.sent).toHaveLength(1); // no second message
    expect(t.notifier.edits.at(-1)).toEqual({ messageId: 101, html: 'active:-0.9' });
    expect(t.engine.active('fair-price')[0]!.reopens).toBe(1);

    await t.step(61_000); // resolved again
    await t.step(31 * 60_000); // cooldown over
    await t.step(0, cand(-1.2));
    await t.step(5000, cand(-1.2));
    expect(t.notifier.sent).toHaveLength(2);
    expect(t.store.rows.size).toBe(2);
  });

  it('keeps separate signals per key', async () => {
    const t = setup();
    await t.step(0, cand(-1), cand(1, 'gate:BTC_USDT:SHORT'));
    await t.step(5000, cand(-1), cand(1, 'gate:BTC_USDT:SHORT'));
    expect(t.engine.active('fair-price')).toHaveLength(2);
    expect(t.notifier.sent).toHaveLength(2);
  });

  it('restores open signals after a restart and does not announce them again', async () => {
    const t = setup();
    await t.step(0, cand(-1));
    await t.step(5000, cand(-1));
    const engine2 = new SignalEngine({ store: t.store, notifier: t.notifier, logger });
    engine2.register(def);
    expect(await engine2.restore(t.now, 86_400_000)).toBe(1);
    engine2.process('fair-price', settings, [cand(-1)], t.now + 1000);
    await engine2.settle();
    expect(engine2.active('fair-price')).toHaveLength(1);
    expect(t.notifier.sent).toHaveLength(1);
  });

  it('records why nothing was sent when Telegram is not configured', async () => {
    const t = setup();
    t.notifier.reason = 'TELEGRAM_CHAT_ID is not set';
    await t.step(0, cand(-1));
    await t.step(5000, cand(-1));
    expect(t.engine.active('fair-price')[0]!.telegram).toEqual({
      state: 'disabled',
      messageId: null,
      detail: 'TELEGRAM_CHAT_ID is not set',
    });
    expect(t.notifier.sent).toHaveLength(0);
  });

  it('marks a failed delivery and keeps the signal', async () => {
    const t = setup();
    t.notifier.fail = true;
    await t.step(0, cand(-1));
    await t.step(5000, cand(-1));
    expect(t.engine.active('fair-price')[0]!.telegram).toMatchObject({
      state: 'failed',
      detail: 'Bad Request: chat not found',
    });
  });

  it('respects notifyTelegram = false', async () => {
    const t = setup();
    t.engine.process('fair-price', { ...settings, notifyTelegram: false, confirmSec: 0 }, [cand(-1)], t.now);
    await t.engine.settle();
    expect(t.engine.active('fair-price')[0]!.telegram.state).toBe('disabled');
    expect(t.notifier.sent).toHaveLength(0);
  });
});

describe('SignalEngine noise controls (Stage 7)', () => {
  const HOUR = 3_600_000;
  /** The Stage 7 defaults: asset scope, normal → hourly digest, 20 messages a day. */
  const stage7: CommonSettings = {
    ...(defaultSettings('fair-price') as CommonSettings),
    confirmSec: 0,
    resolveAfterSec: 60,
    cooldownMinutes: 30,
  };
  const c = (over: Partial<Candidate>): Candidate => ({ ...cand(-1), ...over });

  it('hysteresis: a value flapping ±10 % around the open threshold yields one signal', async () => {
    const t = setup({ ...stage7, normalDelivery: 'message' });
    // strength alternates 1.1 / 0.9 every 30 s for an hour (resolveRatio 0.5)
    for (let i = 0; i < 120; i++)
      await t.step(30_000, c({ strength: i % 2 ? 0.9 : 1.1, value: i % 2 ? -0.9 : -1.1 }));
    expect(t.store.rows.size).toBe(1);
    expect(t.notifier.sent).toHaveLength(1);
    expect(t.engine.active('fair-price')).toHaveLength(1);
    // below resolveRatio it is absent: it resolves after resolveAfterSec
    await t.step(30_000, c({ strength: 0.4 }));
    await t.step(61_000);
    expect(t.engine.active('fair-price')).toHaveLength(0);
  });

  it('hysteresis: a hold-only finding never opens a signal', async () => {
    const t = setup(stage7);
    await t.step(0, c({ strength: 0.9 }));
    await t.step(60_000, c({ strength: 0.9 }));
    expect(t.engine.active('fair-price')).toHaveLength(0);
  });

  it('asset scope: one coin on several windows and exchanges is one signal listing the others', async () => {
    const t = setup({ ...stage7, normalDelivery: 'message', highMinExchanges: 0 });
    const oi = (key: string, exchange: 'bybit' | 'binance', strength: number) =>
      c({ key, exchange, direction: 'OI_UP', strength, value: strength * 8, title: key });
    await t.step(0, oi('bybit:BTCUSDT:OI_UP', 'bybit', 1.2), oi('binance:BTCUSDT:OI_UP', 'binance', 1.5));
    const [s] = t.engine.active('fair-price');
    expect(t.engine.active('fair-price')).toHaveLength(1);
    expect(s).toMatchObject({ key: 'asset:BTC:OI_UP', exchange: 'binance', value: 12 });
    expect(s!.related.map((r) => r.key)).toEqual(['bybit:BTCUSDT:OI_UP']);
    expect(t.notifier.sent).toHaveLength(1);
  });

  it('asset+exchange scope keeps exchanges apart; signal scope keeps every finding apart', async () => {
    const two = [c({ key: 'a', exchange: 'bybit' }), c({ key: 'b', exchange: 'gate' })];
    const t1 = setup({ ...stage7, cooldownScope: 'asset+exchange' });
    await t1.step(0, ...two);
    expect(t1.engine.active('fair-price')).toHaveLength(2);
    const t2 = setup({ ...stage7, cooldownScope: 'signal' });
    await t2.step(0, ...two, c({ key: 'c', exchange: 'bybit' }));
    expect(t2.engine.active('fair-price')).toHaveLength(3);
  });

  it('importance: strength ≥ highStrength is sent at once with a notification; normal waits for the digest', async () => {
    const t = setup(stage7);
    await t.step(
      0,
      c({ key: 'k1', asset: 'BTC', strength: 2.5 }),
      c({ key: 'k2', asset: 'ETH', strength: 1.2 }),
    );
    const byAsset = Object.fromEntries(t.engine.active('fair-price').map((s) => [s.asset, s]));
    expect(byAsset.BTC).toMatchObject({ importance: 'high', importanceReason: '2.5× the threshold' });
    expect(byAsset.BTC!.telegram.state).toBe('sent');
    expect(byAsset.ETH).toMatchObject({ importance: 'normal', telegram: { state: 'digest' } });
    expect(t.notifier.sent).toEqual([expect.objectContaining({ silent: false })]);
  });

  it('importance: findings from highMinExchanges exchanges make a signal high', async () => {
    const t = setup({ ...stage7, highMinExchanges: 3 });
    await t.step(
      0,
      c({ key: 'a', exchange: 'bybit' }),
      c({ key: 'b', exchange: 'gate' }),
      c({ key: 'c', exchange: 'bitget' }),
    );
    expect(t.engine.active('fair-price')[0]).toMatchObject({
      importance: 'high',
      importanceReason: 'on 3 exchanges at once',
    });
  });

  it('digest: one silent message per hour on the hour, listing the normal signals; they are never edited', async () => {
    const start = 10 * HOUR + 5 * 60_000; // 10:05
    const t = setup(stage7, start);
    await t.step(0, c({ key: 'k1', asset: 'BTC', title: 'BTC finding' }));
    await t.step(
      10 * 60_000,
      c({ key: 'k1', asset: 'BTC', title: 'BTC finding' }),
      c({ key: 'k2', asset: 'ETH', title: 'ETH finding' }),
    );
    expect(t.notifier.sent).toHaveLength(0);
    expect(t.engine.delivery('fair-price', t.now).digest).toMatchObject({ pending: 2, nextAt: 11 * HOUR });
    await t.step(45 * 60_000 + 1000, c({ key: 'k1', asset: 'BTC', title: 'BTC finding' })); // 11:00:01
    expect(t.notifier.sent).toHaveLength(1);
    const digest = t.notifier.sent[0]!;
    expect(digest.silent).toBe(true);
    expect(digest.html).toContain('digest');
    expect(digest.html).toContain('BTC finding');
    expect(digest.html).toContain('ETH finding');
    expect(digest.html).toContain('not trading recommendations');
    expect([...t.store.rows.values()].every((r) => r.telegram.state === 'digested')).toBe(true);
    // a significant change later edits nothing (there is no message of its own)
    await t.step(2 * 60_000, c({ key: 'k1', asset: 'BTC', title: 'BTC finding', value: -3 }));
    expect(t.notifier.edits).toHaveLength(0);
    // nothing new in the next hour: no digest
    await t.step(HOUR, c({ key: 'k1', asset: 'BTC', title: 'BTC finding' }));
    expect(t.notifier.sent).toHaveLength(1);
  });

  it('daily budget: beyond maxSignalsPerDay normal signals go to the digest, high ones are still sent', async () => {
    const t = setup({ ...stage7, normalDelivery: 'message', maxSignalsPerDay: 2 });
    const assets = ['A', 'B', 'C'];
    await t.step(0, ...assets.map((a) => c({ key: a, asset: a })));
    const states = t.engine
      .active('fair-price')
      .map((s) => s.telegram.state)
      .sort();
    expect(states).toEqual(['digest', 'sent', 'sent']);
    expect(t.notifier.sent.every((m) => m.silent)).toBe(true); // normal messages are silent
    expect(t.engine.delivery('fair-price', t.now).budget).toEqual({ used: 2, limit: 2, hit: true });
    await t.step(
      1000,
      ...assets.map((a) => c({ key: a, asset: a })),
      c({ key: 'D', asset: 'D', strength: 3 }),
    );
    expect(t.notifier.sent).toHaveLength(3);
    expect(t.notifier.sent[2]!.silent).toBe(false);
    // the budget is a rolling 24 h window
    expect(t.engine.delivery('fair-price', t.now + 86_400_000).budget.hit).toBe(false);
  });

  it('escalation: a normal signal that becomes high gets its own message with a notification', async () => {
    const t = setup(stage7);
    await t.step(0, c({ key: 'f', asset: 'SOL' }));
    expect(t.engine.active('fair-price')[0]!.telegram.state).toBe('digest');
    await t.step(60_000, c({ key: 'f', asset: 'SOL', forceHigh: 'settles in 25m on Bybit' }));
    const [s] = t.engine.active('fair-price');
    expect(s).toMatchObject({ importance: 'high', importanceReason: 'settles in 25m on Bybit' });
    expect(s!.telegram.state).toBe('sent');
    expect(t.notifier.sent).toEqual([expect.objectContaining({ silent: false })]);
    expect(t.notifier.sent[0]!.html).toBeDefined();
    // importance never drops, and it is not announced twice
    await t.step(60_000, c({ key: 'f', asset: 'SOL' }));
    await t.step(60_000, c({ key: 'f', asset: 'SOL', forceHigh: 'settles in 5m on Bybit' }));
    expect(t.notifier.sent).toHaveLength(1);
    expect(t.engine.active('fair-price')[0]!.importance).toBe('high');
  });

  it('normalOnly keeps a strong finding at normal importance; forceHigh still wins', async () => {
    const t = setup(stage7);
    await t.step(0, c({ key: 'f', asset: 'SOL', strength: 50, normalOnly: 'in line with funding' }));
    const [s] = t.engine.active('fair-price');
    expect(s).toMatchObject({ importance: 'normal', importanceReason: 'in line with funding' });
    expect(t.notifier.sent).toHaveLength(0);
    await t.step(
      60_000,
      c({
        key: 'f',
        asset: 'SOL',
        strength: 50,
        normalOnly: 'in line with funding',
        forceHigh: 'settles in 5m',
      }),
    );
    expect(t.engine.active('fair-price')[0]!.importance).toBe('high');
  });

  it('restart: signals waiting for the digest are listed in the next digest; the budget is restored', async () => {
    const start = 10 * HOUR + 5 * 60_000;
    const t = setup(stage7, start);
    await t.step(
      0,
      c({ key: 'k1', asset: 'BTC', title: 'BTC finding' }),
      c({ key: 'k2', asset: 'ETH', strength: 3 }),
    );
    const sentAt = t.now;
    t.store.sentSince = async (since: number) =>
      [...t.store.rows.values()]
        .filter((r) => r.telegram.messageId !== null && r.firstSeenAt >= since)
        .map((r) => ({ scanner: r.scanner, at: sentAt }));
    const engine2 = new SignalEngine({ store: t.store, notifier: t.notifier, logger });
    engine2.register(def);
    await engine2.restore(t.now, 30 * 60_000);
    expect(engine2.delivery('fair-price', t.now).budget.used).toBe(1);
    engine2.process(
      'fair-price',
      stage7,
      [c({ key: 'k1', asset: 'BTC', title: 'BTC finding' })],
      t.now + 1000,
    );
    engine2.process(
      'fair-price',
      stage7,
      [c({ key: 'k1', asset: 'BTC', title: 'BTC finding' })],
      11 * HOUR + 1000,
    );
    await engine2.settle();
    const digest = t.notifier.sent.at(-1)!;
    expect(digest.html).toContain('BTC finding');
    expect(digest.silent).toBe(true);
  });

  it('restart after the scope change: old per-exchange signals continue under the asset key, not re-announced', async () => {
    const old = setup({ ...stage7, cooldownScope: 'signal', normalDelivery: 'message', maxSignalsPerDay: 0 });
    await old.step(
      0,
      c({ key: 'bybit:BTCUSDT:LONG', exchange: 'bybit' }),
      c({ key: 'gate:BTC_USDT:LONG', exchange: 'gate' }),
    );
    expect(old.notifier.sent).toHaveLength(2);
    const engine2 = new SignalEngine({ store: old.store, notifier: old.notifier, logger });
    engine2.register(def);
    await engine2.restore(old.now, 30 * 60_000);
    const both = [
      c({ key: 'bybit:BTCUSDT:LONG', exchange: 'bybit' }),
      c({ key: 'gate:BTC_USDT:LONG', exchange: 'gate' }),
    ];
    for (let i = 1; i <= 5; i++) engine2.process('fair-price', stage7, both, old.now + i * 30_000);
    await engine2.settle();
    expect(old.notifier.sent).toHaveLength(2); // nothing announced again
    const keys = engine2.active('fair-price').map((s) => s.key);
    expect(keys).toContain('asset:BTC:LONG');
    // the younger duplicate is no longer seen under its key and resolves
    engine2.process('fair-price', stage7, both, old.now + 10 * 60_000);
    await engine2.settle();
    expect(engine2.active('fair-price').map((s) => s.key)).toEqual(['asset:BTC:LONG']);
    expect(old.notifier.sent).toHaveLength(2);
    expect([...old.store.rows.values()].map((r) => r.key).sort()).toEqual([
      'asset:BTC:LONG',
      'gate:BTC_USDT:LONG',
    ]);
  });

  it('restart: an already announced signal that is now high is edited, not announced again', async () => {
    const old = setup({ ...stage7, normalDelivery: 'message', highStrength: 100 });
    await old.step(0, c({ key: 'k', asset: 'HYPE', strength: 16 }));
    expect(old.notifier.sent).toHaveLength(1);
    const engine2 = new SignalEngine({ store: old.store, notifier: old.notifier, logger });
    engine2.register(def);
    await engine2.restore(old.now, 30 * 60_000);
    engine2.process('fair-price', stage7, [c({ key: 'k', asset: 'HYPE', strength: 16 })], old.now + 1000);
    await engine2.settle();
    expect(engine2.active('fair-price')[0]).toMatchObject({ importance: 'high' });
    expect(old.notifier.sent).toHaveLength(1);
    expect(old.notifier.edits).toHaveLength(1);
  });

  it('escalation of a silent normal message sends one loud message', async () => {
    const t = setup({ ...stage7, normalDelivery: 'message' });
    await t.step(0, c({ key: 'k', asset: 'SOL' }));
    await t.step(1000, c({ key: 'k', asset: 'SOL', strength: 2.5 }));
    expect(t.notifier.sent.map((m) => m.silent)).toEqual([true, false]);
  });

  it('asset scope: a cross-exchange pair that changes venues continues as one signal', async () => {
    const t = setup({ ...stage7, normalDelivery: 'message' });
    const pair = (direction: string) =>
      c({ key: `ALGO:${direction}`, asset: 'ALGO', exchange: null, symbol: null, direction });
    await t.step(0, pair('LONG gate / SHORT bingx'));
    await t.step(30_000, pair('LONG gate / SHORT bitget'));
    await t.step(120_000, pair('LONG gate / SHORT bitget'));
    expect(t.engine.active('fair-price').map((s) => [s.key, s.direction])).toEqual([
      ['asset:ALGO:pair', 'LONG gate / SHORT bitget'],
    ]);
    expect(t.notifier.sent).toHaveLength(1);
  });

  it('calls onOpened once per new signal with its opening data, not on reopen', async () => {
    const opened: { data: unknown; strength: number | null; id: () => string }[] = [];
    const store = new MemoryStore();
    const engine = new SignalEngine({
      store,
      notifier: new FakeNotifier(),
      logger,
      onOpened: (s) => opened.push({ data: s.data, strength: s.strength, id: () => s.id }),
    });
    engine.register(def);
    const s = { ...stage7, cooldownScope: 'signal' as const };
    engine.process('fair-price', s, [c({ value: -1, strength: 1.4 })], 1_000);
    engine.process('fair-price', s, [c({ value: -2, strength: 1.4 })], 2_000);
    await engine.settle();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ data: { v: -1 }, strength: 1.4 });
    expect(opened[0]!.id()).toBe('1'); // filled in once stored
    engine.process('fair-price', s, [], 200_000); // resolves
    engine.process('fair-price', s, [c({ value: -1 })], 300_000); // reopens within cooldown
    expect(opened).toHaveLength(1);
  });

  describe('scope groups (Phase 4 fix: kinds of cross-exchange findings stay apart)', () => {
    const grouped: ScannerDefinition = {
      ...def,
      scopeGroup: (x) => {
        const d = x.data as { kind?: string; side?: string };
        return d.kind && d.side ? `${d.kind}:${d.side}` : null;
      },
    };
    const liq = (kind: string, side: string, direction: string, strength = 2): Candidate =>
      c({
        key: `${kind}:BTC:${side}`,
        exchange: null,
        symbol: null,
        asset: 'BTC',
        direction,
        data: { kind, side },
        strength,
      });
    const make = (store = new MemoryStore()) => {
      const notifier = new FakeNotifier();
      const engine = new SignalEngine({ store, notifier, logger });
      engine.register(grouped);
      return { store, notifier, engine };
    };
    const s = { ...stage7, normalDelivery: 'message' as const };

    it('a cascade and the later "exhausting" are two signals with their own messages', async () => {
      const t = make();
      t.engine.process('fair-price', s, [liq('cascade', 'long', 'DOWN')], 1_000);
      await t.engine.settle();
      t.engine.process('fair-price', s, [liq('exhausting', 'long', 'UP', 1)], 6_000);
      await t.engine.settle();
      expect(
        t.engine
          .active('fair-price')
          .map((x) => [x.key, x.direction])
          .sort(),
      ).toEqual([
        ['asset:BTC:cascade:long', 'DOWN'],
        ['asset:BTC:exhausting:long', 'UP'],
      ]);
      expect(t.notifier.sent).toHaveLength(2);
    });

    it('long and short cascades on one coin stay separate', async () => {
      const t = make();
      t.engine.process(
        'fair-price',
        s,
        [liq('cascade', 'long', 'DOWN'), liq('cascade', 'short', 'UP')],
        1_000,
      );
      await t.engine.settle();
      expect(t.engine.active('fair-price')).toHaveLength(2);
    });

    it('adopts a signal stored under the old pair key instead of announcing it again', async () => {
      const store = new MemoryStore();
      const old = make(store);
      // Before the fix: one pair key per coin.
      old.engine.process(
        'fair-price',
        { ...s, cooldownScope: 'signal' },
        [liq('cascade', 'long', 'DOWN')],
        1_000,
      );
      await old.engine.settle();
      const row = [...store.rows.values()][0]!;
      store.rows.set(row.id, { ...row, key: 'asset:BTC:pair' });
      const t = make(store);
      await t.engine.restore(10_000, 30 * 60_000);
      t.engine.process('fair-price', s, [liq('cascade', 'long', 'DOWN')], 10_000);
      await t.engine.settle();
      expect(t.engine.active('fair-price').map((x) => x.key)).toEqual(['asset:BTC:cascade:long']);
      expect(t.notifier.sent).toHaveLength(0);
    });
  });
});
