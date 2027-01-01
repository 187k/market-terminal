import { moneyText, parseMoney, type GapCandle } from '@mip/analytics';
import { Prisma, type PrismaClient } from '@mip/db';
import {
  canonicalJson,
  SIM_DELAYS_SEC,
  SIM_RULES,
  type ExchangeId,
  type MarketKind,
  type ScannerId,
  type SimFeeSource,
  type SimFillSource,
  type SimFlag,
  type SimPlan,
  type SimSide,
  type SimSkipReason,
} from '@mip/core';
import type { CoverageStore } from './coverage.js';
import type { DayFigures } from './daily-report.js';
import type { ActiveVariant } from './director.js';
import type {
  Account,
  Closing,
  Fill,
  FundingBooking,
  Intent,
  Leg,
  NewIntent,
  NewTrade,
  PendingFunding,
  ProvisionalTrade,
  SimStore,
  Trade,
} from './model.js';
import type { VariantDef } from './registry.js';
import { paramsHash } from './registry.js';
import type { Trigger, TriggerSource } from './trigger-feed.js';

const json = (v: unknown) => (v ?? {}) as Prisma.InputJsonValue;
const date = (ms: number | null) => (ms === null ? null : new Date(ms));
const money = (d: Prisma.Decimal) => parseMoney(d.toFixed(8));
const MARK_MAX_AGE_MS = 5 * 60_000;
const CURSOR_KEY = 'trigger-cursor';
const CURRENT_KEY = 'current-versions';

const fillData = (kind: 'open' | 'close', f: Fill) => ({
  kind,
  at: new Date(f.at),
  price: f.price,
  qty: f.qty,
  mid: f.mid,
  fx: f.fx,
  notionalUsd: moneyText(f.notional),
  feeRate: f.feeRate,
  feeSource: f.feeSource,
  feeUsd: moneyText(f.fee),
  slippagePct: f.slippagePct,
  slippageUsd: moneyText(f.slippage),
  source: f.source,
  bookTs: date(f.bookTs),
  levels: json(f.levels),
});

const tradeInclude = {
  legs: { orderBy: { legNo: 'asc' }, include: { fills: true, funding: true } },
} as const;
type TradeRow = Prisma.SimTradeGetPayload<{ include: typeof tradeInclude }>;

function toTrade(r: TradeRow): Trade {
  return {
    id: r.id.toString(),
    accountId: r.accountId,
    variantId: r.variantId,
    version: r.version,
    asset: r.asset,
    openedAt: r.openedAt.getTime(),
    stop: r.stopPrice,
    target: r.targetPrice,
    expiresAt: r.expiresAt?.getTime() ?? null,
    notional: money(r.notionalUsd),
    fees: money(r.feesUsd),
    slippage: money(r.slippageUsd),
    funding: money(r.fundingUsd),
    mfePct: r.mfePct,
    maePct: r.maePct,
    flags: new Set(r.flags as unknown as SimFlag[]),
    checkedAt: r.checkedAt.getTime(),
    state: r.state as Record<string, unknown>,
    legs: r.legs.map((l): Leg => {
      const f = l.fills.find((x) => x.kind === 'open');
      if (!f) throw new Error(`virtual trade ${r.id} has a leg without an opening fill`);
      return {
        id: l.id.toString(),
        exchange: l.exchange as ExchangeId,
        symbol: l.symbol,
        market: l.market as MarketKind,
        asset: l.asset,
        quote: l.quote,
        side: l.side as SimSide,
        qty: l.qty,
        multiplier: l.multiplier,
        contractSize: l.contractSize,
        leverage: l.leverage,
        margin: money(l.marginUsd),
        maintenanceRate: l.maintenanceRate,
        liqPrice: l.liqPrice,
        nextFundingAt: l.nextFundingAt?.getTime() ?? null,
        fundingHours: l.fundingHours,
        funding: l.funding.reduce((n, x) => n + (x.amountUsd ? money(x.amountUsd) : 0n), 0n),
        open: {
          at: f.at.getTime(),
          price: f.price,
          qty: f.qty,
          mid: f.mid,
          fx: f.fx,
          notional: money(f.notionalUsd),
          feeRate: f.feeRate,
          feeSource: f.feeSource as SimFeeSource,
          fee: money(f.feeUsd),
          slippagePct: f.slippagePct,
          slippage: money(f.slippageUsd),
          source: f.source as SimFillSource,
          bookTs: f.bookTs?.getTime() ?? null,
          levels: f.levels as [number, number][],
        },
      };
    }),
  };
}

