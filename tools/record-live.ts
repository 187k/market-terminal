// Records what the Live tab (Stage 8, phase 3B) shows, from a running stack with a simulator: real
// virtual trades at real order books, nothing made up. The result is the development preview of the tab
// (http://localhost:5173/#/live-preview); it is not part of a production build.
//
//   npm run record:live        reads REDIS_URL and DATABASE_URL from the environment or .env
//
// Read-only: no exchange or Telegram traffic, no writes to Redis or PostgreSQL.
import { writeFile } from 'node:fs/promises';
import { connectRedis, createRedis } from '@mip/bus';
import { createLogger, loadDotEnv, SIM_DELAYS_SEC, type SimLiveDto } from '@mip/core';
import { createPrismaClient } from '@mip/db';
import { createSimSource } from '../apps/api/src/sim.js';

const OUT = new URL('../apps/web/src/live/recorded.json', import.meta.url);

loadDotEnv();
const { DATABASE_URL, REDIS_URL } = process.env;
if (!DATABASE_URL || !REDIS_URL) throw new Error('REDIS_URL and DATABASE_URL must be set');
const prisma = createPrismaClient(DATABASE_URL);
const redis = createRedis(REDIS_URL, createLogger({ service: 'record-live', level: 'warn' }), 'record-live');
await connectRedis(redis);
try {
  // Exactly what the API would answer.
  const source = createSimSource(prisma, redis);
  const live: Record<number, SimLiveDto> = {};
  const details: Record<string, unknown> = {};
  const trades: Record<string, unknown> = {};
  for (const d of SIM_DELAYS_SEC) {
    live[d] = await source.live(d);
    for (const v of live[d].strategies.flatMap((s) => s.variants)) {
      details[`${v.id}/${d}`] = await source.variant(v.id, d);
      trades[`${v.id}/${d}`] = (await source.trades({ variant: v.id, delaySec: d, limit: 8 })).trades;
    }
  }
  await writeFile(OUT, `${JSON.stringify({ live, details, trades })}\n`);
  const m = live[30]!;
  console.log(
    `${new Date(m.ts).toISOString()} recorded: ${m.positions.length} open, ${m.totals.closedToday} closed today, ${m.events.length} events (30 s delay)`,
  );
} finally {
  redis.disconnect();
  await prisma.$disconnect();
}
