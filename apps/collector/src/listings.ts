import type { ExchangeId, InstrumentInfo, Logger, MarketsBootstrap } from '@mip/core';
import type { PrismaClient } from '@mip/db';

/**
 * Stage 7, Phase 4.2 (Bot 9): new listings and delistings, found by comparing each exchange's
 * tradable instrument list (loaded at start and on every 15-minute re-sync) with the instruments
 * seen before (`instrument_listings`). The engine's listings bot reads the table.
 */

/** One instrument as remembered in `instrument_listings`. */
export interface KnownListing {
  symbol: string;
  delistedAt: number | null;
}

export interface ListingDiff {
  /** Nothing is known for the exchange yet: store every instrument as already listed (`seeded`). */
  seed: boolean;
  /** Symbols never seen before. */
  added: InstrumentInfo[];
  /** Symbols seen before, delisted, and tradable again (announced like a new listing). */
  relisted: InstrumentInfo[];
  /** Listed symbols missing from the list. */
  removed: string[];
  /**
   * Too many symbols vanished at once to be believable (a truncated or failed response): the
   * removals are not applied.
   */
  suspicious: boolean;
}

/** More than this many listed symbols vanishing in one list (and more than the share below) is suspicious. */
export const MAX_REMOVED_ABS = 5;
export const MAX_REMOVED_SHARE = 0.1;

export function diffListings(
  known: readonly KnownListing[],
  current: readonly InstrumentInfo[],
): ListingDiff {
  const bySymbol = new Map(known.map((k) => [k.symbol, k]));
  const now = new Set(current.map((i) => i.symbol));
  const added: InstrumentInfo[] = [];
  const relisted: InstrumentInfo[] = [];
  for (const i of current) {
    const k = bySymbol.get(i.symbol);
    if (!k) added.push(i);
    else if (k.delistedAt !== null) relisted.push(i);
  }
  const listed = known.filter((k) => k.delistedAt === null);
  const removed = listed.filter((k) => !now.has(k.symbol)).map((k) => k.symbol);
  const suspicious =
    removed.length > MAX_REMOVED_ABS && removed.length > MAX_REMOVED_SHARE * Math.max(1, listed.length);
  return { seed: known.length === 0, added, relisted, removed, suspicious };
}

export interface ListingChanges {
  exchange: ExchangeId;
  now: number;
  /** New rows; `seeded` true for the first list of an exchange. */
  insert: { instrument: InstrumentInfo; seeded: boolean }[];
  relist: InstrumentInfo[];
  delist: { symbol: string; tracked: boolean }[];
  /** Every symbol in the list (lastSeenAt). */
  seen: string[];
}

export interface ListingStore {
  load(exchange: ExchangeId): Promise<KnownListing[]>;
  apply(changes: ListingChanges): Promise<void>;
  /** Instruments first seen (not seeded, still listed) since `since`: re-joined to the universe on restart. */
  recent(since: number): Promise<{ exchange: ExchangeId; symbol: string; firstSeenAt: number }[]>;
  /** Deletes delisted rows older than `before`; returns how many. */
  purge(before: number): Promise<number>;
}

export interface ListingTrackerOptions {
  store: ListingStore;
  logger: Logger;
  /** Whether an instrument is in the monitored universe now (for delistings). */
  isTracked: (exchange: ExchangeId, symbol: string) => boolean;
  /** New (or relisted) instruments of an exchange, with the load they came from. */
  onListed: (exchange: ExchangeId, instruments: InstrumentInfo[], boot: MarketsBootstrap | undefined) => void;
  now?: () => number;
}

/** Keeps `instrument_listings` in step with each exchange's instrument list. */
export class ListingTracker {
  readonly #o: ListingTrackerOptions;
  readonly #log: Logger;
  readonly #known = new Map<ExchangeId, Map<string, KnownListing>>();
  readonly #chains = new Map<ExchangeId, Promise<void>>();
  readonly #failing = new Set<ExchangeId>();

  constructor(o: ListingTrackerOptions) {
    this.#o = o;
    this.#log = o.logger.child({ component: 'listings' });
  }