type IntentRow = Prisma.SimIntentGetPayload<object>;
const toIntent = (r: IntentRow): Intent => ({
  id: r.id.toString(),
  accountId: r.accountId,
  dedupeKey: r.dedupeKey,
  triggerId: r.triggerId?.toString() ?? null,
  asset: r.asset,
  decidedAt: r.decidedAt.getTime(),
  plannedAt: r.plannedAt.getTime(),
  priority: r.priority,
  plan: r.plan as unknown as SimPlan,
  signal: r.signal,
});

/** The simulator's ledger in PostgreSQL. Every change of a balance is one transaction with its cause. */
export class PrismaSimStore implements SimStore, TriggerSource, CoverageStore {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Creates the variants of the registry and their accounts. A variant whose hash is new gets the next
   * version and fresh accounts; older versions keep their history. Start / stop and the stage belong to
   * the variant, so a new version takes over "stopped" but always begins with exploration.
   */
  async syncVariants(
    defs: readonly VariantDef[],
    settings: ReadonlyMap<ScannerId, Record<string, unknown>>,
    now: number,
  ): Promise<ActiveVariant[]> {
    const out: ActiveVariant[] = [];
    const all = await this.prisma.simVariant.findMany({ orderBy: { version: 'asc' } });
    for (const def of defs) {
      const hash = paramsHash(def, settings);
      const known = all.filter((k) => k.id === def.id);
      let v = known.find((k) => k.paramsHash === hash);
      if (!v) {
        const newest = known.at(-1);
        v = await this.prisma.simVariant.create({
          data: {
            id: def.id,
            version: (newest?.version ?? 0) + 1,
            paramsHash: hash,
            params: json(def.params),
            hypothesis: def.hypothesis,
            wave: def.wave,
            enabled: newest?.enabled ?? true,
            stageSince: new Date(now),
            createdAt: new Date(now),
          },
        });
        const start = moneyText(BigInt(SIM_RULES.startBalanceUsd) * 100_000_000n);
        await this.prisma.simAccount.createMany({
          data: SIM_DELAYS_SEC.map((delaySec) => ({
            variantId: def.id,
            version: v!.version,
            delaySec,
            startBalance: start,
            balance: start,
            createdAt: new Date(now),
          })),
          skipDuplicates: true,
        });
      }
      // Texts for the dashboard may change without being a new version.
      const meta = {
        name: def.name,
        description: def.description,
        scanner: def.scanner,
        ...(def.source ? { source: def.source } : {}),
        hedged: def.hedged,
        horizonMs: def.horizonMs,
        carry: def.id.startsWith('A'),
      };
      if (canonicalJson(v.meta) !== canonicalJson(meta))
        await this.prisma.simVariant.update({
          where: { id_version: { id: v.id, version: v.version } },
          data: { meta: json(meta) },
        });
      out.push({
        def,
        version: v.version,
        enabled: v.enabled,
        accounts: await this.#accounts({ variantId: def.id, version: v.version }),
      });
    }
    // The dashboard shows which version is the current one.
    const current = JSON.stringify(Object.fromEntries(out.map((v) => [v.def.id, v.version])));
    await this.setState(CURRENT_KEY, current);
    return out;
  }

