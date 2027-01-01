import { CHANNELS, readUniverse, type Redis } from '@mip/bus';
import {
  SIM_DELAYS_SEC,
  SIM_RULES,
  tierOf,
  type ExchangeId,
  type MarketKind,
  type SimDelaySec,
  type SimFeeSource,
  type SimFillSource,
  type SimLiveDto,
  type SimOverviewDto,
  type SimSide,
  type SimSkipReason,
  type SimTradeDetailDto,
  type SimTradeDto,
  type SimTradesResponse,
  type SimVariantDetailDto,
} from '@mip/core';
import {
  buildSimDetail,
  buildSimReport,
  loadSimCoverage,
  loadSimReport,
  type Prisma,
  type PrismaClient,
  type ReportVariant,
} from '@mip/db';
import { createSimLive } from './sim-live.js';

export interface SimTradeQuery {
  variant?: string;
  delaySec?: number;
  status?: 'open' | 'closed' | 'failed';
  limit: number;
  /** Trade id: only older trades. */
  before?: string;
}

/** Demo page (Stage 8): reads the simulator's ledger; the only thing it can change is start / stop. */
export interface SimSource {
  overview(): Promise<SimOverviewDto>;
  /** Null for an unknown variant. */
  variant(id: string, delaySec: number): Promise<SimVariantDetailDto | null>;
  trades(q: SimTradeQuery): Promise<SimTradesResponse>;
  trade(id: string): Promise<SimTradeDetailDto | null>;
  /** Live tab: everything that is going on right now, for one entry delay. */
  live(delaySec: SimDelaySec): Promise<SimLiveDto>;
  /** False for an unknown variant. */
  setEnabled(id: string, enabled: boolean): Promise<boolean>;
}

/** The bootstrap over all trades takes a moment; results change only when a trade closes. */
const CACHE_MS = 15_000;
const HOLDING_CACHE_MS = 10 * 60_000;
const VARIANT_ID = /^[A-Z0-9-]{1,20}$/;
export const isVariantId = (id: string) => VARIANT_ID.test(id);

const listSelect = {
  id: true,
  variantId: true,
  version: true,
  asset: true,
  status: true,
  openedAt: true,
  closedAt: true,
  exitReason: true,
  notionalUsd: true,
  netUsd: true,
  provisional: true,
  flags: true,
  account: { select: { delaySec: true } },
  legs: { orderBy: { legNo: 'asc' }, select: { exchange: true, symbol: true, market: true, side: true } },
} as const satisfies Prisma.SimTradeSelect;

function toDto(t: Prisma.SimTradeGetPayload<{ select: typeof listSelect }>): SimTradeDto {
  return {
    id: t.id.toString(),
    variantId: t.variantId,
    version: t.version,
    delaySec: t.account.delaySec,
    asset: t.asset,
    status: t.status as SimTradeDto['status'],
    legs: t.legs.map((l) => ({
      exchange: l.exchange as ExchangeId,
      symbol: l.symbol,
      market: l.market as MarketKind,
      side: l.side as SimSide,
    })),
    openedAt: t.openedAt.getTime(),
    closedAt: t.closedAt?.getTime() ?? null,
    exitReason: t.exitReason,
    notional: Number(t.notionalUsd),
    net: t.netUsd === null ? null : Number(t.netUsd),
    provisional: t.provisional,
    flags: t.flags as string[],
  };
}

