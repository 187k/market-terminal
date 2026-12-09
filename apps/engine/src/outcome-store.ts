import type { ExchangeId, OutcomeHorizon } from '@mip/core';
import type { Prisma, PrismaClient } from '@mip/db';
import type { FundingPoint } from '@mip/analytics';
import type { OutcomeState, OutcomeStore, OutcomeValues, PendingHorizon } from './outcomes.js';
import type { FundingHistory, PaperStore, PaperTradeClose, PaperTradeOpen } from './paper.js';

const json = (v: unknown) => v as Prisma.InputJsonValue;
const date = (ms: number | null) => (ms === null ? null : new Date(ms));

export class PrismaOutcomeStore implements OutcomeStore {
  constructor(private readonly prisma: PrismaClient) {}

  async start(
    signalId: string,
    state: OutcomeState | null,
    rows: (PendingHorizon & { status: 'pending' | 'missing'; reason: string | null })[],
  ): Promise<void> {
    const id = BigInt(signalId);
    await this.prisma.$transaction([
      ...(state ? [this.prisma.signal.update({ where: { id }, data: { outcome: json(state) } })] : []),
      this.prisma.signalOutcome.createMany({
        data: rows.map((r) => ({
          signalId: id,
          horizon: r.horizon,
          dueAt: new Date(r.dueAt),
          status: r.status,
          reason: r.reason,
        })),
        skipDuplicates: true,
      }),
    ]);
  }

  async record(signalId: string, horizon: OutcomeHorizon, v: OutcomeValues): Promise<void> {
    await this.prisma.signalOutcome.update({
      where: { signalId_horizon: { signalId: BigInt(signalId), horizon } },
      data: { ...v, observedAt: date(v.observedAt) },
    });
  }

  async saveState(signalId: string, state: OutcomeState): Promise<void> {
    await this.prisma.signal.update({ where: { id: BigInt(signalId) }, data: { outcome: json(state) } });
  }

  async loadPending() {
    const rows = await this.prisma.signalOutcome.findMany({
      where: { status: 'pending' },
      select: {
        horizon: true,
        dueAt: true,
        signal: { select: { id: true, scanner: true, firstSeenAt: true, outcome: true } },
      },
    });
    const bySignal = new Map<
      string,
      {
        signalId: string;
        scanner: string;
        firstSeenAt: number;
        state: OutcomeState;
        pending: PendingHorizon[];
      }
    >();
    for (const r of rows) {
      const state = r.signal.outcome as unknown as OutcomeState | null;
      if (!state || state.v !== 1) continue;
      const id = String(r.signal.id);
      const entry = bySignal.get(id) ?? {
        signalId: id,
        scanner: r.signal.scanner,
        firstSeenAt: r.signal.firstSeenAt.getTime(),
        state,
        pending: [],
      };
      entry.pending.push({ horizon: r.horizon as OutcomeHorizon, dueAt: r.dueAt.getTime() });
      bySignal.set(id, entry);
    }
    return [...bySignal.values()];
  }
}

export class PrismaPaperStore implements PaperStore {
  constructor(private readonly prisma: PrismaClient) {}

  async open(t: PaperTradeOpen): Promise<void> {
    const { signalId, entryAt, notes, ...rest } = t;
    await this.prisma.paperTrade.upsert({
      where: { signalId: BigInt(signalId) },
      create: {
        ...rest,
        signalId: BigInt(signalId),
        entryAt: new Date(entryAt),
        notes: json(notes),
        status: 'open',
      },
      update: {},
    });
  }

  async close(signalId: string, c: PaperTradeClose): Promise<void> {
    await this.prisma.paperTrade.update({
      where: { signalId: BigInt(signalId) },
      data: { ...c, exitAt: new Date(c.exitAt), notes: json(c.notes) },
    });
  }

  async loadOpen(): Promise<PaperTradeOpen[]> {
    const rows = await this.prisma.paperTrade.findMany({ where: { status: 'open' } });
    return rows.map((r) => ({
      signalId: String(r.signalId),
      scanner: r.scanner,
      asset: r.asset,
      longExchange: r.longExchange as ExchangeId,
      longSymbol: r.longSymbol,
      longMultiplier: r.longMultiplier,
      longContractSize: r.longContractSize,
      shortExchange: r.shortExchange as ExchangeId,
      shortSymbol: r.shortSymbol,
      shortMultiplier: r.shortMultiplier,
      shortContractSize: r.shortContractSize,
      qty: r.qty,
      positionUsd: r.positionUsd,
      longFeeRate: r.longFeeRate,
      shortFeeRate: r.shortFeeRate,
      entryAt: r.entryAt.getTime(),
      entryLong: r.entryLong,
      entryShort: r.entryShort,
      notes: Array.isArray(r.notes) ? (r.notes as string[]) : [],
    }));
  }
}

/** Snapshots and settled funding rates of one instrument from PostgreSQL. */
export function prismaFundingHistory(prisma: PrismaClient): FundingHistory {
  return {
    async settlements(exchange, symbol, from, to) {
      const rows = await prisma.fundingSettlement.findMany({
        where: { exchange, symbol, ts: { gt: new Date(from), lte: new Date(to) } },
        orderBy: { ts: 'asc' },
      });
      return rows.map((r) => ({ at: r.ts.getTime(), rate: r.rate, mark: r.mark }));
    },
    async series(exchange, symbol, from, to): Promise<FundingPoint[]> {
      const rows = await prisma.marketSnapshot.findMany({
        where: { exchange, symbol, ts: { gte: new Date(from), lte: new Date(to) } },
        orderBy: { ts: 'asc' },
        select: { ts: true, fundingRate: true, nextFundingTime: true, mark: true },
      });
      return rows.map((r) => ({
        ts: r.ts.getTime(),
        fundingRate: r.fundingRate,
        nextFundingTime: r.nextFundingTime?.getTime() ?? null,
        mark: r.mark,
      }));
    },
  };
}
