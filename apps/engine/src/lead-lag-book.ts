import { leadLagStatsByAsset } from '@mip/analytics';
import { isExchangeId, type LeadLagMoveVenue, type LeadLagStats } from '@mip/core';
import type { PrismaClient } from '@mip/db';

export interface LeadLagMoveRow {
  assetId: string;
  asset: string;
  leader: string;
  venues: Pick<LeadLagMoveVenue, 'exchange' | 'delayMs'>[];
}

export interface LeadLagSource {
  load(since: number): Promise<LeadLagMoveRow[]>;
}

export function prismaLeadLagSource(prisma: PrismaClient): LeadLagSource {
  return {
    async load(since) {
      const rows = await prisma.leadLagMove.findMany({
        where: { ts: { gte: new Date(since) } },
        select: { assetId: true, asset: true, leader: true, venues: true },
      });
      return rows.map((r) => ({ ...r, venues: (r.venues ?? []) as unknown as LeadLagMoveRow['venues'] }));
    },
  };
}

/**
 * Stage 7, Phase 4.4: per-coin lead-lag statistics over the stored moves of the last `hours` (who
 * moves first, the others' median delay). Used by the lead-lag bot and Spread's reliability notes.
 */
export class LeadLagBook {
  #stats = new Map<string, LeadLagStats>();
  #loadedAt = 0;

  constructor(private readonly source: LeadLagSource) {}

  get loadedAt(): number {
    return this.#loadedAt;
  }

  async refresh(now: number, hours: number): Promise<number> {
    const rows = await this.source.load(now - hours * 3_600_000);
    this.#stats = buildLeadLagStats(rows, hours);
    this.#loadedAt = now;
    return rows.length;
  }

  stats(assetId: string): LeadLagStats | null {
    return this.#stats.get(assetId) ?? null;
  }

  all(): LeadLagStats[] {
    return [...this.#stats.values()];
  }
}

export function buildLeadLagStats(rows: readonly LeadLagMoveRow[], hours: number): Map<string, LeadLagStats> {
  const out = new Map<string, LeadLagStats>();
  for (const [assetId, x] of leadLagStatsByAsset(rows))
    out.set(assetId, {
      asset: x.asset,
      hours,
      moves: x.moves,
      venues: x.venues
        .filter((v) => isExchangeId(v.exchange))
        .map((v) => ({ ...v, exchange: v.exchange as LeadLagStats['venues'][number]['exchange'] })),
    });
  return out;
}

/**
 * A note for Spread when one leg usually trails the other on this coin by more than `minDelayMs`:
 * the gap may be the delay, not a price difference. Null without enough moves (5) or a clear lag.
 */
export function laggingLegNote(
  stats: LeadLagStats | null,
  a: string,
  b: string,
  minDelayMs = 300,
): { slow: string; fast: string; delayMs: number; moves: number } | null {
  if (!stats || stats.moves < 5) return null;
  const va = stats.venues.find((v) => v.exchange === a);
  const vb = stats.venues.find((v) => v.exchange === b);
  if (!va || !vb) return null;
  const ledA = va.moves > 0 ? va.led / va.moves : 0;
  const ledB = vb.moves > 0 ? vb.led / vb.moves : 0;
  const [slow, fast] = ledA < ledB ? [va, vb] : [vb, va];
  const d = slow.medianDelayMs;
  if (
    d === null ||
    d < minDelayMs ||
    slow.led / Math.max(1, slow.moves) >= fast.led / Math.max(1, fast.moves)
  )
    return null;
  return { slow: slow.exchange, fast: fast.exchange, delayMs: d, moves: stats.moves };
}
