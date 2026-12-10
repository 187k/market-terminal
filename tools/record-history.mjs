#!/usr/bin/env node
// Records real history responses as test fixtures for packages/connectors/src/history/:
// open-interest history and mark-price candles (Bybit, Binance, Gate; ETH perpetual, 5-minute
// steps) and settled funding rates (every exchange, ETH perpetual).
//
//   node tools/record-history.mjs [exchange ...]
//
// Public endpoints only, at most three requests per exchange. Do not run it while an exchange
// has banned this IP (check `mip:pause:<exchange>` in Redis first): requests during a ban extend it.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'packages/connectors/src/history/fixtures');
const now = Date.now();
const day = 86_400_000;

const REQUESTS = {
  bybit: {
    oi: 'https://api.bybit.com/v5/market/open-interest?category=linear&symbol=ETHUSDT&intervalTime=5min&limit=12',
    mark: 'https://api.bybit.com/v5/market/mark-price-kline?category=linear&symbol=ETHUSDT&interval=5&limit=12',
    funding: 'https://api.bybit.com/v5/market/funding/history?category=linear&symbol=ETHUSDT&limit=10',
  },
  binance: {
    oi: 'https://fapi.binance.com/futures/data/openInterestHist?symbol=ETHUSDT&period=5m&limit=12',
    mark: 'https://fapi.binance.com/fapi/v1/markPriceKlines?symbol=ETHUSDT&interval=5m&limit=12',
    funding: 'https://fapi.binance.com/fapi/v1/fundingRate?symbol=ETHUSDT&limit=10',
  },
  mexc: {
    funding:
      'https://api.mexc.com/api/v1/contract/funding_rate/history?symbol=ETH_USDT&page_num=1&page_size=10',
  },
  hyperliquid: {
    funding: {
      url: 'https://api.hyperliquid.xyz/info',
      body: { type: 'fundingHistory', coin: 'ETH', startTime: now - 10 * 3_600_000 },
    },
  },
  bitget: {
    funding:
      'https://api.bitget.com/api/v2/mix/market/history-fund-rate?symbol=ETHUSDT&productType=usdt-futures&pageSize=10&pageNo=1',
  },
  bingx: {
    funding: `https://open-api.bingx.com/openApi/swap/v2/quote/fundingRate?symbol=ETH-USDT&startTime=${now - 3 * day}&endTime=${now}&limit=10`,
  },
  gate: {
    oi: 'https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=ETH_USDT&interval=5m&limit=12',
    funding: 'https://api.gateio.ws/api/v4/futures/usdt/funding_rate?contract=ETH_USDT&limit=10',
  },
  okx: {
    oi: 'https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-history?instId=ETH-USDT-SWAP&period=5m&limit=12',
    funding: 'https://www.okx.com/api/v5/public/funding-rate-history?instId=ETH-USDT-SWAP&limit=10',
  },
};

const wanted = process.argv.slice(2);
mkdirSync(out, { recursive: true });
for (const [ex, kinds] of Object.entries(REQUESTS)) {
  if (wanted.length && !wanted.includes(ex)) continue;
  for (const [kind, spec] of Object.entries(kinds)) {
    const req = typeof spec === 'string' ? { url: spec } : spec;
    try {
      const res = await fetch(req.url, {
        method: req.body ? 'POST' : 'GET',
        headers: req.body ? { 'content-type': 'application/json' } : {},
        ...(req.body ? { body: JSON.stringify(req.body) } : {}),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        console.error(`${ex} ${kind}: HTTP ${res.status}; nothing written`);
        continue;
      }
      const body = await res.json();
      writeFileSync(path.join(out, `${kind}-${ex}.json`), JSON.stringify(body, null, 2) + '\n');
      console.log(`${ex} ${kind}: written`);
    } catch (err) {
      console.error(`${ex} ${kind}: ${err.message}`);
    }
  }
}
