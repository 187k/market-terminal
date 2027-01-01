// Backtest of the demo-trading strategies (Stage 8, phase 4) on the stored history. Read-only.
//
//   npm run sim:backtest -- --data            what is stored, day by day, and which strategies it allows
//   npm run sim:backtest                      B1, B3, B4, B6 and C2 over everything stored
//   npm run sim:backtest -- --only B3,B4      some of them
//   npm run sim:backtest -- --trades          also every single trade
//   npm run sim:backtest -- --from 2027-01-01T14:00Z --to 2027-01-01T18:00Z
//
// The engine's own scanners and the simulator's own strategies run over the stored minutes; trades are
// computed on one-minute candles with the function of the controls. There are no old order books, so
// fills are assumed dearer than they usually are. A backtest sorts out weak ideas. It never changes a
// parameter and never gives `passed`. Another database: set DATABASE_URL.
import os from 'node:os';
import { clusterIds, clusterMean, weekStart } from '@mip/analytics';
import { loadDotEnv, SIM_RULES } from '@mip/core';
import { createPrismaClient, type PrismaClient } from '@mip/db';
import { directionalControls } from '../apps/simulator/src/controls.js';
import type { VariantDef } from '../apps/simulator/src/registry.js';
import { B1, B1H } from '../apps/simulator/src/strategies/cascade.js';
import { B6A, B6AH, B6B, B6BH } from '../apps/simulator/src/strategies/funding-time.js';
import { C2 } from '../apps/simulator/src/strategies/local-skew.js';
import { B3, B3H } from '../apps/simulator/src/strategies/new-positions.js';
import { B4 } from '../apps/simulator/src/strategies/oi-matrix.js';
import { EXTRA_SLIPPAGE_PCT } from './backtest/account.js';
import { dataByDay, sessionsOf, snapshotMinutes, type Session } from './backtest/inventory.js';
import { loadReference, loadSettings } from './backtest/past.js';
import {
  DELAYS_SEC,
  newRuns,
  replaySession,
  StoredMarket,
  type ReplayResult,
  type VariantRun,
} from './backtest/replay.js';

const ALL: readonly VariantDef[] = [B1, B1H, B3, B3H, ...B4, B6B, B6BH, B6A, B6AH, C2];
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// The collector drops a minute of trade flow when it cannot keep up: it must come first on a shared PC.
os.setPriority(os.constants.priority.PRIORITY_LOW);
loadDotEnv();
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be set (.env)');
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const time = (name: string, fallback: number) => {
  const raw = arg(name);
  if (raw === undefined) return fallback;
  const t = Date.parse(raw);
  if (!Number.isFinite(t)) throw new Error(`--${name} must be a time such as 2027-01-01T14:00Z`);
  return t;
};
const from = time('from', 0);
const to = time('to', Date.now());
const only = arg('only')
  ?.split(',')
  .map((s) => s.trim().toUpperCase());
const defs = ALL.filter((v) => !only || only.some((o) => v.id === o || v.id.split('-')[0] === o));
if (defs.length === 0)
  throw new Error(`--only knows ${[...new Set(ALL.map((v) => v.id.split('-')[0]))].join(', ')}`);

// The database itself refuses every write of this connection.
const url = new URL(process.env.DATABASE_URL);
url.searchParams.set('options', '-c default_transaction_read_only=on');
const prisma = createPrismaClient(url.toString());

const utc = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
const usd = (v: number) => `${v < 0 ? '−' : '+'}$${Math.abs(v).toFixed(2)}`;

