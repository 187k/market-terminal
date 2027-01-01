// The market as it was known at a past moment. Every source takes the replayed clock and returns only
// what could have been stored by then, so neither a scanner nor a strategy can see the future.
import { buildView, type MarketView } from '@mip/bus';
import {
  available,
  MARKET_FIELDS,
  SCANNER_IDS,
  parseScannerSettings,
  unavailable,
  type ExchangeId,
  type InstrumentInfo,
  type MarketField,
  type ScannerId,
  type UniverseInfo,
} from '@mip/core';
import type { PrismaClient } from '@mip/db';
import type { FlowSource } from '../../apps/engine/src/flow-book.js';
import type { HistorySource } from '../../apps/engine/src/history.js';
import { prismaLiquidationSource, type LiquidationSource } from '../../apps/engine/src/liquidation-book.js';

const MINUTE = 60_000;
/**
 * From the start of a trade-flow minute until a decision may use it: the minute itself. It is stored about
 * ten seconds after it ends and read by the engine within another 15 (measured 2027-01-01), and a decision
 * is made `DECISION_LAG_MS` after the minute it belongs to.
 */
export const FLOW_LAG_MS = MINUTE;
/** Candles are synced every five minutes. */
export const CANDLE_LAG_MS = 6 * MINUTE;
const LIQUIDATION_LAG_MS = 5_000;

export interface Clock {
  now: number;
}

export function pastHistory(prisma: PrismaClient, clock: Clock): HistorySource {
  return {
    async since(after, exchange) {
      const rows = await prisma.marketSnapshot.findMany({
        where: { ts: { gt: new Date(after), lte: new Date(clock.now) }, ...(exchange ? { exchange } : {}) },
        orderBy: { ts: 'asc' },
      });
      return rows.map((r) => ({
        ...r,
        ts: r.ts.getTime(),
        nextFundingTime: r.nextFundingTime?.getTime() ?? null,
      }));
    },
  };
}

export function pastFlow(prisma: PrismaClient, clock: Clock): FlowSource {
  return {
    async since(after) {
      const rows = await prisma.tradeFlow1m.findMany({
        where: { openTime: { gt: new Date(after), lte: new Date(clock.now - FLOW_LAG_MS) } },
        orderBy: { openTime: 'asc' },
      });
      return rows.map((r) => ({ ...r, openTime: r.openTime.getTime() }));
    },
  };
}

export function pastLiquidations(prisma: PrismaClient, clock: Clock): LiquidationSource {
  const live = prismaLiquidationSource(prisma);
  return {
    async events(afterId, since) {
      const visible = new Date(clock.now - LIQUIDATION_LAG_MS);
      const rows = await prisma.liquidation.findMany({
        where: {
          ts: { gte: new Date(since), lte: visible },
          ...(afterId === null ? {} : { id: { gt: afterId } }),
        },
        orderBy: { id: 'asc' },
      });
      return rows.map((r) => ({
        id: r.id,
        event: {
          ...r,
          ts: r.ts.getTime(),
          side: r.side === 'short' ? ('short' as const) : ('long' as const),
        },
      }));
    },
    async feedMinutes(since) {
      const rows = await prisma.liquidationFeedMinute.findMany({
        where: { ts: { gte: new Date(since), lte: new Date(clock.now - MINUTE) } },
      });
      return rows.map((r) => ({ exchange: r.exchange, ts: r.ts.getTime() }));
    },
    async buckets(since) {
      const all = await live.buckets(since);
      const done = (ts: number) => ts + 5 * MINUTE <= clock.now;
      return { covered: all.covered.filter(done), totals: all.totals.filter((t) => done(t.ts)) };
    },
  };
}

// --- Market view ----------------------------------------------------------------------------------

export interface Reference {
  /**
   * Coins and their contracts. Only the newest mapping is stored (`instruments`); the universe history
   * holds the coin ranking, not the contracts.
   */
  universe: UniverseInfo;
  instruments: Partial<Record<ExchangeId, InstrumentInfo[]>>;
}

