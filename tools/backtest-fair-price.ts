// Fair Price backtest on stored data (Stage 7, Phase 2B). Read-only: PostgreSQL only, no exchange
// or Telegram traffic. Prints no secrets.
//
//   npm run backtest:fair-price -- [--days 7] [--min-dev 0.3,0.5,1] [--min-edge 0.1] [--exchange hyperliquid]
//
// Replays the deviation threshold (last vs mark) over the per-minute snapshots and reports, per
// exchange and threshold, how many episodes it would have opened and what followed: the return in
// the signal's direction after 5, 15 and 60 minutes and how long the deviation took to halve.
// Entry and exit use the stored book (ask/bid) where it exists (from Phase 2A on), else the last
// price, which overstates what was tradable: the "book" column says how many episodes had it.
// The z-score and consensus parts are not replayed (their baselines need the history being tested).
// Writes the table to stdout and soak/fair-price-backtest-<date>.md.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  fairPriceEpisodes,
  summarizeEpisodes,
  type BacktestMinute,
  type FairPriceEpisode,
} from '@mip/analytics';
import { loadDotEnv } from '@mip/core';
import { createPrismaClient, Prisma } from '@mip/db';

loadDotEnv();
const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : def;
};
const days = Number(arg('days', '7'));
const thresholds = arg('min-dev', '0.3,0.5,1')
  .split(',')
  .map(Number)
  .filter((x) => x > 0);
const minEdge = arg('min-edge', '0.1');
const onlyExchange = arg('exchange', '');
const HORIZONS = [5, 15, 60];
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL must be set (.env)');
  process.exit(1);
}
const prisma = createPrismaClient(process.env.DATABASE_URL);

const pct = (v: number | null, d = 3) => (v === null ? '–' : `${v >= 0 ? '+' : ''}${v.toFixed(d)} %`);
const share = (v: number | null) => (v === null ? '–' : `${Math.round(v * 100)} %`);

async function main(): Promise<void> {
  const since = new Date(Date.now() - days * 86_400_000);
  const lowest = Math.min(...thresholds) * 0.5;
  // Only instruments that ever came near the lowest threshold are loaded in full.
  const candidates = await prisma.$queryRaw<{ exchange: string; symbol: string }[]>`
    SELECT DISTINCT "exchange", "symbol" FROM "market_snapshots"
    WHERE "ts" >= ${since} AND "mark" > 0 AND "last" IS NOT NULL
      AND abs("last" - "mark") / "mark" * 100 >= ${lowest}
      ${onlyExchange ? Prisma.sql`AND "exchange" = ${onlyExchange}` : Prisma.empty}`;
  console.log(`${candidates.length} instruments came within ${lowest} % in the last ${days} days`);
  const episodes = new Map<string, FairPriceEpisode[]>(); // `${exchange}|${threshold}`
  for (const c of candidates) {
    const rows = await prisma.$queryRaw<
      { ts: Date; last: number | null; mark: number | null; bid: number | null; ask: number | null }[]
    >`
      SELECT "ts", "last", "mark", "bid", "ask" FROM "market_snapshots"
      WHERE "exchange" = ${c.exchange} AND "symbol" = ${c.symbol} AND "ts" >= ${since}
      ORDER BY "ts"`;
    const minutes: BacktestMinute[] = rows.map((r) => ({
      ts: r.ts.getTime(),
      last: r.last,
      mark: r.mark,
      bid: r.bid,
      ask: r.ask,
    }));
    for (const t of thresholds) {
      const es = fairPriceEpisodes(minutes, {
        minDeviationPct: t,
        minExecutableEdgePct: minEdge === 'off' ? null : Number(minEdge),
        resolveRatio: 0.5,
        horizonsMin: HORIZONS,
      });
      const k = `${c.exchange}|${t}`;
      episodes.set(k, [...(episodes.get(k) ?? []), ...es]);
    }
  }
  const exchanges = [...new Set(candidates.map((c) => c.exchange))].sort();
  const lines = [
    `# Fair Price backtest, ${new Date().toISOString().slice(0, 16)}Z`,
    '',
    `Last ${days} days of per-minute snapshots; executable edge ${minEdge === 'off' ? 'not required' : `≥ ${minEdge} % where the book was stored`}; an episode ends below half the threshold or at a data gap.`,
    'Returns are in the signal direction (LONG: exit − entry), entry at ask/bid where stored ("book"), else last. Not a recommendation; past behaviour only.',
    '',
    `| Exchange | Threshold | Episodes | Book | ${HORIZONS.map((h) => `+${h} min median (positive)`).join(' | ')} | Halved after | Lasted |`,
    `|---|---|---|---|${HORIZONS.map(() => '---').join('|')}|---|---|`,
  ];
  for (const ex of exchanges)
    for (const t of thresholds) {
      const s = summarizeEpisodes(episodes.get(`${ex}|${t}`) ?? [], HORIZONS);
      lines.push(
        `| ${ex} | ${t} % | ${s.episodes} | ${s.fromBook} | ${HORIZONS.map((h) => `${pct(s.horizons[h]!.median)} (${share(s.horizons[h]!.positive)}, n ${s.horizons[h]!.n})`).join(' | ')} | ${s.medianMinutesToHalf ?? '–'} min | ${s.medianDurationMin ?? '–'} min |`,
      );
    }
  const text = lines.join('\n');
  console.log(text);
  const dir = path.resolve('soak');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `fair-price-backtest-${new Date().toISOString().slice(0, 10)}.md`);
  writeFileSync(file, text + '\n');
  console.log(`\nwritten to ${path.relative(process.cwd(), file)}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => void prisma.$disconnect());