async function printData(db: PrismaClient, sessions: readonly Session[]): Promise<void> {
  const rows = await dataByDay(db);
  console.log('## What is stored (UTC days; a full day has 1,440 minutes)\n');
  for (const kind of [...new Set(rows.map((r) => r.kind))]) {
    const own = rows.filter((r) => r.kind === kind);
    const perDay = kind === 'open interest (5 min)' ? 288 : kind === 'funding settlements' ? null : 1440;
    const total = own.reduce((n, r) => n + r.minutes, 0);
    console.log(
      `${kind}: ${own.length} days with data, ${own[0]!.day} to ${own.at(-1)!.day}${perDay ? `, together ${(total / perDay).toFixed(1)} full days` : ''}`,
    );
    if (perDay && own.length <= 40)
      for (const r of own)
        console.log(
          `  ${r.day}  ${String(r.minutes).padStart(5)} of ${perDay}  ${r.instruments ? `${String(r.instruments).padStart(5)} instruments, ` : ''}${r.exchanges} exchanges`,
        );
  }
  const minutes = sessions.reduce((n, s) => n + s.minutes, 0);
  console.log(
    `\nStretches with complete snapshots: ${sessions.length}, together ${(minutes / 60).toFixed(1)} h. Only these can be replayed.`,
  );
  for (const s of sessions) console.log(`  ${utc(s.from)} – ${utc(s.to)}  ${s.minutes} minutes`);
}

/** How well the replay finds what the live engine recorded in the same minutes. */
async function compareWithLive(db: PrismaClient, results: readonly { s: Session; r: ReplayResult }[]) {
  const rows = await db.simTrigger
    .findMany({
      where: {
        kind: 'fired',
        scanner: { in: ['open-interest', 'fair-price', 'liquidations'] },
        OR: results.map(({ s }) => ({ at: { gte: new Date(s.from), lte: new Date(s.to) } })),
      },
      select: { scanner: true, findingKey: true, at: true },
    })
    .catch(() => []); // an older database without the simulator's tables
  if (rows.length === 0) return;
  console.log('\n## Replay against the live engine (same finding within 3 minutes)\n');
  const fired = results.flatMap(({ r }) => r.fired);
  for (const scanner of ['open-interest', 'liquidations', 'fair-price'] as const) {
    const live = rows.filter((x) => x.scanner === scanner);
    const replayed = fired.filter((x) => x.scanner === scanner);
    if (live.length === 0 && replayed.length === 0) continue;
    const near = (a: { findingKey: string; at: number }, b: readonly { findingKey: string; at: number }[]) =>
      b.some((y) => y.findingKey === a.findingKey && Math.abs(y.at - a.at) <= 180_000);
    const liveRows = live.map((x) => ({ findingKey: x.findingKey, at: x.at.getTime() }));
    console.log(
      `${scanner}: live ${live.length}, replay ${replayed.length}; ${liveRows.filter((x) => near(x, replayed)).length} of the live ones found again, ${replayed.filter((x) => !near(x, liveRows)).length} only in the replay`,
    );
  }
}