  async getState(key: string): Promise<string | null> {
    return (await this.prisma.simState.findUnique({ where: { key } }))?.value ?? null;
  }

  async setState(key: string, value: string): Promise<void> {
    const data = { value, updatedAt: new Date() };
    await this.prisma.simState.upsert({ where: { key }, create: { key, ...data }, update: data });
  }

  /** Accounts that still hold open trades or waiting entries, whatever their version. */
  async busyAccounts(): Promise<Account[]> {
    return this.#accounts({
      OR: [{ trades: { some: { status: 'open' } } }, { intents: { some: { status: 'pending' } } }],
    });
  }

  async #accounts(where: Prisma.SimAccountWhereInput): Promise<Account[]> {
    const rows = await this.prisma.simAccount.findMany({
      where,
      include: { variant: { select: { paramsHash: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      variantId: r.variantId,
      version: r.version,
      paramsHash: r.variant.paramsHash,
      delaySec: r.delaySec,
      balance: money(r.balance),
    }));
  }

  async addIntents(rows: readonly NewIntent[]): Promise<Intent[]> {
    const created = await this.prisma.simIntent.createManyAndReturn({
      data: rows.map((r) => ({
        accountId: r.accountId,
        dedupeKey: r.dedupeKey,
        triggerId: r.triggerId === null ? null : BigInt(r.triggerId),
        asset: r.asset,
        decidedAt: new Date(r.decidedAt),
        plannedAt: new Date(r.plannedAt),
        priority: r.priority,
        status: 'pending',
        plan: json(r.plan),
        ...(r.signal == null ? {} : { signal: json(r.signal) }),
      })),
      skipDuplicates: true,
    });
    return created.map(toIntent);
  }

  async addSkipped(
    rows: readonly NewIntent[],
    reason: SimSkipReason,
    detail: string,
    at: number,
  ): Promise<number> {
    const r = await this.prisma.simIntent.createMany({
      data: rows.map((i) => ({
        accountId: i.accountId,
        dedupeKey: i.dedupeKey,
        triggerId: i.triggerId === null ? null : BigInt(i.triggerId),
        asset: i.asset,
        decidedAt: new Date(i.decidedAt),
        plannedAt: new Date(i.plannedAt),
        priority: i.priority,
        status: 'skipped',
        skipReason: reason,
        detail,
        resolvedAt: new Date(at),
        plan: {},
      })),
      skipDuplicates: true,
    });
    return r.count;
  }

  async pendingIntents(): Promise<Intent[]> {
    const rows = await this.prisma.simIntent.findMany({
      where: { status: 'pending' },
      orderBy: { id: 'asc' },
    });
    return rows.map(toIntent);
  }

  async skip(intentId: string, reason: string, detail: string, at: number): Promise<void> {
    await this.prisma.simIntent.updateMany({
      where: { id: BigInt(intentId), status: 'pending' },
      data: {
        status: 'skipped',
        skipReason: reason,
        detail,
        resolvedAt: new Date(at),
        signal: Prisma.DbNull,
      },
    });
  }

  async openTrade(t: NewTrade): Promise<Trade> {
    const row = await this.prisma.$transaction(async (tx) => {
      const taken = await tx.simIntent.updateMany({
        where: { id: BigInt(t.intentId), status: 'pending' },
        // The signal copy moves into the trade.
        data: { status: 'opened', resolvedAt: new Date(t.openedAt), signal: Prisma.DbNull },
      });
      if (taken.count !== 1) throw new Error(`intent ${t.intentId} was already handled`);
      const created = await tx.simTrade.create({
        data: {
          intentId: BigInt(t.intentId),
          accountId: t.accountId,
          variantId: t.variantId,
          version: t.version,
          paramsHash: t.paramsHash,
          asset: t.asset,
          status: 'open',
          reason: t.reason,
          ...(t.signal == null ? {} : { signal: json(t.signal) }),
          decidedAt: new Date(t.decidedAt),
          plannedAt: new Date(t.plannedAt),
          openedAt: new Date(t.openedAt),
          checkedAt: new Date(t.checkedAt),
          stopPrice: t.stop,
          targetPrice: t.target,
          expiresAt: date(t.expiresAt),
          notionalUsd: moneyText(t.notional),
          slippageUsd: moneyText(t.slippage),
          feesUsd: moneyText(t.fees),
          flags: json([...t.flags]),
          state: json(t.state),
          legs: {
            create: t.legs.map((l, legNo) => ({
              legNo,
              exchange: l.exchange,
              symbol: l.symbol,
              market: l.market,
              asset: l.asset,
              quote: l.quote,
              side: l.side,
              qty: l.qty,
              multiplier: l.multiplier,
              contractSize: l.contractSize,
              leverage: l.leverage,
              marginUsd: moneyText(l.margin),
              maintenanceRate: l.maintenanceRate,
              liqPrice: l.liqPrice,
              nextFundingAt: date(l.nextFundingAt),
              fundingHours: l.fundingHours,
              alternatives: json(legNo === 0 ? t.venues : []),
              fills: { create: fillData('open', l.open) },
            })),
          },
        },
        include: tradeInclude,
      });
      await tx.simAccount.update({
        where: { id: t.accountId },
        data: { balance: { decrement: moneyText(t.fees) } },
      });
      return created;
    });
    return toTrade(row);
  }

  async openTrades(): Promise<Trade[]> {
    const rows = await this.prisma.simTrade.findMany({ where: { status: 'open' }, include: tradeInclude });
    return rows.map(toTrade);
  }

  async closeTrade(c: Closing): Promise<boolean> {
    const { trade } = c;
    const id = BigInt(trade.id);
    return this.prisma.$transaction(async (tx) => {
      const taken = await tx.simTrade.updateMany({
        where: { id, status: 'open' },
        data: { status: 'closed' },
      });
      if (taken.count !== 1) return false;
      await tx.simFill.createMany({
        data: trade.legs.map((l, i) => ({ legId: BigInt(l.id), ...fillData('close', c.fills[i]!) })),
      });
      const slippage = c.fills.reduce((n, f) => n + f.slippage, 0n);
      const row = await tx.simTrade.update({
        where: { id },
        data: {
          closedAt: new Date(c.at),
          exitReason: c.reason,
          exitDetail: c.detail,
          grossUsd: moneyText(c.gross),
          feesUsd: { increment: moneyText(c.closeFees) },
          slippageUsd: { increment: moneyText(slippage) },
          mfePct: trade.mfePct,
          maePct: trade.maePct,
          flags: json([...trade.flags]),
        },
        select: { feesUsd: true, fundingUsd: true },
      });
      // Funding may have been booked meanwhile, so the net comes from the row, not from memory.
      await tx.simTrade.update({
        where: { id },
        data: { netUsd: moneyText(c.gross - money(row.feesUsd) + money(row.fundingUsd)) },
      });
      await tx.simAccount.update({
        where: { id: trade.accountId },
        data: { balance: { increment: moneyText(c.gross - c.closeFees) } },
      });
      return true;
    });
  }

  async balance(accountId: number): Promise<bigint | null> {
    const r = await this.prisma.simAccount.findUnique({
      where: { id: accountId },
      select: { balance: true },
    });
    return r ? money(r.balance) : null;
  }

  async failTrade(t: Trade, at: number, detail: string): Promise<void> {
    await this.prisma.simTrade.updateMany({
      where: { id: BigInt(t.id), status: 'open' },
      data: {
        status: 'failed',
        closedAt: new Date(at),
        exitDetail: detail,
        flags: json([...t.flags]),
        mfePct: t.mfePct,
        maePct: t.maePct,
      },
    });
  }

  async touch(trades: readonly Trade[]): Promise<void> {
    if (trades.length === 0) return;
    const values = trades.map(
      (t) =>
        Prisma.sql`(${BigInt(t.id)}::bigint, ${new Date(t.checkedAt)}::timestamptz, ${t.mfePct}::float8, ${t.maePct}::float8, ${JSON.stringify([...t.flags])}::jsonb)`,
    );
    await this.prisma.$executeRaw`
      UPDATE "sim_trades" AS t SET "checkedAt" = v.at, "mfePct" = v.mfe, "maePct" = v.mae, "flags" = v.flags
      FROM (VALUES ${Prisma.join(values)}) AS v(id, at, mfe, mae, flags)
      WHERE t."id" = v.id AND t."status" = 'open'`;
  }

  async addFunding(rows: readonly { legId: string; settleAt: number }[]): Promise<void> {
    if (rows.length === 0) return;
    await this.prisma.simFunding.createMany({
      data: rows.map((r) => ({ legId: BigInt(r.legId), settleAt: new Date(r.settleAt), status: 'pending' })),
      skipDuplicates: true,
    });
  }

  async saveFundingSchedule(leg: Leg): Promise<void> {
    await this.prisma.simLeg.update({
      where: { id: BigInt(leg.id) },
      data: { nextFundingAt: date(leg.nextFundingAt), fundingHours: leg.fundingHours },
    });
  }

  async pendingFunding(): Promise<PendingFunding[]> {
    const rows = await this.prisma.simFunding.findMany({
      where: { status: 'pending' },
      orderBy: { settleAt: 'asc' },
      include: { leg: { include: { trade: { select: { accountId: true } } } } },
    });
    return rows.map((r) => ({
      id: r.id.toString(),
      settleAt: r.settleAt.getTime(),
      tradeId: r.leg.tradeId.toString(),
      accountId: r.leg.trade.accountId,
      legId: r.legId.toString(),
      exchange: r.leg.exchange as ExchangeId,
      symbol: r.leg.symbol,
      quote: r.leg.quote,
      side: r.leg.side as SimSide,
      qty: r.leg.qty,
      multiplier: r.leg.multiplier,
    }));
  }

  async bookFunding(p: PendingFunding, b: FundingBooking): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const taken = await tx.simFunding.updateMany({
        where: { id: BigInt(p.id), status: 'pending' },
        data: {
          status: 'done',
          rate: b.rate,
          mark: b.mark,
          markSource: b.markSource,
          fx: b.fx,
          amountUsd: moneyText(b.amount),
        },
      });
      if (taken.count !== 1) return false;
      const amount = moneyText(b.amount);
      await tx.$executeRaw`
        UPDATE "sim_trades" SET "fundingUsd" = "fundingUsd" + ${amount}::numeric, "netUsd" = "netUsd" + ${amount}::numeric
        WHERE "id" = ${BigInt(p.tradeId)}`;
      await tx.simAccount.update({ where: { id: p.accountId }, data: { balance: { increment: amount } } });
      return true;
    });
  }

  async dropFunding(id: string): Promise<void> {
    await this.prisma.simFunding.deleteMany({ where: { id: BigInt(id), status: 'pending' } });
  }

  async missFunding(p: PendingFunding): Promise<void> {
    await this.prisma.simFunding.updateMany({
      where: { id: BigInt(p.id), status: 'pending' },
      data: { status: 'missing' },
    });
  }

  async provisionalTrades(): Promise<ProvisionalTrade[]> {
    const rows = await this.prisma.simTrade.findMany({
      where: { status: 'closed', provisional: true },
      select: {
        id: true,
        openedAt: true,
        closedAt: true,
        legs: {
          select: {
            id: true,
            exchange: true,
            symbol: true,
            market: true,
            funding: { select: { settleAt: true, status: true } },
          },
        },
      },
    });
    return rows.map((r) => {
      const all = r.legs.flatMap((l) => l.funding);
      return {
        id: r.id.toString(),
        openedAt: r.openedAt.getTime(),
        closedAt: r.closedAt!.getTime(),
        pending: all.filter((f) => f.status === 'pending').length,
        missing: all.filter((f) => f.status === 'missing').length,
        legs: r.legs.map((l) => ({
          id: l.id.toString(),
          exchange: l.exchange as ExchangeId,
          symbol: l.symbol,
          market: l.market as MarketKind,
          known: l.funding.map((f) => f.settleAt.getTime()),
        })),
      };
    });
  }

  async finalize(tradeId: string, fundingMissing: boolean): Promise<void> {
    const flag = JSON.stringify(fundingMissing ? ['fundingMissing'] : []);
    await this.prisma.$executeRaw`
      UPDATE "sim_trades" SET "provisional" = false, "flags" = "flags" || ${flag}::jsonb WHERE "id" = ${BigInt(tradeId)}`;
  }

  async settlements(exchange: string, symbol: string, from: number, to: number) {
    const rows = await this.prisma.fundingSettlement.findMany({
      where: { exchange, symbol, ts: { gte: new Date(from), lte: new Date(to) } },
      orderBy: { ts: 'asc' },
    });
    return rows.map((r) => ({ at: r.ts.getTime(), rate: r.rate, mark: r.mark }));
  }

  async lastSettlement(exchange: string, symbol: string): Promise<number | null> {
    const r = await this.prisma.fundingSettlement.findFirst({
      where: { exchange, symbol },
      orderBy: { ts: 'desc' },
      select: { ts: true },
    });
    return r?.ts.getTime() ?? null;
  }

  async markBefore(exchange: string, symbol: string, at: number) {
    const range = { gte: new Date(at - MARK_MAX_AGE_MS), lte: new Date(at) };
    const s = await this.prisma.marketSnapshot.findFirst({
      where: { exchange, symbol, ts: range, mark: { not: null } },
      orderBy: { ts: 'desc' },
      select: { mark: true },
    });
    if (s?.mark) return { mark: s.mark, source: 'snapshot' as const };
    // The minute must have ended by then: its close is a later price otherwise.
    const c = await this.prisma.candle1m.findFirst({
      where: { exchange, symbol, openTime: { gte: range.gte, lte: new Date(at - 60_000) } },
      orderBy: { openTime: 'desc' },
      select: { close: true },
    });
    return c ? { mark: c.close, source: 'candle' as const } : null;
  }

  async candles(
    exchange: string,
    symbol: string,
    from: number,
    to: number,
    market: MarketKind = 'perp',
  ): Promise<GapCandle[]> {
    const query = {
      where: { exchange, symbol, openTime: { gte: new Date(from), lte: new Date(to) } },
      orderBy: { openTime: 'asc' },
      select: { openTime: true, high: true, low: true },
    } as const;
    const rows = await (market === 'spot'
      ? this.prisma.spotCandle1m.findMany(query)
      : this.prisma.candle1m.findMany(query));
    return rows.map((r) => ({ openTime: r.openTime.getTime(), high: r.high, low: r.low }));
  }

  async findingEnded(scanner: string, findingKey: string, since: number): Promise<boolean> {
    const r = await this.prisma.simTrigger.findFirst({
      where: { scanner, findingKey, kind: 'ended', at: { gt: new Date(since) } },
      select: { id: true },
    });
    return r !== null;
  }

  async addEquity(
    rows: readonly {
      accountId: number;
      at: number;
      balance: bigint;
      openPnl: bigint | null;
      openTrades: number;
    }[],
  ) {
    await this.prisma.simEquity.createMany({
      data: rows.map((r) => ({
        accountId: r.accountId,
        at: new Date(r.at),
        balance: moneyText(r.balance),
        openPnl: r.openPnl === null ? null : moneyText(r.openPnl),
        openTrades: r.openTrades,
      })),
      skipDuplicates: true,
    });
  }

  /** Figures of one UTC day for the daily message. */
  async dayFigures(from: number, to: number, delaySec: number): Promise<DayFigures> {
    const range = { gte: new Date(from), lt: new Date(to) };
    const [closed, failed, open, ticks] = await Promise.all([
      this.prisma.simTrade.findMany({
        where: { status: 'closed', closedAt: range },
        select: { variantId: true, netUsd: true, flags: true, account: { select: { delaySec: true } } },
      }),
      this.prisma.simTrade.count({ where: { status: 'failed', closedAt: range } }),
      this.prisma.simTrade.count({ where: { status: 'open', account: { delaySec } } }),
      this.prisma.simCoverage.aggregate({ where: { minute: range }, _sum: { ticks: true } }),
    ]);
    const by = new Map<string, { variantId: string; trades: number; net: number }>();
    for (const t of closed.filter((x) => x.account.delaySec === delaySec)) {
      const x = by.get(t.variantId) ?? { variantId: t.variantId, trades: 0, net: 0 };
      x.trades++;
      x.net += Number(t.netUsd);
      by.set(t.variantId, x);
    }
    return {
      closed: [...by.values()].sort((a, b) => a.variantId.localeCompare(b.variantId)),
      open,
      failed,
      runningPct: Math.min(100, ((ticks._sum.ticks ?? 0) / ((to - from) / 1000)) * 100),
      assumedFees: closed.filter((t) => (t.flags as string[]).includes('feesAssumed')).length,
    };
  }

  // --- Triggers, coverage, retention --------------------------------------------------------------

  async after(id: string, limit: number): Promise<Trigger[]> {
    const rows = await this.prisma.simTrigger.findMany({
      where: { id: { gt: BigInt(id) } },
      orderBy: { id: 'asc' },
      take: limit,
    });
    return rows.map((r) => ({ ...r, id: r.id.toString(), at: r.at.getTime() }) as unknown as Trigger);
  }

  async newestId(): Promise<string> {
    const r = await this.prisma.simTrigger.findFirst({ orderBy: { id: 'desc' }, select: { id: true } });
    return (r?.id ?? 0n).toString();
  }

  loadCursor(): Promise<string | null> {
    return this.getState(CURSOR_KEY);
  }

  saveCursor(value: string): Promise<void> {
    return this.setState(CURSOR_KEY, value);
  }

  async addCoverage(minute: number, ticks: number, freshExchanges: number): Promise<void> {
    // A restart within a minute adds to what the previous run counted.
    await this.prisma.$executeRaw`
      INSERT INTO "sim_coverage" AS c ("minute", "ticks", "freshExchanges") VALUES (${new Date(minute)}, ${ticks}, ${freshExchanges})
      ON CONFLICT ("minute") DO UPDATE SET
        "freshExchanges" = (c."freshExchanges" * c."ticks" + EXCLUDED."freshExchanges" * EXCLUDED."ticks") / (c."ticks" + EXCLUDED."ticks"),
        "ticks" = c."ticks" + EXCLUDED."ticks"`;
  }

  /** Old triggers without a trade decision, and old series. Trades, fills and funding are never deleted. */
  async purge(triggersBefore: number, seriesBefore: number): Promise<{ triggers: number; series: number }> {
    const triggers = await this.prisma.$executeRaw`
      DELETE FROM "sim_triggers" t WHERE t."at" < ${new Date(triggersBefore)}
        AND NOT EXISTS (SELECT 1 FROM "sim_intents" i WHERE i."triggerId" = t."id")`;
    const equity = await this.prisma.simEquity.deleteMany({ where: { at: { lt: new Date(seriesBefore) } } });
    const coverage = await this.prisma.simCoverage.deleteMany({
      where: { minute: { lt: new Date(seriesBefore) } },
    });
    return { triggers, series: equity.count + coverage.count };
  }
}
