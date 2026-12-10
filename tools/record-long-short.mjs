#!/usr/bin/env node
// Records real long/short ratio responses as test fixtures for packages/connectors/src/long-short/
// (Stage 7, Phase 3, task 3.5): ETH perpetual, 5-minute period, a few rows each.
//
//   node tools/record-long-short.mjs [exchange ...]
//
// Public endpoints only, at most three requests per exchange. Do not run it while an exchange
// has banned this IP (check `mip:pause:<exchange>` in Redis first): requests during a ban extend it.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'packages/connectors/src/long-short/fixtures');
const okx = 'https://www.okx.com/api/v5/rubik/stat/contracts';

const REQUESTS = {
  binance: {
    accounts:
      'https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=ETHUSDT&period=5m&limit=4',
    top_accounts:
      'https://fapi.binance.com/futures/data/topLongShortAccountRatio?symbol=ETHUSDT&period=5m&limit=4',
    top_positions:
      'https://fapi.binance.com/futures/data/topLongShortPositionRatio?symbol=ETHUSDT&period=5m&limit=4',
  },
  bybit: {
    accounts:
      'https://api.bybit.com/v5/market/account-ratio?category=linear&symbol=ETHUSDT&period=5min&limit=4',
  },
  gate: {
    stats: 'https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=ETH_USDT&interval=5m&limit=4',
  },
  okx: {
    accounts: `${okx}/long-short-account-ratio-contract?instId=ETH-USDT-SWAP&period=5m&limit=4`,
    top_accounts: `${okx}/long-short-account-ratio-contract-top-trader?instId=ETH-USDT-SWAP&period=5m&limit=4`,
    top_positions: `${okx}/long-short-position-ratio-contract-top-trader?instId=ETH-USDT-SWAP&period=5m&limit=4`,
  },
};

const wanted = process.argv.slice(2);
mkdirSync(out, { recursive: true });
for (const [ex, kinds] of Object.entries(REQUESTS)) {
  if (wanted.length && !wanted.includes(ex)) continue;
  for (const [kind, url] of Object.entries(kinds)) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) {
        console.error(`${ex} ${kind}: HTTP ${res.status}; nothing written`);
        continue;
      }
      writeFileSync(path.join(out, `${ex}-${kind}.json`), JSON.stringify(await res.json(), null, 2) + '\n');
      console.log(`${ex} ${kind}: written`);
    } catch (err) {
      console.error(`${ex} ${kind}: ${err.message}`);
    }
  }
}
