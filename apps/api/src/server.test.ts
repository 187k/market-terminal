import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createLogger,
  parseScannerSettings,
  WS_CLOSE_UNAUTHORIZED,
  type RealtimeServerMessage,
  type SystemStatus,
} from '@mip/core';
import type { AssetSource } from './assets.js';
import { LoginThrottle, SESSION_COOKIE } from './auth.js';
import { buildServer } from './server.js';
import { leadLagResponse } from './lead-lag.js';
import type { LiquidationSource } from './liquidations.js';
import type { MarketSource } from './markets.js';
import type { OverviewSource } from './overview.js';
import type { ScannerSource } from './scanners.js';
import { MemorySessionStore } from './sessions.js';
import type { StatusSource } from './status.js';
import type { TerminalSource } from './terminal.js';

const STATUS: SystemStatus = {
  serverTime: 1,
  processes: [{ name: 'collector', alive: true, pid: 10, version: '0.1.0', startedAt: 1, lastSeenAt: 2 }],
  exchanges: [],
  exchangesUpdatedAt: null,
};

let app: FastifyInstance;
let simEnabled: boolean[] = [];
let health = { db: true, redis: true };

beforeEach(async () => {
  health = { db: true, redis: true };
  const status: StatusSource = {
    systemStatus: async () => STATUS,
    connectionEvents: async (limit) => [
      {
        id: '1',
        at: new Date(0).toISOString(),
        exchange: 'bybit',
        connection: `limit=${limit}`,
        state: 'open',
        reason: null,
      },
    ],
    health: async () => health,
  };
  const markets: MarketSource = {
    markets: async (exchange) => ({ exchange, ts: 1, stale: false, rows: [], capabilities: null }),
    universe: async () => null,
  };
  saved = [];
  const scanners: ScannerSource = {
    scanners: async () => ({ scanners: [], updatedAt: null }),
    signals: async (q) => [{ id: `q:${q.scanner ?? '*'}:${q.status ?? '*'}:${q.limit}` } as never],
    liveSignals: async () => ({ active: [], recent: [], updatedAt: null }),
    getSettings: async (id) => ({
      scanner: id,
      enabled: true,
      settings: {},
      defaults: {},
      schema: {},
      updatedAt: null,
    }),
    putSettings: async (id, body) => {
      const parsed = parseScannerSettings(id, body.settings);
      if (!parsed.ok) return { ok: false, problems: parsed.problems };
      saved.push(parsed.settings);
      return {
        ok: true,
        value: {
          scanner: id,
          enabled: true,
          settings: parsed.settings,
          defaults: {},
          schema: {},
          updatedAt: 1,
        },
      };
    },
  };
  const assets: AssetSource = {
    asset: async (code) => ({ asset: code }) as never,
  };
  const terminal: TerminalSource = {
    live: async (exchange, symbol, interval) => ({ exchange, symbol, interval }) as never,
    candles: async (exchange, symbol, interval, q) => {
      if (symbol === 'UNTRACKED') return null;
      if (symbol === 'BANNED') throw new Error('binance REST requests paused until 2026-11-20T12:00:00.000Z');
      return { exchange, symbol, interval, candles: [], fetchedAt: q.limit * 1000 + (q.before ?? 0) };
    },
  };
  const overview: OverviewSource = {
    overview: async () => ({ source: 'coingecko', coins: [], notes: ['stub'] }) as never,
    perps: async () => ({ assets: [], staleExchanges: ['gate'] }) as never,
  };
  const liquidations: LiquidationSource = {
    overview: async () => ({ totals: {}, notes: ['liq'] }) as never,
    history: async (range, asset) => ({ range, asset, buckets: [] }) as never,
    levels: async (q) => (q.asset === 'NOPE' ? null : ({ query: q } as never)),
  };
  app = await buildServer({
    logger: createLogger({ service: 'test', level: 'silent' }),
    auth: { username: 'admin', password: 'correct horse', ttlSeconds: 3600, cookieSecure: false },
    cookieSecret: 'x'.repeat(32),
    sessions: new MemorySessionStore(),
    status,
    markets,
    scanners,
    assets,
    terminal,
    overview,
    liquidations,
    performance: { performance: async (q) => ({ query: q }) as never },
    sim: {
      overview: async () => ({ variants: [] }) as never,
      live: async (delaySec) => ({ live: delaySec }) as never,
      variant: async (id, delay) => (id === 'B1' ? ({ id, delay } as never) : null),
      trades: async (q) => ({ query: q }) as never,
      trade: async (id) => (id === '7' ? ({ id } as never) : null),
      setEnabled: async (id, enabled) => {
        if (id !== 'B1') return false;
        simEnabled.push(enabled);
        return true;
      },
    },
    terminalContext: {
      context: async (req) => (req.symbol === 'UNTRACKED' ? null : ({ request: req } as never)),
    },
    alerts: {
      list: async () => ({ alerts: [], limit: 200, ts: 1 }),
      create: async (body) =>
        (body as { price?: unknown }).price === 1
          ? { ok: true, value: { id: '7' } as never }
          : { ok: false, status: 400, message: 'price must be a positive number' },
      remove: async (id) => id === '7',
      check: async () => [],
    },
    notifications: { notifications: async () => ({ items: [], windowHours: 24, limit: 100, ts: 1 }) },
    leadLag: {
      stats: async (hours) =>
        leadLagResponse(
          [
            {
              assetId: 'btc',
              asset: 'BTC',
              venues: [
                { exchange: 'binance', crossAt: 1_000, notMovedAt: 900 },
                { exchange: 'gate', crossAt: 1_400, notMovedAt: 1_300 },
              ],
            },
          ],
          hours,
          1,
        ),
    },
  });
});