  /** An exchange's instrument list arrived (sink hook). Updates run one at a time per exchange. */
  update(exchange: ExchangeId, list: InstrumentInfo[], boot?: MarketsBootstrap): Promise<void> {
    const next = (this.#chains.get(exchange) ?? Promise.resolve())
      .then(() => this.#update(exchange, list, boot))
      .catch((err: Error) => {
        if (!this.#failing.has(exchange))
          this.#log.warn({ exchange, err: err.message }, 'listing check failed');
        this.#failing.add(exchange);
      });
    this.#chains.set(exchange, next);
    return next;
  }

  async #update(exchange: ExchangeId, list: InstrumentInfo[], boot?: MarketsBootstrap): Promise<void> {
    const now = (this.#o.now ?? Date.now)();
    let known = this.#known.get(exchange);
    if (!known) {
      known = new Map((await this.#o.store.load(exchange)).map((k) => [k.symbol, k]));
      this.#known.set(exchange, known);
    }
    const d = diffListings([...known.values()], list);
    if (d.suspicious)
      this.#log.warn(
        { exchange, vanished: d.removed.length, listed: list.length },
        'many instruments left the list at once; not treated as delistings',
      );
    const delist = d.suspicious
      ? []
      : d.removed.map((symbol) => ({ symbol, tracked: this.#o.isTracked(exchange, symbol) }));
    await this.#o.store.apply({
      exchange,
      now,
      insert: d.added.map((instrument) => ({ instrument, seeded: d.seed })),
      relist: d.relisted,
      delist,
      seen: list.map((i) => i.symbol),
    });
    this.#failing.delete(exchange);
    for (const i of [...d.added, ...d.relisted]) known.set(i.symbol, { symbol: i.symbol, delistedAt: null });
    for (const x of delist) known.set(x.symbol, { symbol: x.symbol, delistedAt: now });
    if (d.seed) {
      this.#log.info(
        { exchange, instruments: list.length },
        'instrument list stored (first time; not announced)',
      );
      return;
    }
    const fresh = [...d.added, ...d.relisted];
    if (fresh.length > 0) {
      this.#log.info({ exchange, symbols: fresh.map((i) => i.symbol) }, 'new listings');
      this.#o.onListed(exchange, fresh, boot);
    }
    if (delist.length > 0) this.#log.info({ exchange, symbols: delist.map((x) => x.symbol) }, 'delistings');
  }
}

export function prismaListingStore(prisma: PrismaClient): ListingStore {
  return {
    async load(exchange) {
      const rows = await prisma.instrumentListing.findMany({
        where: { exchange },
        select: { symbol: true, delistedAt: true },
      });
      return rows.map((r) => ({ symbol: r.symbol, delistedAt: r.delistedAt?.getTime() ?? null }));
    },
    async apply(c) {
      const at = new Date(c.now);
      const ops = [];
      if (c.insert.length > 0)
        ops.push(
          prisma.instrumentListing.createMany({
            data: c.insert.map(({ instrument: i, seeded }) => ({
              exchange: c.exchange,
              symbol: i.symbol,
              asset: i.asset,
              multiplier: i.multiplier,
              firstSeenAt: at,
              lastSeenAt: at,
              launchTime: i.launchTime ? new Date(i.launchTime) : null,
              seeded,
            })),
            skipDuplicates: true,
          }),
        );
      for (const i of c.relist)
        ops.push(
          prisma.instrumentListing.update({
            where: { exchange_symbol: { exchange: c.exchange, symbol: i.symbol } },
            data: {
              firstSeenAt: at,
              lastSeenAt: at,
              seeded: false,
              delistedAt: null,
              delistedTracked: false,
              launchTime: i.launchTime ? new Date(i.launchTime) : null,
            },
          }),
        );
      for (const x of c.delist)
        ops.push(
          prisma.instrumentListing.update({
            where: { exchange_symbol: { exchange: c.exchange, symbol: x.symbol } },
            data: { delistedAt: at, delistedTracked: x.tracked },
          }),
        );
      ops.push(
        prisma.instrumentListing.updateMany({
          where: { exchange: c.exchange, symbol: { in: c.seen }, delistedAt: null },
          data: { lastSeenAt: at },
        }),
      );
      await prisma.$transaction(ops);
    },
    async recent(since) {
      const rows = await prisma.instrumentListing.findMany({
        where: { seeded: false, delistedAt: null, firstSeenAt: { gte: new Date(since) } },
        select: { exchange: true, symbol: true, firstSeenAt: true },
      });
      return rows.map((r) => ({
        exchange: r.exchange as ExchangeId,
        symbol: r.symbol,
        firstSeenAt: r.firstSeenAt.getTime(),
      }));
    },
    async purge(before) {
      const r = await prisma.instrumentListing.deleteMany({
        where: { delistedAt: { lt: new Date(before) } },
      });
      return r.count;
    },
  };
}
