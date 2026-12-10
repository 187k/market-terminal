#!/usr/bin/env node
// Records a real Hyperliquid `clearinghouseState` response (Stage 7, Phase 4.3, whales bot) as a test
// fixture for packages/connectors/src/hyperliquid/: the wallet is taken from the largest of the most
// recent public BTC trades (`recentTrades` returns both wallets of each trade), so the fixture holds a
// public on-chain account with open positions. Never used to identify a person.
//
//   node tools/record-hl-positions.mjs
//
// Public endpoints only: one recentTrades request (weight 20) and up to five clearinghouseState
// requests (weight 2 each).
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'packages/connectors/src/hyperliquid/fixtures');
const info = async (body) => {
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

const trades = await info({ type: 'recentTrades', coin: 'BTC' });
const wallets = [
  ...new Set(
    trades
      .sort((a, b) => Number(b.px) * Number(b.sz) - Number(a.px) * Number(a.sz))
      .flatMap((t) => t.users ?? []),
  ),
].slice(0, 5);
mkdirSync(out, { recursive: true });
for (const user of wallets) {
  const state = await info({ type: 'clearinghouseState', user });
  if (Array.isArray(state?.assetPositions) && state.assetPositions.length >= 2) {
    writeFileSync(path.join(out, 'rest-clearinghouse-state.json'), JSON.stringify(state, null, 2) + '\n');
    console.log(`clearinghouseState with ${state.assetPositions.length} positions written`);
    process.exit(0);
  }
}
console.error('none of the wallets had two or more open positions; nothing written');
process.exit(1);
