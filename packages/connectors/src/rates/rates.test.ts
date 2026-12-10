import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseUsdcUsdtTicker } from './index.js';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/bybit-spot-usdcusdt.json', import.meta.url), 'utf8'),
) as { result: { list: Record<string, string>[] } };

describe('USDC/USDT rate', () => {
  it('takes the mid of the recorded Bybit spot book', () => {
    const r = parseUsdcUsdtTicker(fixture, 5)!;
    const row = fixture.result.list[0]!;
    expect(r.rate).toBeCloseTo((Number(row.bid1Price) + Number(row.ask1Price)) / 2, 12);
    expect(r).toMatchObject({ ts: 5, source: 'Bybit spot USDCUSDT' });
  });

  it('falls back to the last price and rejects implausible or foreign payloads', () => {
    const row: Record<string, string> = { ...fixture.result.list[0]!, bid1Price: '', ask1Price: '' };
    expect(parseUsdcUsdtTicker({ result: { list: [row] } }, 1)!.rate).toBe(Number(row.lastPrice));
    expect(parseUsdcUsdtTicker({ result: { list: [{ ...row, lastPrice: '1.5' }] } }, 1)).toBeNull();
    expect(parseUsdcUsdtTicker({ result: { list: [{ ...row, symbol: 'BTCUSDT' }] } }, 1)).toBeNull();
    expect(parseUsdcUsdtTicker({}, 1)).toBeNull();
  });
});