let saved: Record<string, unknown>[] = [];

afterEach(async () => {
  await app.close();
});

async function login(password = 'correct horse') {
  return app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password } });
}

function sessionCookie(res: Awaited<ReturnType<typeof login>>): string {
  const c = res.cookies.find((x) => x.name === SESSION_COOKIE);
  if (!c) throw new Error('no session cookie');
  return `${c.name}=${c.value}`;
}

describe('API', () => {
  it('serves a public health check', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', db: true, redis: true });
  });

  it('reports 503 when a dependency is down', async () => {
    health = { db: false, redis: true };
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ status: 'degraded', db: false });
  });

  it('serves the home page overview and perps summary to a logged-in user only', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/overview' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/overview/perps' })).statusCode).toBe(401);
    const cookie = sessionCookie(await login());
    const overview = await app.inject({ method: 'GET', url: '/api/overview', headers: { cookie } });
    expect(overview.statusCode).toBe(200);
    expect(overview.json()).toEqual({ source: 'coingecko', coins: [], notes: ['stub'] });
    const perps = await app.inject({ method: 'GET', url: '/api/overview/perps', headers: { cookie } });
    expect(perps.json()).toEqual({ assets: [], staleExchanges: ['gate'] });
  });

  it('serves lead-lag statistics with a clamped period (Stage 7, Phase 4.4)', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/lead-lag' })).statusCode).toBe(401);
    const cookie = sessionCookie(await login());
    const get = (url: string) => app.inject({ method: 'GET', url, headers: { cookie } });
    const res = (await get('/api/lead-lag')).json();
    expect(res).toMatchObject({ hours: 24, moves: 1, assets: [{ asset: 'BTC', moves: 1 }] });
    expect(res.assets[0]).toMatchObject({ clear: 1, unclear: 0, solo: 0 });
    expect(res.assets[0].venues[0]).toMatchObject({ exchange: 'binance', led: 1 });
    expect(res.assets[0].venues[1]).toMatchObject({ exchange: 'gate', behind: 1, medianDelayMs: 300 });
    expect((await get('/api/lead-lag?hours=99999')).json().hours).toBe(720);
    expect((await get('/api/lead-lag?hours=abc')).statusCode).toBe(400);
  });

  it('serves liquidations to a logged-in user only, with validated queries', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/liquidations' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/liquidations/levels?asset=BTC' })).statusCode).toBe(
      401,
    );
    const cookie = sessionCookie(await login());
    const get = (url: string) => app.inject({ method: 'GET', url, headers: { cookie } });
    expect((await get('/api/liquidations')).json()).toEqual({ totals: {}, notes: ['liq'] });
    expect((await get('/api/liquidations/history')).json()).toEqual({
      range: '24h',
      asset: null,
      buckets: [],
    });
    expect((await get('/api/liquidations/history?range=7d&asset=ETH')).json()).toMatchObject({
      range: '7d',
      asset: 'ETH',
    });
    expect((await get('/api/liquidations/history?range=2y')).statusCode).toBe(400);
    expect((await get('/api/liquidations/levels?asset=BTC&exchanges=gate,bybit,gate')).json()).toEqual({
      query: { asset: 'BTC', range: '24h', preset: 'mixed', exchanges: ['bybit', 'gate'] },
    });
    const bad = await get('/api/liquidations/levels?asset=BTC&range=1y&preset=wild&exchanges=kraken');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().problems).toHaveLength(3);
    expect((await get('/api/liquidations/levels')).statusCode).toBe(400);
    expect((await get('/api/liquidations/levels?asset=NOPE')).statusCode).toBe(404);
  });

  it('serves market data per exchange and rejects unknown exchanges', async () => {
    const cookie = sessionCookie(await login());
    const ok = await app.inject({ method: 'GET', url: '/api/markets/bybit', headers: { cookie } });
    expect(ok.json()).toMatchObject({ exchange: 'bybit', rows: [] });
    const bad = await app.inject({ method: 'GET', url: '/api/markets/kraken', headers: { cookie } });
    expect(bad.statusCode).toBe(400);
    const uni = await app.inject({ method: 'GET', url: '/api/universe', headers: { cookie } });
    expect(uni.json()).toEqual({ universe: null });
  });

  it('serves performance with validated, clamped parameters', async () => {
    const cookie = sessionCookie(await login());
    const get = (q: string) =>
      app.inject({ method: 'GET', url: `/api/performance?${q}`, headers: { cookie } });
    const ok = await get('scanner=spread&groupBy=exchange&exchange=gate&asset=BTC&from=1&to=1000000');
    expect(ok.statusCode).toBe(200);
    const q = ok.json().query;
    expect(q).toMatchObject({
      scanner: 'spread',
      groupBy: 'exchange',
      exchange: 'gate',
      asset: 'BTC',
      to: 1_000_000,
    });
    expect(q.from).toBe(1); // within 90 days of `to`
    const now = Date.now();
    const def = (await get('scanner=twap')).json().query;
    expect(def.groupBy).toBe('none');
    expect(def.to - def.from).toBe(7 * 86_400_000);
    expect(def.to).toBeLessThanOrEqual(Date.now());
    expect(def.to).toBeGreaterThanOrEqual(now);
    const wide = (await get(`scanner=twap&from=1&to=${now}`)).json().query;
    expect(wide.to - wide.from).toBe(90 * 86_400_000);
    for (const bad of [
      '',
      'scanner=nope',
      'scanner=twap&groupBy=wallet',
      'scanner=twap&exchange=kraken',
      'scanner=twap&asset=b%20c',
    ])
      expect((await get(bad)).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/performance?scanner=twap' })).statusCode).toBe(401);
  });

  it('serves signals with validated filters', async () => {
    const cookie = sessionCookie(await login());
    const ok = await app.inject({
      method: 'GET',
      url: '/api/signals?scanner=fair-price&status=active&limit=9999',
      headers: { cookie },
    });
    expect(ok.json()).toEqual({ signals: [{ id: 'q:fair-price:active:500' }] });
    expect(
      (await app.inject({ method: 'GET', url: '/api/signals?scanner=nope', headers: { cookie } })).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: 'GET', url: '/api/signals?status=open', headers: { cookie } })).statusCode,
    ).toBe(400);
    for (const q of ['asset=BTC', 'exchange=gate'])
      expect(
        (await app.inject({ method: 'GET', url: `/api/signals?${q}`, headers: { cookie } })).statusCode,
      ).toBe(200);
    for (const q of ['asset=%3Cscript%3E', 'exchange=kraken'])
      expect(
        (await app.inject({ method: 'GET', url: `/api/signals?${q}`, headers: { cookie } })).statusCode,
      ).toBe(400);
    const live = await app.inject({ method: 'GET', url: '/api/signals/live', headers: { cookie } });
    expect(live.json()).toEqual({ active: [], recent: [], updatedAt: null });
  });

  it('serves coin details for valid asset codes only', async () => {
    const cookie = sessionCookie(await login());
    const ok = await app.inject({ method: 'GET', url: '/api/assets/1000PEPE', headers: { cookie } });
    expect(ok.json()).toEqual({ asset: '1000PEPE' });
    const bad = await app.inject({ method: 'GET', url: '/api/assets/a%20b', headers: { cookie } });
    expect(bad.statusCode).toBe(400);
  });

  it('serves the terminal for valid exchanges, symbols and intervals only', async () => {
    const cookie = sessionCookie(await login());
    const get = (url: string) => app.inject({ method: 'GET', url, headers: { cookie } });
    expect((await get('/api/terminal/bybit/BTCUSDT?interval=1h')).json()).toEqual({
      exchange: 'bybit',
      symbol: 'BTCUSDT',
      interval: '1h',
    });
    expect((await get('/api/terminal/gate/BTC_USDT')).json()).toMatchObject({ interval: '5m' });
    expect((await get('/api/terminal/kraken/BTCUSDT')).statusCode).toBe(400);
    expect((await get('/api/terminal/bybit/BTC%20USDT')).statusCode).toBe(400);
    expect((await get('/api/terminal/bybit/BTCUSDT?interval=2m')).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/terminal/bybit/BTCUSDT' })).statusCode).toBe(401);
  });

  it('serves older candles with a clamped page size, 404 for untracked and 502 for exchange errors', async () => {
    const cookie = sessionCookie(await login());
    const get = (url: string) => app.inject({ method: 'GET', url, headers: { cookie } });
    const page = await get('/api/terminal/bybit/BTCUSDT/candles?interval=1d&limit=9999&before=5');
    expect(page.json()).toEqual({
      exchange: 'bybit',
      symbol: 'BTCUSDT',
      interval: '1d',
      candles: [],
      fetchedAt: 300_005,
    });
    expect((await get('/api/terminal/bybit/UNTRACKED/candles')).statusCode).toBe(404);
    const banned = await get('/api/terminal/binance/BANNED/candles');
    expect(banned.statusCode).toBe(502);
    expect(banned.json()).toMatchObject({
      error: 'upstream_error',
      message: expect.stringMatching(/paused/),
    });
  });

  it('validates scanner settings before saving them', async () => {
    const cookie = sessionCookie(await login());
    const bad = await app.inject({
      method: 'PUT',
      url: '/api/scanners/fair-price/settings',
      headers: { cookie },
      payload: { settings: { minDeviationPct: -1, exchanges: ['kraken'] } },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().problems).toHaveLength(2);
    expect(saved).toHaveLength(0);
    const good = await app.inject({
      method: 'PUT',
      url: '/api/scanners/fair-price/settings',
      headers: { cookie },
      payload: { settings: { minDeviationPct: 0.8 } },
    });
    expect(good.statusCode).toBe(200);
    expect(good.json().settings).toMatchObject({ minDeviationPct: 0.8, requireExecutable: true });
    expect(
      (await app.inject({ method: 'GET', url: '/api/scanners/nope/settings', headers: { cookie } }))
        .statusCode,
    ).toBe(404);
  });

  it('protects system routes', async () => {
    for (const url of [
      '/api/system/status',
      '/api/system/events',
      '/api/auth/me',
      '/api/markets/bybit',
      '/api/universe',
      '/api/signals/live',
      '/api/assets/BTC',
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(401);
      expect(res.json()).toMatchObject({ error: 'unauthorized' });
    }
  });

  it('rejects wrong credentials', async () => {
    const res = await login('wrong');
    expect(res.statusCode).toBe(401);
    expect(res.cookies).toHaveLength(0);
  });

  it('validates the login body', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin' } });
    expect(res.statusCode).toBe(400);
  });

  it('logs in with an httpOnly signed cookie, serves protected data, and logs out', async () => {
    const res = await login();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ username: 'admin' });
    const raw = res.cookies.find((c) => c.name === SESSION_COOKIE)!;
    expect(raw.httpOnly).toBe(true);
    expect(raw.sameSite).toBe('Lax');
    const cookie = sessionCookie(res);

    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me.json()).toEqual({ username: 'admin' });

    const status = await app.inject({ method: 'GET', url: '/api/system/status', headers: { cookie } });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual(STATUS);

    const events = await app.inject({
      method: 'GET',
      url: '/api/system/events?limit=9999',
      headers: { cookie },
    });
    expect(events.json()[0].connection).toBe('limit=500');

    const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    expect(out.statusCode).toBe(204);
    const after = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(after.statusCode).toBe(401);
  });

  it('ignores tampered session cookies', async () => {
    const res = await login();
    const cookie = sessionCookie(res).replace(/.$/, (c) => (c === 'a' ? 'b' : 'a'));
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(401);
  });

  it('throttles repeated failed logins', async () => {
    for (let i = 0; i < 10; i++) expect((await login('nope')).statusCode).toBe(401);
    expect((await login()).statusCode).toBe(429);
  });

  it('returns JSON 404s', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: 'not_found' });
  });
});

