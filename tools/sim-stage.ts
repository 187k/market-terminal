// Moves a demo-trading variant between its stages (Stage 8). Only the owner does this, by hand: it is
// deliberately not in the dashboard. Statistics and the verdict count trades opened from now on.
//
//   npm run sim:stage                         lists the variants
//   npm run sim:stage -- B1 confirmation      freezes B1 and starts its confirmation
//   npm run sim:stage -- B1 exploration       back to exploration
import { loadDotEnv } from '@mip/core';
import { createPrismaClient } from '@mip/db';

loadDotEnv();
const [id, stage] = process.argv.slice(2);
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be set (.env)');
const prisma = createPrismaClient(process.env.DATABASE_URL);
try {
  const state = await prisma.simState.findUnique({ where: { key: 'current-versions' } });
  const current = JSON.parse(state?.value ?? '{}') as Record<string, number>;
  if (!id) {
    for (const v of await prisma.simVariant.findMany({ orderBy: [{ id: 'asc' }, { version: 'asc' }] }))
      if (current[v.id] === v.version)
        console.log(
          `${v.id.padEnd(10)} v${v.version}  ${v.stage.padEnd(13)} since ${v.stageSince.toISOString().slice(0, 16)}Z${v.enabled ? '' : '  stopped'}`,
        );
  } else {
    const version = current[id];
    if (version === undefined)
      throw new Error(`unknown variant ${id}; known: ${Object.keys(current).join(', ')}`);
    if (stage !== 'exploration' && stage !== 'confirmation')
      throw new Error('the stage must be exploration or confirmation');
    const v = await prisma.simVariant.findUniqueOrThrow({ where: { id_version: { id, version } } });
    if (v.stage === stage) console.log(`${id} v${version} is already in ${stage}; nothing changed`);
    else {
      await prisma.simVariant.update({
        where: { id_version: { id, version } },
        data: { stage, stageSince: new Date() },
      });
      console.log(`${id} v${version}: ${v.stage} → ${stage}. Only trades opened from now on count.`);
    }
  }
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