export function createSimSource(prisma: PrismaClient, redis: Redis, now: () => number = Date.now): SimSource {
  let report: { at: number; value: Promise<ReportVariant[]> } | null = null;
  const load = () => {
    if (!report || now() - report.at > CACHE_MS) {
      const value = loadSimReport(prisma);
      report = { at: now(), value };
      // A failed read must not stay in the cache.
      value.catch(() => (report = null));
    }
    return report.value;
  };
  let holding: { at: number; value: SimOverviewDto['holding'] } | null = null;
  const loadHolding = async (since: number | null) => {
    if (since === null) return null;
    if (!holding || now() - holding.at > HOLDING_CACHE_MS)
      holding = { at: now(), value: await holdingReturns(prisma, redis, since, now()) };
    return holding.value;
  };

  return {
    live: createSimLive(prisma, redis, now),

    async overview() {
      const [variants, coverage] = await Promise.all([load(), loadSimCoverage(prisma, now())]);
      return {
        ts: now(),
        startBalance: SIM_RULES.startBalanceUsd,
        notional: SIM_RULES.notionalUsd,
        variants: buildSimReport(variants, now()),
        coverage,
        holding: await loadHolding(coverage.since).catch(() => null),
      };
    },

    async variant(id, delaySec) {
      const variants = await load();
      const v = variants.find((x) => x.id === id);
      const dto = v && buildSimReport(variants, now()).find((x) => x.id === id);
      if (!v || !dto) return null;
      const account = v.accounts.find((a) => a.delaySec === delaySec);
      const reasons = account
        ? await prisma.simIntent.groupBy({
            by: ['skipReason', 'detail'],
            where: { accountId: account.id, status: 'skipped' },
            _count: { _all: true },
            orderBy: { _count: { id: 'desc' } },
            take: 30,
          })
        : [];
      return buildSimDetail(
        v,
        dto,
        delaySec,
        reasons.map((r) => ({
          reason: (r.skipReason ?? 'rule') as SimSkipReason,
          detail: r.detail ?? '',
          count: r._count._all,
        })),
      );
    },

    async trades(q) {
      const rows = await prisma.simTrade.findMany({
        where: {
          ...(q.variant ? { variantId: q.variant } : {}),
          ...(q.delaySec !== undefined ? { account: { delaySec: q.delaySec } } : {}),
          ...(q.status ? { status: q.status } : {}),
          ...(q.before ? { id: { lt: BigInt(q.before) } } : {}),
        },
        orderBy: { id: 'desc' },
        take: q.limit + 1,
        select: listSelect,
      });
      const page = rows.slice(0, q.limit).map(toDto);
      return { trades: page, next: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null };
    },

    async trade(id) {
      const t = await prisma.simTrade.findUnique({
        where: { id: BigInt(id) },
        include: {
          account: { select: { delaySec: true } },
          legs: {
            orderBy: { legNo: 'asc' },
            include: { fills: true, funding: { orderBy: { settleAt: 'asc' } } },
          },
          controls: { select: { kind: true, netPct: true } },
        },
      });
      if (!t) return null;
      const kinds = new Map<string, number[]>();
      for (const c of t.controls) kinds.set(c.kind, [...(kinds.get(c.kind) ?? []), c.netPct]);
      const state = t.state as Record<string, unknown>;
      return {
        ...toDto(t),
        reason: t.reason,
        decidedAt: t.decidedAt.getTime(),
        plannedAt: t.plannedAt.getTime(),
        expiresAt: t.expiresAt?.getTime() ?? null,
        stop: t.stopPrice,
        target: t.targetPrice,
        exitDetail: t.exitDetail,
        gross: t.grossUsd === null ? null : Number(t.grossUsd),
        fees: Number(t.feesUsd),
        slippage: Number(t.slippageUsd),
        funding: Number(t.fundingUsd),
        mfePct: t.mfePct,
        maePct: t.maePct,
        btc24hPct: typeof state.btc24hPct === 'number' ? state.btc24hPct : null,
        signal: t.signal as Record<string, unknown> | null,
        legDetails: t.legs.map((l) => ({
          exchange: l.exchange as ExchangeId,
          symbol: l.symbol,
          market: l.market as MarketKind,
          asset: l.asset,
          quote: l.quote,
          side: l.side as SimSide,
          leverage: l.leverage,
          margin: Number(l.marginUsd),
          liquidation: l.liqPrice,
          fills: l.fills
            .sort((a, b) => a.at.getTime() - b.at.getTime())
            .map((f) => ({
              kind: f.kind as 'open' | 'close',
              at: f.at.getTime(),
              price: f.price,
              qty: f.qty,
              notional: Number(f.notionalUsd),
              feeRate: f.feeRate,
              feeSource: f.feeSource as SimFeeSource,
              fee: Number(f.feeUsd),
              slippagePct: f.slippagePct,
              slippage: Number(f.slippageUsd),
              source: f.source as SimFillSource,
            })),
          funding: l.funding.map((f) => ({
            at: f.settleAt.getTime(),
            status: f.status as 'pending' | 'done' | 'missing',
            rate: f.rate,
            amount: f.amountUsd === null ? null : Number(f.amountUsd),
          })),
          venues: l.alternatives as unknown as SimTradeDetailDto['legDetails'][number]['venues'],
        })),
        controls: [...kinds].map(([kind, xs]) => ({
          kind,
          count: xs.length,
          meanNetPct: xs.reduce((a, b) => a + b, 0) / xs.length,
        })),
        controlsNote: t.controlsNote,
      };
    },

    async setEnabled(id, enabled) {
      const { count } = await prisma.simVariant.updateMany({ where: { id }, data: { enabled } });
      if (count === 0) return false;
      report = null;
      await redis.publish(CHANNELS.simVariants, id);
      return true;
    },
  };
}