/** Opens `/ws` in-process and records every message and the close code. */
describe('chart context, alerts and notifications', () => {
  const ctx = '/api/terminal/bybit/BTCUSDT/context?interval=1h&from=0&to=3600000&origin=0';

  it('requires a session', async () => {
    for (const [method, url] of [
      ['GET', ctx],
      ['GET', '/api/notifications'],
      ['GET', '/api/alerts'],
      ['POST', '/api/alerts'],
      ['DELETE', '/api/alerts/7'],
    ] as const)
      expect((await app.inject({ method, url })).statusCode).toBe(401);
  });

  it('validates the chart-context request', async () => {
    const cookie = sessionCookie(await login());
    const get = (url: string) => app.inject({ method: 'GET', url, headers: { cookie } });
    expect((await get(`${ctx}&scope=all`)).json()).toEqual({
      request: {
        exchange: 'bybit',
        symbol: 'BTCUSDT',
        interval: '1h',
        scope: 'all',
        from: 0,
        to: 3_600_000,
        origin: 0,
      },
    });
    expect((await get(`${ctx}&scope=world`)).statusCode).toBe(400);
    expect(
      (await get('/api/terminal/bybit/BTCUSDT/context?interval=1h&from=5&to=1&origin=0')).statusCode,
    ).toBe(400);
    // 1 m candles over 30 days is far more than one request may cover.
    expect(
      (await get(`/api/terminal/bybit/BTCUSDT/context?interval=1m&from=0&to=${30 * 86_400_000}&origin=0`))
        .statusCode,
    ).toBe(400);
    expect((await get('/api/terminal/bybit/BTCUSDT/context?interval=1h')).statusCode).toBe(400);
    expect(
      (await get('/api/terminal/bybit/UNTRACKED/context?interval=1h&from=0&to=3600000&origin=0')).statusCode,
    ).toBe(404);
  });

  it('creates, lists and deletes alerts', async () => {
    const cookie = sessionCookie(await login());
    const send = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
      app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
    expect((await send('GET', '/api/alerts')).json()).toMatchObject({ alerts: [], limit: 200 });
    const created = await send('POST', '/api/alerts', { price: 1 });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual({ id: '7' });
    const bad = await send('POST', '/api/alerts', { price: -1 });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: 'bad_request', message: 'price must be a positive number' });
    expect((await send('DELETE', '/api/alerts/7')).statusCode).toBe(204);
    expect((await send('DELETE', '/api/alerts/8')).statusCode).toBe(404);
    expect((await send('GET', '/api/notifications')).json()).toMatchObject({ items: [], windowHours: 24 });
  });
});

