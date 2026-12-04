#!/usr/bin/env node
// Records public liquidation messages from the exchanges that publish them, as test fixtures:
//   node tools/record-liquidations.mjs [seconds]
// Writes packages/connectors/src/<exchange>/fixtures/ws-liquidations.json (a few messages per kind).
// Liquidations are sporadic, so record for a few minutes (default 180 s). Public streams only.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const seconds = Number(process.argv[2] ?? 180);
const now = () => Math.floor(Date.now() / 1000);

// Bybit's topic is per symbol; a few busy contracts give enough messages.
const BYBIT_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT', '1000PEPEUSDT', 'SUIUSDT'];

const SPECS = {
  bybit: {
    url: 'wss://stream.bybit.com/v5/public/linear',
    sub: [JSON.stringify({ op: 'subscribe', args: BYBIT_SYMBOLS.map((s) => `allLiquidation.${s}`) })],
    ping: () => JSON.stringify({ op: 'ping' }),
    key: (m) => (m.topic ? `${m.topic.split('.')[0]}:${m.type}` : `op:${m.op}`),
  },
  binance: {
    url: 'wss://fstream.binance.com/market/stream?streams=!forceOrder@arr',
    sub: [],
    key: (m) => (m.stream ? m.stream : 'other'),
  },
  bitget: {
    // UTA (v3) public API; the classic v2 API has no liquidation channel.
    url: 'wss://ws.bitget.com/v3/ws/public',
    sub: [JSON.stringify({ op: 'subscribe', args: [{ instType: 'usdt-futures', topic: 'liquidation' }] })],
    ping: () => 'ping',
    key: (m) => (m._raw ? 'raw' : m.event ? `event:${m.event}` : `${m.arg?.topic}:${m.action}`),
  },
  gate: {
    url: 'wss://fx-ws.gateio.ws/v4/ws/usdt',
    headers: { 'X-Gate-Size-Decimal': '1' },
    sub: [
      JSON.stringify({
        time: now(),
        channel: 'futures.public_liquidates',
        event: 'subscribe',
        payload: ['!all'],
      }),
    ],
    ping: () => JSON.stringify({ time: now(), channel: 'futures.ping' }),
    key: (m) => `${m.channel}:${m.event}`,
  },
};

function record(exchange, spec) {
  return new Promise((resolve) => {
    const kept = new Map();
    let total = 0;
    const ws = new WebSocket(spec.url, { perMessageDeflate: false, headers: spec.headers ?? {} });
    let ping;
    ws.on('open', () => {
      for (const m of spec.sub) ws.send(m);
      if (spec.ping) ping = setInterval(() => ws.send(spec.ping()), 15_000);
    });
    ws.on('message', (data) => {
      const text = data.toString('utf8');
      if (text === 'pong') return;
      total++;
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        msg = { _raw: text };
      }
      const k = spec.key(msg);
      if (k.endsWith(':pong') || k === 'op:pong') return;
      const list = kept.get(k) ?? [];
      if (list.length < 6) list.push(msg);
      kept.set(k, list);
    });
    ws.on('error', (e) => console.error(`${exchange}: ${e.message}`));
    setTimeout(() => {
      clearInterval(ping);
      ws.terminate();
      const file = path.join(
        root,
        'packages',
        'connectors',
        'src',
        exchange,
        'fixtures',
        'ws-liquidations.json',
      );
      writeFileSync(file, JSON.stringify(Object.fromEntries(kept), null, 2) + '\n');
      console.log(`${exchange}: ${total} messages, kinds ${[...kept.keys()].join(', ')}`);
      resolve();
    }, seconds * 1000);
  });
}

await Promise.all(Object.entries(SPECS).map(([e, s]) => record(e, s)));
