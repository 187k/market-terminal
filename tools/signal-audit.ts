// Signal history audit (Stage 7, task 0.7). Read-only: PostgreSQL only. Prints no secrets.
//
//   npm run audit:signals -- [--days 7]
//
// Per scanner over the period: new signals, reopens within the cooldown, message edits, median
// lifetime, short-lived signals (flapping), and signals that repeat an asset already signalled by
// the same scanner shortly before (what a per-asset cooldown would merge). Counts are also given
// per 24 h of recording time, because the system may not have run the whole period (the dev PC
// sleeps); recording time = minutes with at least one market snapshot.
// Writes the table to stdout and soak/signal-audit-<date>.md.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadDotEnv } from '@mip/core';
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
/** A signal that resolves sooner than this after opening counts as short-lived. */
const SHORT_LIVED_MIN = 5;
/** Another signal of the same scanner on the same asset within this window counts as a repeat. */
const REPEAT_WINDOW_MIN = 60;

const prisma = createPrismaClient(process.env.DATABASE_URL);
const since = new Date(Date.now() - days * 86_400_000);

interface Row {
  scanner: string;
  signals: bigint;
  active: bigint;
  reopens: bigint | null;
  edits: bigint;
  median_life_min: number | null;
  short_lived: bigint;
  repeats: bigint;
  assets: bigint;
  telegram_sent: bigint;
}

async function main(): Promise<void> {
  const hasReopens =
    (
      await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM information_schema.columns
      WHERE table_name = 'signals' AND column_name = 'reopens'`
    )[0]!.n > 0n;
  const [{ minutes }] = await prisma.$queryRaw<{ minutes: bigint }[]>`
    SELECT count(DISTINCT ts) AS minutes FROM market_snapshots WHERE ts >= ${since}`;
  const recordingHours = Number(minutes) / 60;

  const rows = await prisma.$queryRawUnsafe<Row[]>(
    `
    WITH s AS (
      SELECT *,
        EXTRACT(EPOCH FROM (COALESCE("resolvedAt", "lastSeenAt") - "firstSeenAt")) / 60 AS life_min,
        LAG("firstSeenAt") OVER (PARTITION BY scanner, asset ORDER BY "firstSeenAt") AS prev_same_asset
      FROM signals WHERE "firstSeenAt" >= $1
    )
    SELECT scanner,
      count(*) AS signals,
      count(*) FILTER (WHERE status = 'active') AS active,
      ${hasReopens ? 'sum(reopens)' : 'NULL::bigint'} AS reopens,
      sum(updates) AS edits,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY life_min) AS median_life_min,
      count(*) FILTER (WHERE status = 'resolved' AND life_min < ${SHORT_LIVED_MIN}) AS short_lived,
      count(*) FILTER (WHERE prev_same_asset > "firstSeenAt" - INTERVAL '${REPEAT_WINDOW_MIN} minutes') AS repeats,
      count(DISTINCT asset) AS assets,
      count(*) FILTER (WHERE "telegramState" = 'sent') AS telegram_sent
    FROM s GROUP BY scanner ORDER BY scanner`,
    since,
  );

  const per24h = (n: number) => (recordingHours > 0 ? ((n * 24) / recordingHours).toFixed(1) : '—');
  const out: string[] = [
    `# Signal audit — last ${days} days (since ${since.toISOString().slice(0, 16)} UTC)`,
    '',
    `Recording time in the period: ${recordingHours.toFixed(1)} h (minutes with market snapshots).`,
    hasReopens
      ? 'Reopens are counted from the `reopens` column (added in Stage 7; older signals show 0).'
      : 'Reopens: not available (the `reopens` column is not migrated yet).',
    '',
    `| Scanner | New signals | per 24 h recorded | Reopens | Edits | Median lifetime | Short-lived (< ${SHORT_LIVED_MIN} min) | Same asset again < ${REPEAT_WINDOW_MIN} min | Assets | Telegram sent | Still active |`,
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const r of rows) {
    const n = Number(r.signals);
    out.push(
      `| ${r.scanner} | ${n} | ${per24h(n)} | ${r.reopens === null ? '—' : Number(r.reopens)} | ${Number(r.edits)} | ${
        r.median_life_min === null ? '—' : `${r.median_life_min.toFixed(1)} min`
      } | ${Number(r.short_lived)} | ${Number(r.repeats)} | ${Number(r.assets)} | ${Number(r.telegram_sent)} | ${Number(r.active)} |`,
    );
  }
  if (rows.length === 0) out.push('| (no signals in the period) | | | | | | | | | | |');
  const text = out.join('\n') + '\n';
  console.log(text);
  const dir = path.resolve('soak');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `signal-audit-${new Date().toISOString().slice(0, 10)}.md`);
  writeFileSync(file, text);
  console.log(`written to ${path.relative(process.cwd(), file)}`);
}

main()
  .catch((err: unknown) => {
    console.error('audit failed:', (err as Error).message);
    process.exitCode = 1;
  })
  .finally(() => void prisma.$disconnect());