async function openWs(headers: Record<string, string>) {
  await app.ready();
  const messages: RealtimeServerMessage[] = [];
  let closed: number | null = null;
  // Listeners go on before the socket opens: the server greets immediately.
  const ws: WebSocket = await app.injectWS(
    '/ws',
    { headers },
    {
      onInit(socket) {
        socket.on('message', (raw) => messages.push(JSON.parse(String(raw)) as RealtimeServerMessage));
        socket.on('close', (code) => (closed = code));
      },
    },
  );
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(check()).toBe(true);
  };
  return { ws, messages, closed: () => closed, until };
}

describe('realtime /ws', () => {
  it('closes with 4401 without a session', async () => {
    const c = await openWs({});
    await c.until(() => c.closed() !== null);
    expect(c.closed()).toBe(WS_CLOSE_UNAUTHORIZED);
  });

  it('rejects a browser Origin from another host', async () => {
    const cookie = sessionCookie(await login());
    const c = await openWs({ cookie, origin: 'https://evil.example', host: 'localhost:8080' });
    await c.until(() => c.closed() !== null);
    expect(c.closed()).toBe(4403);
  });

  it('pushes subscribed topics and reports unknown ones', async () => {
    const cookie = sessionCookie(await login());
    const c = await openWs({ cookie, origin: 'http://localhost:5173', host: 'localhost:5173' });
    await c.until(() => c.messages.some((m) => m.type === 'hello'));
    c.ws.send(
      JSON.stringify({
        type: 'subscribe',
        topics: [
          'status',
          'markets:kraken',
          'asset:BTC',
          'terminal:bybit:BTCUSDT:1m',
          'terminal:bybit:X:2m',
          'overview',
          'perps',
        ],
      }),
    );
    await c.until(() => c.messages.filter((m) => m.type !== 'hello').length >= 7);
    expect(c.messages).toContainEqual({
      type: 'data',
      topic: 'overview',
      data: { source: 'coingecko', coins: [], notes: ['stub'] },
    });
    expect(c.messages).toContainEqual({
      type: 'data',
      topic: 'perps',
      data: { assets: [], staleExchanges: ['gate'] },
    });
    expect(c.messages).toContainEqual({
      type: 'data',
      topic: 'terminal:bybit:BTCUSDT:1m',
      data: { exchange: 'bybit', symbol: 'BTCUSDT', interval: '1m' },
    });
    expect(c.messages).toContainEqual({
      type: 'error',
      topic: 'terminal:bybit:X:2m',
      message: 'Unknown topic: terminal:bybit:X:2m',
    });
    expect(c.messages).toContainEqual({ type: 'data', topic: 'status', data: STATUS });
    expect(c.messages).toContainEqual({ type: 'data', topic: 'asset:BTC', data: { asset: 'BTC' } });
    expect(c.messages).toContainEqual({
      type: 'error',
      topic: 'markets:kraken',
      message: 'Unknown topic: markets:kraken',
    });
    c.ws.send('not json');
    await c.until(() => c.messages.some((m) => m.type === 'error' && m.topic === null));
    c.ws.terminate();
  });
});

