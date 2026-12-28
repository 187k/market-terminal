import { describe, expect, it } from 'vitest';
import { createLogger, type SimVariantDto } from '@mip/core';
import { DailyReport, formatDailyReport, telegramSender, type DayFigures } from './daily-report.js';

const DAY = 86_400_000;
const D0 = Date.UTC(2027, 0, 5);
const variant = (id: string, verdict: SimVariantDto['verdict'] = 'insufficient_data') =>
  ({ id, name: 'A & B', verdict, enabled: true }) as SimVariantDto;
const figures: DayFigures = {
  closed: [{ variantId: 'B1', trades: 3, net: -4.5 }],
  open: 2,
  failed: 1,
  runningPct: 80,
  assumedFees: 3,
};

describe('formatDailyReport', () => {
  it('names the money virtual, the day, the changes and the problems', () => {
    const t = formatDailyReport('2027-01-04', [variant('B1', 'failed')], figures, {
      B1: 'insufficient_data',
    });
    expect(t).toMatch(/Virtual money/);
    expect(t).toMatch(/B1 A &amp; B: 3 trades, −\$4\.50/);
    expect(t).toMatch(/not enough data → <b>failed/);
    expect(t).toMatch(/Advantage not proven/);
    expect(t).toMatch(/ran 80 % of the day/);
    expect(t).toMatch(/1 trades ended without a result/);
  });
  it('stays under the length limit', () => {
    const closed = Array.from({ length: 300 }, (_, i) => ({ variantId: `V${i}`, trades: 1, net: 1 }));
    expect(formatDailyReport('d', [], { ...figures, closed }, {}).length).toBeLessThan(4_000);
  });
});

describe('DailyReport', () => {
  const setup = (day: string | null) => {
    const state = new Map<string, string>(day ? [['daily-report-day', day]] : []);
    const sent: string[] = [];
    let fail = false;
    const report = new DailyReport({
      state: { getState: async (k) => state.get(k) ?? null, setState: async (k, v) => void state.set(k, v) },
      variants: async () => [variant('B1')],
      figures: async () => figures,
      send: async (html) => {
        if (fail) throw new Error('down');
        sent.push(html);
      },
      logger: createLogger({ service: 'test', level: 'silent' }),
    });
    return { report, sent, state, setFail: (v: boolean) => (fail = v) };
  };

  it('sends each finished day once, just after midnight', async () => {
    const t = setup('2027-01-03');
    await t.report.tick(D0 + 4 * 60_000);
    expect(t.sent).toHaveLength(0);
    await t.report.tick(D0 + 6 * 60_000);
    await t.report.tick(D0 + 8 * 60_000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatch(/2027-01-04 UTC/);
    // The PC slept for two days: only the last finished day is reported.
    await t.report.tick(D0 + 2 * DAY + 9 * 3_600_000);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]).toMatch(/2027-01-06 UTC/);
  });
  it('stays silent on the very first run and retries a failed send', async () => {
    const first = setup(null);
    await first.report.tick(D0 + 6 * 60_000);
    expect(first.sent).toHaveLength(0);
    expect(first.state.get('daily-report-day')).toBe('2027-01-04');
    const t = setup('2027-01-03');
    t.setFail(true);
    await t.report.tick(D0 + 6 * 60_000);
    t.setFail(false);
    await t.report.tick(D0 + 8 * 60_000);
    expect(t.sent).toHaveLength(0);
    await t.report.tick(D0 + 17 * 60_000);
    expect(t.sent).toHaveLength(1);
  });
});

describe('telegramSender', () => {
  it('sends silently to the topic and never shows the token in an error', async () => {
    let body: Record<string, unknown> = {};
    const ok = telegramSender(
      'SECRET',
      '-1',
      7,
      (async (_u: string, i: RequestInit) => (
        (body = JSON.parse(String(i.body))),
        new Response('{}')
      )) as never,
    );
    await ok('x');
    expect(body).toMatchObject({ disable_notification: true, message_thread_id: 7, chat_id: '-1' });
    const down = telegramSender('SECRET', '-1', 7, (async (u: string) => {
      throw new Error(`fetch failed ${u}`);
    }) as never);
    await expect(down('x')).rejects.toThrow(/^Telegram not reachable \(Error\)$/);
    const bad = telegramSender(
      'SECRET',
      '-1',
      7,
      (async () => new Response('{"description":"chat not found"}', { status: 400 })) as never,
    );
    await expect(bad('x')).rejects.toThrow('Telegram answered 400: chat not found');
  });
});
