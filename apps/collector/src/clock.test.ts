import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createLogger } from '@mip/core';
import type { RestClient } from '@mip/connectors';
import { ClockProbe } from './clock.js';

// The recorded Bybit /v5/market/time response from the connector fixtures.
const timeFx = JSON.parse(
  readFileSync(
    new URL('../../../packages/connectors/src/clock/fixtures/rest-bybit-time.json', import.meta.url),
    'utf8',
  ),
);

describe('ClockProbe', () => {
  const logger = createLogger({ service: 'test', level: 'silent' });
  const fakeClient = (
    opts: { pausedUntil?: number | null; body?: unknown; fail?: string },
    onGet: () => void,
  ) =>
    ({
      health: () => ({ pausedUntil: opts.pausedUntil ?? null }),
      get: async () => {
        onGet();
        if (opts.fail) throw new Error(opts.fail);
        return opts.body;
      },
    }) as unknown as RestClient;

  it('reports the offset of the shortest round trip', async () => {
    let now = 0;
    const server = Number(timeFx.result.timeMicro) / 1000;
    // Local clock 250 ms behind; the request takes 40 ms.
    now = server - 250 - 20;
    const client = fakeClient({ body: timeFx }, () => (now += 40));
    const probe = new ClockProbe(logger, { client, now: () => now });
    await probe.probe();
    expect(probe.health()).toEqual({
      reference: 'bybit',
      offsetMs: 250,
      rttMs: 40,
      measuredAt: now,
      error: null,
    });
  });

  it('sends nothing while Bybit REST is paused and records why', async () => {
    let calls = 0;
    const probe = new ClockProbe(logger, {
      client: fakeClient({ pausedUntil: 2_000_000_000_000 }, () => calls++),
    });
    await probe.probe();
    expect(calls).toBe(0);
    expect(probe.health()).toMatchObject({ offsetMs: null, error: expect.stringMatching(/paused/) });
  });

  it('keeps the error of a failed request', async () => {
    const probe = new ClockProbe(logger, { client: fakeClient({ fail: 'timeout' }, () => undefined) });
    await probe.probe();
    expect(probe.health()).toMatchObject({ offsetMs: null, error: 'timeout' });
  });
});