describe('LoginThrottle', () => {
  it('forgets failures after the window', () => {
    const t = new LoginThrottle(2, 1_000);
    t.fail('ip', 0);
    t.fail('ip', 10);
    expect(t.blocked('ip', 20)).toBe(true);
    expect(t.blocked('ip', 1_011)).toBe(false);
  });
});

describe('demo trading routes', () => {
  const get = async (url: string) => app.inject({ url, cookies: await cookies() });
  const cookies = async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: 'correct horse' },
    });
    const c = res.cookies.find((x) => x.name === SESSION_COOKIE)!;
    return { [SESSION_COOKIE]: c.value };
  };

  it('needs a session', async () => {
    for (const url of [
      '/api/sim/overview',
      '/api/sim/live',
      '/api/sim/variants/B1',
      '/api/sim/trades',
      '/api/sim/trades/7',
    ])
      expect((await app.inject({ url })).statusCode, url).toBe(401);
    const put = await app.inject({
      method: 'PUT',
      url: '/api/sim/variants/B1/enabled',
      payload: { enabled: false },
    });
    expect(put.statusCode).toBe(401);
  });

  it('serves variants and trades, main delay by default, with validated queries', async () => {
    expect((await get('/api/sim/variants/B1')).json()).toEqual({ id: 'B1', delay: 30 });
    expect((await get('/api/sim/variants/B1?delay=300')).json()).toEqual({ id: 'B1', delay: 300 });
    expect((await get('/api/sim/variants/B1?delay=7')).statusCode).toBe(400);
    expect((await get('/api/sim/live')).json()).toEqual({ live: 30 });
    expect((await get('/api/sim/live?delay=0')).json()).toEqual({ live: 0 });
    expect((await get('/api/sim/live?delay=')).statusCode).toBe(400);
    expect((await get('/api/sim/live?delay=31')).statusCode).toBe(400);
    expect((await get('/api/sim/variants/B9')).statusCode).toBe(404);
    expect((await get('/api/sim/trades?variant=B1&delay=0&status=open&limit=999&before=12')).json()).toEqual({
      query: { limit: 200, variant: 'B1', delaySec: 0, status: 'open', before: '12' },
    });
    expect((await get('/api/sim/trades?status=x')).statusCode).toBe(400);
    expect((await get('/api/sim/trades?before=1;drop')).statusCode).toBe(400);
    expect((await get('/api/sim/trades/7')).statusCode).toBe(200);
    expect((await get('/api/sim/trades/8')).statusCode).toBe(404);
  });

  it('can start and stop a variant, and change nothing else', async () => {
    simEnabled = [];
    const put = async (id: string, payload: object) =>
      app.inject({
        method: 'PUT',
        url: `/api/sim/variants/${id}/enabled`,
        payload,
        cookies: await cookies(),
      });
    expect((await put('B1', { enabled: false, params: { x: 1 } })).json()).toEqual({
      id: 'B1',
      enabled: false,
    });
    expect(simEnabled).toEqual([false]);
    expect((await put('B1', { enabled: 'no' })).statusCode).toBe(400);
    expect((await put('B9', { enabled: true })).statusCode).toBe(404);
  });
});