/** Groups contracts by coin. Throws when no coin trades on two exchanges: nothing could be compared. */
export function universeFrom(
  rows: readonly { exchange: string; symbol: string; assetId: string; asset: string }[],
): UniverseInfo {
  const assets = new Map<string, UniverseInfo['assets'][number]>();
  for (const r of rows) {
    let a = assets.get(r.assetId);
    if (!a) {
      a = {
        id: r.assetId,
        symbol: r.asset,
        name: r.asset,
        rank: assets.size + 1,
        marketCapRank: null,
        marketCapUsd: null,
        priceUsd: null,
        instruments: [],
      };
      assets.set(r.assetId, a);
    }
    a.instruments.push({ exchange: r.exchange as ExchangeId, symbol: r.symbol });
  }
  const list = [...assets.values()];
  if (!list.some((a) => new Set(a.instruments.map((i) => i.exchange)).size > 1))
    throw new Error('the stored instruments do not connect any coin across exchanges');
  return {
    source: 'coingecko',
    builtAt: 0,
    size: list.length,
    problems: [],
    warnings: [],
    assets: list,
  };
}

export async function loadReference(prisma: PrismaClient): Promise<Reference> {
  const rows = await prisma.instrument.findMany();
  const instruments: Reference['instruments'] = {};
  for (const r of rows) {
    const ex = r.exchange as ExchangeId;
    (instruments[ex] ??= []).push({
      exchange: ex,
      symbol: r.symbol,
      base: r.base,
      asset: r.asset,
      quote: r.quote,
      multiplier: r.multiplier,
      contractSize: r.contractSize,
      tickSize: r.tickSize,
      maxLeverage:
        r.maxLeverage === null
          ? unavailable('not_provided')
          : available(r.maxLeverage, r.updatedAt.getTime()),
      indexKind: r.indexKind as InstrumentInfo['indexKind'],
      launchTime: r.launchTime?.getTime() ?? null,
      url: r.url,
    } as InstrumentInfo);
  }
  return { universe: universeFrom(rows), instruments };
}

type SnapshotRow = Awaited<ReturnType<PrismaClient['marketSnapshot']['findMany']>>[number];

/** The engine's own view, built from one minute of stored snapshots. Fields never stored stay unknown. */
export function viewFrom(rows: readonly SnapshotRow[], ref: Reference, at: number): MarketView {
  const by = new Map<ExchangeId, SnapshotRow[]>();
  for (const r of rows) {
    const ex = r.exchange as ExchangeId;
    const list = by.get(ex);
    if (list) list.push(r);
    else by.set(ex, [r]);
  }
  const value = (r: SnapshotRow): Partial<Record<MarketField, number | null>> => ({
    last: r.last,
    mark: r.mark,
    bid: r.bid,
    ask: r.ask,
    bidSize: r.bidSize,
    askSize: r.askSize,
    openInterest: r.openInterest,
    fundingRate: r.fundingRate,
    fundingIntervalHours: r.fundingInterval,
    nextFundingTime: r.nextFundingTime?.getTime() ?? null,
    turnover24h: r.turnover24h,
  });
  return buildView(
    [...by].map(([exchange, list]) => ({
      exchange,
      ts: at,
      rows: list.map((r) => {
        const v = value(r);
        return {
          symbol: r.symbol,
          fields: Object.fromEntries(
            MARKET_FIELDS.map((f) => [f, v[f] == null ? unavailable('not_received') : available(v[f], at)]),
          ) as MarketView['rows'][number]['fields'],
        };
      }),
    })),
    { ts: at, instruments: ref.instruments, capabilities: {} },
    ref.universe,
    at,
  );
}

/** Scanner settings as stored now: the history of changes is not kept. */
export async function loadSettings(prisma: PrismaClient): Promise<Map<ScannerId, Record<string, unknown>>> {
  const rows = await prisma.scannerSetting.findMany();
  const out = new Map<ScannerId, Record<string, unknown>>();
  for (const id of SCANNER_IDS) {
    const parsed = parseScannerSettings(id, rows.find((r) => r.scanner === id)?.settings ?? {});
    const used = parsed.ok ? parsed : parseScannerSettings(id, {});
    if (used.ok) out.set(id, used.settings as Record<string, unknown>);
  }
  return out;
}
