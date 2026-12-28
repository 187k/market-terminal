import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { InstrumentInfo } from '@mip/core';
import { toInstrument as binance } from './binance/parse.js';
import { toInstrument as bingx } from './bingx/parse.js';
import { toInstrument as bitget } from './bitget/parse.js';
import { toInstrument as bybit } from './bybit/parse.js';
import { toInstrument as gate } from './gate/parse.js';
import { toInstrument as hyperliquid } from './hyperliquid/parse.js';
import { toInstrument as mexc } from './mexc/parse.js';
import { toInstrument as okx } from './okx/parse.js';

/** First object in a recorded payload that has `key` (and matches `also`). */
function find(o: any, key: string, also: (x: any) => boolean = () => true): any {
  if (o === null || typeof o !== 'object') return null;
  if (!Array.isArray(o) && o[key] !== undefined && also(o)) return o;
  for (const v of Object.values(o)) {
    const r = find(v, key, also);
    if (r) return r;
  }
  return null;
}
const load = (file: string) => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const rules = (i: InstrumentInfo | null) => [i?.qtyStep, i?.minQty, i?.minNotional];

describe('order-size rules from the recorded instrument lists (base units)', () => {
  it('converts contracts to base units on MEXC, Gate and OKX', () => {
    const m = find(load('./mexc/fixtures/rest-detail.json'), 'contractSize');
    expect(rules(mexc(m))).toEqual([m.volUnit * m.contractSize, m.minVol * m.contractSize, null]);
    const g = find(load('./gate/fixtures/rest-contracts.json'), 'quanto_multiplier');
    expect(g.enable_decimal).toBe(false);
    expect(rules(gate(g))).toEqual([Number(g.quanto_multiplier), Number(g.quanto_multiplier), null]);
    const o = find(
      load('./okx/fixtures/rest-instruments.json'),
      'lotSz',
      (x) => x.instId === 'BTC-USDT-SWAP',
    );
    // 0.01 contract × 0.01 BTC.
    expect(rules(okx(o))[0]).toBeCloseTo(0.0001, 12);
  });

  it('leaves the step unknown when Gate allows decimal sizes', () => {
    const g = find(load('./gate/fixtures/rest-contracts.json'), 'quanto_multiplier');
    expect(gate({ ...g, enable_decimal: true }).qtyStep).toBeNull();
  });

  it('reads the published rules of the others', () => {
    const b = find(load('./bybit/fixtures/rest-instruments.json'), 'lotSizeFilter');
    expect(rules(bybit(b))).toEqual([
      Number(b.lotSizeFilter.qtyStep),
      Number(b.lotSizeFilter.minOrderQty),
      Number(b.lotSizeFilter.minNotionalValue),
    ]);
    const n = find(load('./binance/fixtures/rest-exchange-info.json'), 'filters');
    expect(rules(binance(n, undefined, false))).toEqual([0.001, 0.001, 50]);
    const h = find(load('./hyperliquid/fixtures/rest-meta-and-asset-ctxs.json'), 'szDecimals');
    expect(rules(hyperliquid(h))).toEqual([10 ** -h.szDecimals, null, null]);
    const t = find(load('./bitget/fixtures/rest-contracts.json'), 'sizeMultiplier');
    expect(rules(bitget(t))).toEqual([
      Number(t.sizeMultiplier),
      Number(t.minTradeNum),
      Number(t.minTradeUSDT),
    ]);
    const x = find(load('./bingx/fixtures/rest-contracts.json'), 'tradeMinQuantity');
    expect(rules(bingx(x))).toEqual([10 ** -x.quantityPrecision, x.tradeMinQuantity, x.tradeMinUSDT]);
  });
});
