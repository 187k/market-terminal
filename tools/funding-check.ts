// Live funding rate vs settled rate (Stage 7, task 1.13). Read-only: PostgreSQL only. Prints no secrets.
//
//   npm run check:funding -- [--days 7]
//
// For every settlement stored from the exchanges' history (funding_settlements), takes the last
// per-minute snapshot in the 5 minutes before it whose published next funding time is that
// settlement, and compares its live `fundingRate` with the rate actually settled. An exact match
// on (nearly) every settlement means the live rate is the estimate for the upcoming settlement,
// the assumption behind inferring settlements from snapshots (Stage 1 §3.4, Stage 3 open question).
// Writes the table to stdout and soak/funding-check-<date>.md.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { liveVsSettledStats } from '@mip/analytics';
import { EXCHANGE_IDS, loadDotEnv } from '@mip/core';
import { createPrismaClient } from '@mip/db';

loadDotEnv();
const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : def;
};
const days = Number(arg('days', '7'));
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL must be set (.env)');
  process.exit(1);
}
const prisma = createPrismaClient(process.env.DATABASE_URL);

interface Pair {
  exchange: string;
  settled: number;
  live: number;
  lead_s: number;
}

const pct = (v: number | null, digits = 1) => (v === null ? '–' : `${(v * 100).toFixed(digits)} %`);

async function main(): Promise<void> {
  const since = new Date(Date.now() - days * 86_400_000);
  const pairs = await prisma.$queryRaw<Pair[]>`
    SELECT f.exchange, f.rate AS settled, m."fundingRate" AS live,
      extract(epoch FROM (f.ts - m.ts))::float8 AS lead_s
    FROM funding_settlements f
    JOIN LATERAL (
      SELECT s.ts, s."fundingRate", s."nextFundingTime" FROM market_snapshots s
      WHERE s.exchange = f.exchange AND s.symbol = f.symbol
        AND s.ts < f.ts AND s.ts >= f.ts - interval '5 minutes' AND s."fundingRate" IS NOT NULL
      ORDER BY s.ts DESC LIMIT 1
    ) m ON true
    WHERE f.ts >= ${since}
      AND m."nextFundingTime" IS NOT NULL
      AND abs(extract(epoch FROM (m."nextFundingTime" - f.ts))) <= 60`;
  const settlements = await prisma.$queryRaw<{ exchange: string; n: bigint; instruments: bigint }[]>`
    SELECT exchange, count(*) AS n, count(DISTINCT symbol) AS instruments
    FROM funding_settlements WHERE ts >= ${since} GROUP BY exchange`;
  const stored = new Map(settlements.map((r) => [r.exchange, r] as const));

  const lines = [
    `# Live funding rate vs settled rate (last ${days} days, ${new Date().toISOString().slice(0, 16)}Z)`,
    '',
    'Pairs: settlements with a snapshot in the 5 minutes before whose next funding time is that settlement.',
    '',
    '| Exchange | Settlements stored | Pairs | Live = settled | Same sign | Median |live − settled| |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const ex of EXCHANGE_IDS) {
    const s = liveVsSettledStats(pairs.filter((p) => p.exchange === ex));
    const st = stored.get(ex);
    lines.push(
      `| ${ex} | ${st ? `${st.n} (${st.instruments} instr.)` : 0} | ${s.count} | ${pct(s.exactShare)} | ${pct(s.sameSignShare)} | ${
        s.medianAbsDiff === null ? '–' : `${(s.medianAbsDiff * 100).toFixed(5)} %`
      } |`,
    );
  }
  const text = lines.join('\n') + '\n';
  console.log(text);
  const dir = path.resolve('soak');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `funding-check-${new Date().toISOString().slice(0, 10)}.md`);
  writeFileSync(file, text);
  console.log(`written to ${file}`);
}

main()
  .catch((err: unknown) => {
    console.error((err as Error).message);
    process.exitCode = 1;
  })
  .finally(() => void prisma.$disconnect());
