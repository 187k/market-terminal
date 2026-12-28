import type { SimSide } from '@mip/core';
import type { StrategyContext } from '../context.js';
import type { Decision, SettlementEvent, VariantDef } from '../registry.js';
import { directional, HOUR, isBtc, MINUTE, sideWord, sigmaStop } from './common.js';

export const B6_PARAMS = {
  minRate: 0.001,
  decideBeforeMs: 60 * MINUTE,
  exitBeforeMs: 2 * MINUTE,
  enterAfterMs: MINUTE,
  exitAfterMs: 60 * MINUTE,
  stopSigma: 1.5,
  sigmaMinutes: 60,
} as const;
const P = B6_PARAMS;

async function decide(
  e: SettlementEvent,
  ctx: StrategyContext,
  when: 'before' | 'after',
  hedged: boolean,
): Promise<Decision | null> {
  const base = { asset: e.asset, dedupeKey: `funding:${e.assetId}:${e.settleAt}` };
  const coin = ctx.quote(e.exchange, e.symbol);
  if (!coin) return { ...base, declined: `no fresh price on ${e.exchange}` };
  if (hedged && isBtc(coin)) return null;
  if (e.conflict) return { ...base, declined: 'the exchanges disagree on who pays the funding' };
  // Positive funding: longs pay. Before the settlement against them, afterwards with them.
  const payer: SimSide = e.rate > 0 ? 1 : -1;
  const side = (when === 'before' ? -payer : payer) as SimSide;
  const rate = `${(e.rate * 100).toFixed(3)} %`;
  const plan = await directional(ctx, {
    coin,
    side,
    hedged,
    levels: (q) => ({ stop: sigmaStop(ctx, q, P.stopSigma, P.sigmaMinutes) }),
    exitAt: when === 'before' ? e.settleAt - P.exitBeforeMs : e.settleAt + P.exitAfterMs,
    holdMs: null,
    cancelOnEnd: null,
    // The "after" entry lies an hour ahead: the price at the decision says nothing about it.
    usePriceCheck: when === 'before',
    reason: `Funding ${rate} per ${e.hours ?? '?'} h on ${e.exchange}, settling at ${new Date(e.settleAt).toISOString().slice(11, 16)} UTC: ${sideWord(side)} ${when} the settlement`,
    state: { rate: e.rate, fundingHours: e.hours },
  });
  if (typeof plan === 'string') return { ...base, declined: plan };
  return {
    ...base,
    plan,
    priority: Math.abs(e.rate),
    ...(when === 'after' ? { entryAt: e.settleAt + P.enterAfterMs } : {}),
  };
}

const variant = (when: 'before' | 'after', hedged: boolean): VariantDef => ({
  id: `B6-${when === 'before' ? 'PRE' : 'POST'}${hedged ? '-H' : ''}`,
  name: `Funding time · ${when}${hedged ? ' · BTC hedge' : ''}`,
  rules: 1,
  hypothesis:
    when === 'before'
      ? 'Before an expensive settlement, those who pay close positions and push the price against themselves.'
      : 'After an expensive settlement, those who paid open their positions again.',
  description:
    when === 'before'
      ? [
          'By schedule, without a bot: funding of at least 0.1 % per interval, read 60 minutes before the settlement.',
          'Enters then against the side that pays, leaves 2 minutes before the settlement.',
          'Stop 1.5σ (1 h). With several exchanges the largest rate decides; with more than five coins the largest rates go first.',
        ]
      : [
          'By schedule, without a bot: funding of at least 0.1 % per interval, read 60 minutes before the settlement.',
          'Enters 1 minute after the settlement with the side that paid, leaves 60 minutes after it.',
          'Stop 1.5σ (1 h). On hourly contracts the exit falls on the next settlement, which is then paid as well.',
        ],
  wave: 1,
  params: { ...P, when },
  scanner: null,
  hedged,
  horizonMs: HOUR,
  onSettlement: (e, ctx) => decide(e, ctx, when, hedged),
});
export const B6B = variant('before', false);
export const B6BH = variant('before', true);
export const B6A = variant('after', false);
export const B6AH = variant('after', true);

/** The hour mark is judged a little late, so that hourly contracts already show their next settlement. */
const SETTLE_LAG_MS = 10_000;
const LOOK_MS = 60_000;

/** Finds the coins whose expensive settlement is 60 minutes away. Each settlement time is judged once. */
export class SettlementScan {
  readonly #done = new Set<number>();

  scan(ctx: StrategyContext, now: number): SettlementEvent[] {
    const due = new Map<string, SettlementEvent>();
    const times = new Set<number>();
    for (const q of ctx.quotes().values()) {
      if (q.nextFundingTime === null || q.fundingRate === null) continue;
      const settleAt = Math.round(q.nextFundingTime / MINUTE) * MINUTE;
      const late = now - (settleAt - P.decideBeforeMs);
      if (late < SETTLE_LAG_MS || late >= LOOK_MS || this.#done.has(settleAt)) continue;
      times.add(settleAt);
      if (Math.abs(q.fundingRate) < P.minRate) continue;
      const key = `${q.assetId}|${settleAt}`;
      const seen = due.get(key);
      const conflict =
        seen !== undefined && (seen.conflict || Math.sign(seen.rate) !== Math.sign(q.fundingRate));
      if (seen && Math.abs(seen.rate) >= Math.abs(q.fundingRate)) seen.conflict = conflict;
      else
        due.set(key, {
          asset: q.asset,
          assetId: q.assetId,
          settleAt,
          rate: q.fundingRate,
          exchange: q.exchange,
          symbol: q.symbol,
          hours: q.fundingHours,
          conflict,
        });
    }
    for (const t of times) this.#done.add(t);
    for (const t of this.#done) if (t < now - 2 * HOUR) this.#done.delete(t);
    return [...due.values()].sort((a, b) => Math.abs(b.rate) - Math.abs(a.rate));
  }
}
