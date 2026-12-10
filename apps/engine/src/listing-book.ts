import { isExchangeId, type ExchangeId } from '@mip/core';
import type { PrismaClient } from '@mip/db';

/** One row of `instrument_listings`, as the New Listings bot needs it (Stage 7, Phase 4.2). */
export interface ListingRow {
  exchange: ExchangeId;
  symbol: string;
  asset: string;
  multiplier: number;
  firstSeenAt: number;
  launchTime: number | null;
  delistedAt: number | null;
  /** The instrument was streamed (in the universe) when it left the exchange's list. */
  delistedTracked: boolean;
}

export interface ListingSource {
  /** Listings first seen since `listedSince` (never the seeded first list), and delistings since `delistedSince`. */
  load(listedSince: number, delistedSince: number): Promise<ListingRow[]>;
}

export function prismaListingSource(prisma: PrismaClient): ListingSource {
  return {
    async load(listedSince, delistedSince) {
      const rows = await prisma.instrumentListing.findMany({
        where: {
          OR: [
            { seeded: false, firstSeenAt: { gte: new Date(listedSince) } },
            { delistedAt: { gte: new Date(delistedSince) } },
          ],
        },
      });
      return rows
        .filter((r) => isExchangeId(r.exchange))
        .map((r) => ({
          exchange: r.exchange as ExchangeId,
          symbol: r.symbol,
          asset: r.asset,
          multiplier: r.multiplier,
          firstSeenAt: r.firstSeenAt.getTime(),
          launchTime: r.launchTime?.getTime() ?? null,
          delistedAt: r.delistedAt?.getTime() ?? null,
          delistedTracked: r.delistedTracked,
        }));
    },
  };
}

/**
 * Recent listings and delistings recorded by the collector (it diffs every instrument list it
 * loads). Re-read every 30 s: the list changes at most every 15 minutes per exchange.
 */
export class ListingBook {
  #rows: ListingRow[] = [];
  #loadedAt = 0;

  constructor(private readonly source: ListingSource) {}

  get loadedAt(): number {
    return this.#loadedAt;
  }

  rows(): readonly ListingRow[] {
    return this.#rows;
  }

  async refresh(now: number, listedHours: number, delistedHours: number): Promise<number> {
    this.#rows = await this.source.load(now - listedHours * 3_600_000, now - delistedHours * 3_600_000);
    this.#loadedAt = now;
    return this.#rows.length;
  }
}
