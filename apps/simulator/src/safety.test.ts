import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { simulatorEnvSchema } from '@mip/core';
import { assertPublicBookRequest, guardedFetch } from './books.js';

const root = new URL('../../../', import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), 'utf8');
const sources = readdirSync(new URL('.', import.meta.url), { recursive: true, encoding: 'utf8' })
  .map((f) => f.replaceAll('\\', '/'))
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .map((f) => ({ file: f, text: readFileSync(new URL(f, import.meta.url), 'utf8') }));

/** Trading, account and signing endpoints or tools of any exchange. */
const FORBIDDEN =
  /createHmac|createSign|api[_-]?key|api[_-]?secret|passphrase|X-BAPI|X-MBX-APIKEY|OK-ACCESS|beforeSend|FeeTierFetcher|\/orders?(?![_-]?book)\b|\/order\/|batchOrder|\/trade\/|\/position|\/account|\/leverage|\/margin|withdraw|\/transfer|"type"\s*:\s*"order"|\/exchange\b/i;

describe('the simulator cannot trade', () => {
  it('contains no private or trading endpoint and no request signing', () => {
    expect(sources.length).toBeGreaterThan(15);
    for (const s of sources) expect(s.text.match(FORBIDDEN)?.[0] ?? null, s.file).toBeNull();
  });

  it('the check itself recognises such code', () => {
    for (const bad of [
      "post('/v5/order/create')",
      "'/fapi/v1/order'",
      'env.BYBIT_API_KEY',
      "'/api/v5/trade/order'",
      "createHmac('sha256', s)",
      "'/api/v2/mix/order/place-order'",
      "'/v5/account/fee-rate'",
      'https://api.hyperliquid.xyz/exchange',
    ])
      expect(FORBIDDEN.test(bad), bad).toBe(true);
    expect(FORBIDDEN.test('/api/v4/futures/usdt/order_book /v5/market/orderbook')).toBe(false);
  });

  it('takes nothing but the order-book fetcher and the ban helper from the connectors', () => {
    const allowed = new Set(['DepthFetcher', 'pauseSharedLimiter', 'OrderBook']);
    for (const s of sources)
      for (const m of s.text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'@mip\/connectors'/g))
        for (const name of m[1]!
          .split(',')
          .map((n) => n.replace(/\btype\b/, '').trim())
          .filter(Boolean))
          expect(allowed.has(name), `${s.file}: ${name}`).toBe(true);
  });

  it('refuses every address except the public order books', async () => {
    const calls: string[] = [];
    const f = guardedFetch(
      undefined,
      (async (u: URL) => (calls.push(String(u)), new Response('{}'))) as unknown as typeof fetch,
    );
    await f(new URL('https://api.bybit.com/v5/market/orderbook?symbol=BTCUSDT'));
    // Spot: Bybit on the same path, Binance on its spot host.
    await f(new URL('https://api.bybit.com/v5/market/orderbook?category=spot&symbol=BTCUSDT'));
    await f(new URL('https://api.binance.com/api/v3/depth?symbol=BTCUSDT'));
    await f(new URL('https://api.hyperliquid.xyz/info'), {
      method: 'POST',
      body: '{"type":"l2Book","coin":"BTC"}',
    });
    expect(calls).toHaveLength(4);
    const refused: [string, RequestInit?][] = [
      ['https://api.bybit.com/v5/order/create', { method: 'POST', body: '{}' }],
      ['https://api.bybit.com/v5/market/orderbook', { method: 'POST', body: '{}' }],
      ['http://api.bybit.com/v5/market/orderbook'],
      ['https://api.hyperliquid.xyz/exchange', { method: 'POST', body: '{"type":"l2Book"}' }],
      ['https://api.hyperliquid.xyz/info', { method: 'POST', body: '{"type":"clearinghouseState"}' }],
      ['https://api.hyperliquid.xyz/info', { method: 'POST', body: 'x' }],
      ['https://fapi.binance.com/fapi/v1/depth/../order'],
      ['https://example.com/fapi/v1/depth'],
      ['https://api.binance.com/api/v3/order'],
      ['https://api.binance.com/api/v3/order/test', { method: 'POST' }],
      ['https://api.binance.com/api/v3/account'],
      ['https://api.binance.com/fapi/v1/depth'],
    ];
    for (const [url, init] of refused) await expect(f(new URL(url), init), url).rejects.toThrow(/refused/);
    expect(calls).toHaveLength(4);
  });

  it('accepts the configured MEXC host only for the MEXC address', () => {
    const url = (u: string) => new URL(u);
    expect(() =>
      assertPublicBookRequest(
        url('https://mexc.example/api/v1/contract/depth/BTC_USDT'),
        'GET',
        undefined,
        'mexc.example',
      ),
    ).not.toThrow();
    expect(() =>
      assertPublicBookRequest(url('https://mexc.example/fapi/v1/depth'), 'GET', undefined, 'mexc.example'),
    ).toThrow();
  });

  it('gets no exchange keys: neither in its settings nor from Compose', () => {
    const names = Object.keys(simulatorEnvSchema.shape);
    expect(names.filter((n) => /KEY|SECRET|PASSPHRASE|WALLET/.test(n))).toEqual([]);
    for (const file of ['docker-compose.yml', 'docker-compose.prod.yml']) {
      const block = /^ {2}simulator:\n((?: {4}.*\n|\n)+)/m.exec(read(file))?.[1];
      expect(block, file).toBeTruthy();
      // `<<: *app` would load the whole .env, keys included.
      expect(block).not.toMatch(/env_file|<<: \*app|_API_|SECRET|PASSPHRASE|WALLET/);
    }
  });
});
