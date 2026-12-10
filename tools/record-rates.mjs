#!/usr/bin/env node
// Records the USDC/USDT spot ticker used to convert Hyperliquid's USDC prices (Stage 7, 2B) and
// Hyperliquid userFees (2C) as test fixtures for packages/connectors/src/rates/ and fees/. Two public
// requests.
//
//   node tools/record-rates.mjs
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'packages/connectors/src/rates/fixtures/bybit-spot-usdcusdt.json');
const res = await fetch('https://api.bybit.com/v5/market/tickers?category=spot&symbol=USDCUSDT');
writeFileSync(file, JSON.stringify(await res.json(), null, 2) + '\n');
console.log(`${res.status} → ${path.relative(root, file)}`);

// Hyperliquid userFees for the zero address (no account behind it: the base fee schedule).
const fees = await fetch('https://api.hyperliquid.xyz/info', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ type: 'userFees', user: '0x0000000000000000000000000000000000000000' }),
});
const feeFile = path.join(root, 'packages/connectors/src/fees/fixtures/hyperliquid-user-fees.json');
writeFileSync(feeFile, JSON.stringify(await fees.json(), null, 2) + '\n');
console.log(`${fees.status} → ${path.relative(root, feeFile)}`);

// Hyperliquid userTwapSliceFills (2D) for one wallet seen executing TWAP slices; the first 50
// entries are kept to keep the fixture small. Usage: node tools/record-rates.mjs [wallet]
const wallet = process.argv[2];
if (wallet) {
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'userTwapSliceFills', user: wallet }),
  });
  const body = await res.json();
  const twapFile = path.join(root, 'apps/engine/src/fixtures/hyperliquid-twap-slice-fills.json');
  writeFileSync(twapFile, JSON.stringify(Array.isArray(body) ? body.slice(0, 50) : body, null, 2) + '\n');
  console.log(
    `${res.status} → ${path.relative(root, twapFile)} (${Array.isArray(body) ? body.length : '?'} entries returned)`,
  );
}
