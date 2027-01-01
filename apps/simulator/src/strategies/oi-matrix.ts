import type { OiWindow, OpenInterestData, SimSide } from '@mip/core';
import type { StrategyContext } from '../context.js';
import type { Decision, VariantDef } from '../registry.js';
import type { Trigger } from '../trigger-feed.js';
import { directional, HOUR, isBtc, pct, sideWord, sigmaStop } from './common.js';

/**
 * B4, second wave: what an open-interest signal means depending on where the price went. Written for the
 * backtest (phase 4); it is not in the registry and does not trade until the owner starts the wave.
 */
const P = { stopSigma: 1.5, holdHours: 4 } as const;

/** Open interest up or down × price up or down. */
const CELLS = {
  UU: {
    oi: 'OI_UP',
    price: 1,
    side: 1,
    name: 'OI up, price up',
    why: 'New longs open and the move goes on.',
  },
  UD: {
    oi: 'OI_UP',
    price: -1,
    side: -1,
    name: 'OI up, price down',
    why: 'New shorts open and the move goes on.',
  },
  DU: {
    oi: 'OI_DOWN',
    price: 1,
    side: -1,
    name: 'OI down, price up',
    why: 'Shorts close; when they are done, the price falls back.',
  },
  DD: {
    oi: 'OI_DOWN',
    price: -1,
    side: 1,
    name: 'OI down, price down',
    why: 'Longs close; when they are done, the price recovers.',
  },
} as const satisfies Record<string, { oi: string; price: 1 | -1; side: SimSide; name: string; why: string }>;
type Cell = keyof typeof CELLS;

async function decide(
  t: Trigger,
  ctx: StrategyContext,
  cell: Cell,
  hedged: boolean,
): Promise<Decision | null> {
  const c = CELLS[cell];
  const d = t.data as OpenInterestData;
  const w = t.findingKey.slice(t.findingKey.lastIndexOf(':') + 1) as OiWindow;
  const r = d.windows[w];
  const base = { asset: t.asset, dedupeKey: `open-interest:${t.findingKey}:${t.at}` };
  // Another cell's case, not a refusal of this one.
  if (r?.available && r.priceChangePct && Math.sign(r.priceChangePct) !== c.price) return null;
  const coin = ctx.quote(d.exchange, d.symbol);
  if (!coin) return { ...base, declined: `no fresh price on ${d.exchange}` };
  if (hedged && isBtc(coin)) return null;
  if (!t.ageKnown) return { ...base, declined: 'the change began before the engine was watching' };
  if (!r?.available || !r.priceChangePct)
    return { ...base, declined: 'price change over the window unknown or zero' };
  const plan = await directional(ctx, {
    coin,
    side: c.side,
    hedged,
    levels: (q) => ({ stop: sigmaStop(ctx, q, P.stopSigma, P.holdHours * 60) }),
    exitAt: null,
    holdMs: P.holdHours * HOUR,
    cancelOnEnd: { scanner: 'open-interest', findingKey: t.findingKey },
    reason: `${c.name} on ${d.exchange} in ${w}: open interest ${pct(r.changePct, 1)}, price ${pct(r.priceChangePct)}: ${sideWord(c.side)}`,
  });
  return typeof plan === 'string' ? { ...base, declined: plan } : { ...base, plan, priority: t.strength };
}

const variant = (cell: Cell, hedged: boolean): VariantDef => ({
  id: `B4-${cell}${hedged ? '-H' : ''}`,
  name: `OI × price · ${CELLS[cell].name}${hedged ? ' · BTC hedge' : ''}`,
  rules: 1,
  hypothesis: CELLS[cell].why,
  description: [
    `Every Open Interest signal with ${CELLS[cell].name}, whatever its window: ${sideWord(CELLS[cell].side)}.`,
    'Stop 1.5σ (4 h). Time limit 4 h.',
  ],
  wave: 2,
  params: { ...P, cell },
  scanner: 'open-interest',
  hedged,
  horizonMs: P.holdHours * HOUR,
  wants: (t) => t.kind === 'fired' && t.direction === CELLS[cell].oi,
  onTrigger: (t, ctx) => decide(t, ctx, cell, hedged),
});

export const B4: readonly VariantDef[] = (Object.keys(CELLS) as Cell[]).flatMap((c) => [
  variant(c, false),
  variant(c, true),
]);
