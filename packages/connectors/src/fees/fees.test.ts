import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createLogger } from '@mip/core';
import { bybitSignature, FeeTierFetcher, parseBybitFeeRate, parseHyperliquidUserFees } from './index.js';

const hlFees = JSON.parse(
  readFileSync(new URL('./fixtures/hyperliquid-user-fees.json', import.meta.url), 'utf8'),
);

describe('fee tiers (Stage 7, 2C)', () => {
  it('parses Hyperliquid userFees (recorded, zero address = base schedule)', () => {
    expect(parseHyperliquidUserFees(hlFees)).toEqual({
      taker: Number(hlFees.userCrossRate),
      maker: Number(hlFees.userAddRate),
    });
    expect(parseHyperliquidUserFees({})).toBeNull();
  });

  it('parses the Bybit fee-rate shape documented for /v5/account/fee-rate', () => {
    // Private endpoint: no recorded payload without a key; this is the documented response shape.
    const doc = {
      retCode: 0,
      result: { list: [{ symbol: 'BTCUSDT', takerFeeRate: '0.00055', makerFeeRate: '0.0002' }] },
    };
    expect(parseBybitFeeRate(doc)).toEqual({ taker: 0.00055, maker: 0.0002 });
    expect(parseBybitFeeRate({ result: { list: [{ takerFeeRate: '5' }] } })).toBeNull();
  });

  it('signs Bybit requests as documented: hex HMAC-SHA256 of ts + key + recvWindow + query', () => {
    const sig = bybitSignature('secret', '1700000000000', 'key', '5000', 'category=linear&symbol=BTCUSDT');
    expect(sig).toBe(
      createHmac('sha256', 'secret')
        .update('1700000000000key5000category=linear&symbol=BTCUSDT')
        .digest('hex'),
    );
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
  });

  it('reports why an exchange has no tier, without any request', async () => {
    const f = new FeeTierFetcher({
      credentials: {},
      logger: createLogger({ service: 'test', level: 'silent' }),
    });
    const r = await f.fetchAll(['bybit', 'hyperliquid', 'gate'], 1);
    expect(r.tiers).toEqual({});
    expect(r.missing).toEqual({
      bybit: 'no read-only key configured',
      hyperliquid: 'no wallet address configured (HYPERLIQUID_WALLET_ADDRESS)',
      gate: 'no read-only key configured',
    });
  });
});
