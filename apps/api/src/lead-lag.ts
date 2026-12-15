import { leadLagStatsByAsset } from '@mip/analytics';
import { isExchangeId, type LeadLagStats, type LeadLagStatsResponse } from '@mip/core';
import type { PrismaClient } from '@mip/db';

export interface LeadLagSource {
  stats(hours: number, now?: number): Promise<LeadLagStatsResponse>;
}

/** Per-coin lead-lag statistics from `lead_lag_moves` (written by the collector, Stage 7, 4.4). */
export function createLeadLagSource(prisma: PrismaClient): LeadLagSource {
  return {
    async stats(hours, now = Date.now()) {
      const rows = await prisma.leadLagMove.findMany({
        where: { ts: { gte: new Date(now - hours * 3_600_000) } },
        select: { assetId: true, asset: true, venues: true },
      });
      return leadLagResponse(
        rows.map((r) => ({
          ...r,
          venues: (r.venues ?? []) as unknown as Parameters<typeof leadLagStatsByAsset>[0][number]['venues'],
        })),
        hours,
        now,
      );
    },
  };
}

export function leadLagResponse(
  rows: Parameters<typeof leadLagStatsByAsset>[0],
  hours: number,
  now: number,
): LeadLagStatsResponse {
  const assets: LeadLagStats[] = [...leadLagStatsByAsset(rows).values()]
    .map((x) => ({
      asset: x.asset,
      hours,
      moves: x.moves,
      clear: x.clear,
      unclear: x.unclear,
      solo: x.solo,
      venues: x.venues
        .filter((v) => isExchangeId(v.exchange))
        .map((v) => ({ ...v, exchange: v.exchange as LeadLagStats['venues'][number]['exchange'] })),
    }))
    .sort((a, b) => b.moves - a.moves || a.asset.localeCompare(b.asset));
  return { hours, generatedAt: now, moves: rows.length, assets };
}