async function report(runs: readonly VariantRun[], market: StoredMarket, dataEnd: number): Promise<void> {
  console.log(
    `\n## Result per $${SIM_RULES.notionalUsd.toLocaleString('en-US')} trade, after fees, slippage and funding\n`,
  );
  console.log(
    'variant      delay  judged  trades  clusters  unfinished  winning  mean per trade [90 % interval]      against random',
  );
  for (const run of runs) {
    const net = run.trades.map((t) => t.netPct * (SIM_RULES.notionalUsd / 100));
    const ids = clusterIds(
      run.trades.map((t) => t.entryAt),
      run.def.horizonMs,
    );
    const mean = clusterMean(net, ids, { seed: 1 });
    const diffs: number[] = [];
    const diffIds: number[] = [];
    for (const [i, t] of run.trades.entries()) {
      const week = weekStart(t.entryAt);
      const legs = await Promise.all(
        t.legs.map(async (l, n) => ({
          exchange: t.exchange,
          market: 'perp' as const,
          side: l.side,
          notional: l.weight * SIM_RULES.notionalUsd,
          entry: 100,
          feeRate: l.feeRate,
          slippagePct: l.slippagePct,
          // The control needs the whole week, the trade only its own hours. A hedge leg keeps its own.
          candles: n === 0 ? await market.loadCandles(t.exchange, t.symbol, week, week + 8 * DAY) : l.candles,
          funding: n === 0 ? await market.funding(t.exchange, t.symbol, week) : l.funding,
        })),
      );
      if (legs.length > 1) continue; // random entries of a hedged trade would need BTC's week as well
      const c = directionalControls(
        {
          id: String(i + 1),
          openedAt: t.entryAt,
          closedAt: t.exitAt,
          exitReason: t.reason,
          expiresAt: t.entryAt + t.holdMs,
          stop: t.stopPct === null ? null : 100 - t.stopPct,
          target: t.targetPct === null ? null : 100 + t.targetPct,
          legs,
          signals: run.signals.get(t.asset) ?? [],
        },
        dataEnd,
      );
      const random = c.rows.filter((r) => r.kind === 'random').map((r) => r.netPct);
      const replay = c.rows.find((r) => r.kind === 'replay');
      if (!replay || random.length === 0) continue;
      diffs.push((replay.netPct - random.reduce((a, b) => a + b, 0) / random.length) * 10);
      diffIds.push(ids[i]!);
    }
    const against = clusterMean(diffs, diffIds, { seed: 1 });
    const interval = (m: typeof mean) =>
      !m
        ? '—'
        : `${usd(m.mean)} ${m.low === null || m.high === null ? '[one cluster]' : `[${usd(m.low)} … ${usd(m.high)}]`}`;
    console.log(
      `${run.def.id.padEnd(12)} ${`${run.delaySec} s`.padStart(5)} ${String(run.judged).padStart(7)} ${String(run.trades.length).padStart(7)} ${String(new Set(ids).size).padStart(9)} ${String(run.unfinished).padStart(11)} ${(net.length ? `${Math.round((net.filter((x) => x > 0).length / net.length) * 100)} %` : '—').padStart(8)}  ${interval(mean).padEnd(36)} ${diffs.length ? `${interval(against)} (${diffs.length})` : '—'}`,
    );
  }
  console.log('\n## Why it did not enter (30 s delay, most frequent first)\n');
  for (const run of runs.filter((r) => r.delaySec === DELAYS_SEC[0])) {
    const top = [...run.skipped].sort((a, b) => b[1] - a[1]).slice(0, 3);
    if (top.length > 0)
      console.log(`${run.def.id.padEnd(9)} ${top.map(([k, n]) => `${n} × ${k}`).join(' | ')}`);
  }
}

try {
  const sessions = sessionsOf(await snapshotMinutes(prisma, from, to));
  await printData(prisma, sessions);
  if (!process.argv.includes('--data') && sessions.length > 0) {
    const [ref, settings] = await Promise.all([loadReference(prisma), loadSettings(prisma)]);
    const market = new StoredMarket(prisma, ref);
    const runs = newRuns(defs);
    const results: { s: Session; r: ReplayResult }[] = [];
    for (const s of sessions) {
      const started = Date.now();
      const r = await replaySession(prisma, s, ref, settings, runs, market);
      results.push({ s, r });
      console.error(
        `replayed ${utc(s.from)} – ${utc(s.to)}: ${r.minutes} minutes in ${Math.round((Date.now() - started) / 1000)} s, ${r.fired.length} findings`,
      );
    }
    await compareWithLive(prisma, results);
    await report(runs, market, to);
    if (process.argv.includes('--trades'))
      for (const run of runs)
        for (const t of run.trades)
          console.log(
            `${run.def.id} ${run.delaySec} s  ${utc(t.entryAt)}  ${t.side === 1 ? 'long' : 'short'} ${t.asset} ${t.exchange}  ${Math.round((t.exitAt - t.entryAt) / 60_000)} min, ${t.reason}  ${usd(t.netPct * 10)}`,
          );
    console.log(
      `\nAssumed: default taker fees; every fill costs half the stored spread plus ${EXTRA_SLIPPAGE_PCT} %. Entries at the open of the next minute, a stop at the worst price of its minute.\nHyperliquid is left out of entries: no past USDC rate is stored. A backtest never proves an advantage.`,
    );
  }
} finally {
  await prisma.$disconnect();
}