/** Buy and hold since `since`: BTC, and equal parts of the tier-1 coins, on Bybit's prices. */
async function holdingReturns(
  prisma: PrismaClient,
  redis: Redis,
  since: number,
  now: number,
): Promise<SimOverviewDto['holding']> {
  const universe = await readUniverse(redis);
  const symbols = (universe?.assets ?? [])
    .filter((a) => tierOf(a) === '1')
    .flatMap((a) =>
      a.instruments.filter((i) => i.exchange === 'bybit').map((i) => ({ asset: a.symbol, symbol: i.symbol })),
    );
  if (symbols.length === 0) return null;
  const list = symbols.map((s) => s.symbol);
  type Row = { symbol: string; close: number };
  const first = await prisma.$queryRaw<Row[]>`
    SELECT DISTINCT ON ("symbol") "symbol", "close" FROM "candles_1m"
    WHERE "exchange" = 'bybit' AND "symbol" = ANY(${list})
      AND "openTime" >= ${new Date(since)} AND "openTime" < ${new Date(since + 15 * 60_000)}
    ORDER BY "symbol", "openTime"`;
  // Minute candles are kept for 35 days; older starts come from the hourly bars.
  const start =
    first.length > 0
      ? first
      : await prisma.$queryRaw<Row[]>`
          SELECT DISTINCT ON ("symbol") "symbol", "close" FROM "market_bars"
          WHERE "exchange" = 'bybit' AND "resolution" = 60 AND "symbol" = ANY(${list}) AND "close" IS NOT NULL
            AND "ts" >= ${new Date(since)} AND "ts" < ${new Date(since + 6 * 3_600_000)}
          ORDER BY "symbol", "ts"`;
  const last = await prisma.$queryRaw<Row[]>`
    SELECT DISTINCT ON ("symbol") "symbol", "close" FROM "candles_1m"
    WHERE "exchange" = 'bybit' AND "symbol" = ANY(${list}) AND "openTime" >= ${new Date(now - 3_600_000)}
    ORDER BY "symbol", "openTime" DESC`;
  const from = new Map(start.map((r) => [r.symbol, r.close]));
  const returns = new Map<string, number>();
  for (const r of last) {
    const a = from.get(r.symbol);
    if (a && a > 0) returns.set(r.symbol, (r.close / a - 1) * 100);
  }
  if (returns.size === 0) return null;
  const btc = symbols.find((s) => s.asset === 'BTC');
  return {
    since,
    btcPct: btc ? (returns.get(btc.symbol) ?? null) : null,
    basketPct: [...returns.values()].reduce((a, b) => a + b, 0) / returns.size,
    coins: returns.size,
  };
}

/** Validates `delay`; undefined when absent, null when it is not one of the three delays. */
export function parseDelay(raw: string | undefined): SimDelaySec | undefined | null {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return SIM_DELAYS_SEC.find((d) => raw.trim() !== '' && d === n) ?? null;
}
