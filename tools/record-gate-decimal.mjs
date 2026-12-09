#!/usr/bin/env node
// Records Gate futures WebSocket messages for contracts with fractional sizes (`enable_decimal`),
// once WITH the `X-Gate-Size-Decimal: 1` handshake header and once WITHOUT it, to prove that the
// header makes Gate send unrounded sizes on the socket (Stage 7, task 0.6).
//
//   node tools/record-gate-decimal.mjs [seconds]
//
// Writes packages/connectors/src/gate/fixtures/ws-decimal.json. Public endpoints only.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const seconds = Number(process.argv[2] ?? 40);
const URL_WS = 'wss://fx-ws.gateio.ws/v4/ws/usdt';
const CHANNELS = ['futures.book_ticker', 'futures.trades', 'futures.tickers'];
const KEEP = 4; // messages per channel and variant

const contracts = await (
  await fetch('https://api.gateio.ws/api/v4/futures/usdt/contracts', {
    headers: { 'X-Gate-Size-Decimal': '1' },
  })
).json();
const decimal = contracts.filter((c) => c.enable_decimal);
// Liquid ones first, so the recording sees trades within a few seconds.
const symbols = ['ETH_USDT', 'SOL_USDT', 'XRP_USDT', 'PEPE_USDT', 'TRX_USDT'].filter((s) =>
  decimal.some((c) => c.name === s),
);
if (symbols.length === 0) throw new Error('no liquid decimal-size contracts found');

const fractional = (v) => v !== undefined && v !== null && v !== '' && !Number.isInteger(Number(v));
/** Size fields of each channel's items (contracts). */
const sizesOf = (m) => {
  const items = Array.isArray(m.result) ? m.result : m.result ? [m.result] : [];
  return items.flatMap((r) =>
    m.channel === 'futures.book_ticker'
      ? [r.B, r.A]
      : m.channel === 'futures.trades'
        ? [r.size]
        : [r.total_size, r.highest_size, r.lowest_size],
  );
};

function record(withHeader) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL_WS, withHeader ? { headers: { 'X-Gate-Size-Decimal': '1' } } : {});
    const kept = Object.fromEntries(CHANNELS.map((c) => [c, []]));
    const seen = Object.fromEntries(CHANNELS.map((c) => [c, { messages: 0, fractional: 0 }]));
    ws.on('open', () => {
      for (const channel of CHANNELS)
        ws.send(
          JSON.stringify({
            time: Math.floor(Date.now() / 1000),
            channel,
            event: 'subscribe',
            payload: symbols,
          }),
        );
    });
    ws.on('message', (buf) => {
      const m = JSON.parse(buf.toString());
      if (m.event !== 'update' || !kept[m.channel]) return;
      const frac = sizesOf(m).some(fractional);
      seen[m.channel].messages++;
      if (frac) seen[m.channel].fractional++;
      // With the header keep messages that show fractions; without it keep any.
      if (kept[m.channel].length < KEEP && (!withHeader || frac)) kept[m.channel].push(m);
    });
    setTimeout(() => {
      ws.close();
      resolve({ messages: kept, counts: seen });
    }, seconds * 1000);
  });
}

const [withHeader, withoutHeader] = await Promise.all([record(true), record(false)]);
const out = {
  recordedAt: new Date().toISOString(),
  symbols,
  contracts: decimal
    .filter((c) => symbols.includes(c.name))
    .map((c) => ({
      name: c.name,
      quanto_multiplier: c.quanto_multiplier,
      order_size_min: c.order_size_min,
      enable_decimal: c.enable_decimal,
    })),
  withHeader,
  withoutHeader,
};
const file = path.join(root, 'packages/connectors/src/gate/fixtures/ws-decimal.json');
writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
console.log('symbols', symbols.join(', '));
console.log('with header', JSON.stringify(withHeader.counts));
console.log('without header', JSON.stringify(withoutHeader.counts));
console.log('wrote', path.relative(root, file));
