import {
  controlTrade,
  randomMoments,
  weekStart,
  type ControlCandle,
  type ControlLeg,
  type ControlResult,
  type Side,
} from '@mip/analytics';
import type { ExchangeId, Logger } from '@mip/core';
import type { PrismaClient } from '@mip/db';
import type { FeeSource } from './broker.js';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const RANDOM_ENTRIES = 20;
/** With fewer free moments the average says nothing; the trade is left out of the comparison. */
export const MIN_RANDOM_ENTRIES = 5;
const MIN_GAP_MS = 4 * HOUR;
/** Candles may arrive late after an outage; the week is judged a little after it ends. */
const SETTLE_MS = 2 * HOUR;
const BATCH = 400;

export interface ControlInput {
  id: string;
  openedAt: number;
  closedAt: number;
  exitReason: string | null;
  expiresAt: number | null;
  stop: number | null;
  target: number | null;
  legs: {
    side: Side;
    notional: number;
    entry: number;
    /** Average of both fills. */
    feeRate: number;
    /** Both fills together; an exit found in candles has none and counts like the entry. */
    slippagePct: number;
    candles: readonly ControlCandle[];
    funding: readonly { at: number; rate: number }[];
  }[];
  /** Moments at which the strategy saw a signal on this coin. */
  signals: readonly number[];
}

export interface ControlRow extends ControlResult {
  kind: 'replay' | 'random' | 'late' | 'flipped' | 'carry';
  n: number;
}

/** How long the trade was meant to last: its real time when the strategy ended it, else its limit. */
export function plannedHold(
  t: Pick<ControlInput, 'openedAt' | 'closedAt' | 'exitReason' | 'expiresAt'>,
): number {
  const real = t.closedAt - t.openedAt;
  return (t.exitReason === 'stop' || t.exitReason === 'target') && t.expiresAt !== null
    ? Math.max(real, t.expiresAt - t.openedAt)
    : real;
}

const asLegs = (t: ControlInput, flip = false): ControlLeg[] =>
  t.legs.map((l) => ({
    side: (flip ? -l.side : l.side) as Side,
    weight: l.notional / t.legs[0]!.notional,
    candles: l.candles,
    feeRate: l.feeRate,
    slippagePct: l.slippagePct,
    funding: l.funding,
  }));

/**
 * Replay, late, flipped and random versions of a directional trade: same coin, exchange, side, exit
 * rules and costs, computed from candles in the same way.
 */
export function directionalControls(
  t: ControlInput,
  now: number,
): { rows: ControlRow[]; note: string | null } {
  const first = t.legs[0]!;
  const distance = (level: number | null) =>
    level === null ? null : (Math.abs(level - first.entry) / first.entry) * 100;
  const holdMs = plannedHold(t);
  const at = (entryAt: number, flip = false) =>
    controlTrade(asLegs(t, flip), {
      entryAt,
      holdMs,
      stopPct: distance(t.stop),
      targetPct: distance(t.target),
    });
  const rows: ControlRow[] = [];
  const add = (kind: ControlRow['kind'], n: number, r: ControlResult | null) => {
    if (r) rows.push({ ...r, kind, n });
    return r !== null;
  };
  if (!add('replay', 0, at(t.openedAt))) return { rows: [], note: 'candles of the trade itself are missing' };
  const notes: string[] = [];
  if (!add('late', 0, at(t.openedAt + HOUR))) notes.push('no candles one hour later');
  if (!add('flipped', 0, at(t.openedAt, true))) notes.push('no candles for the flipped trade');
  const from = weekStart(t.openedAt);
  const random = randomMoments({
    from,
    to: Math.min(from + WEEK, now - holdMs),
    signals: t.signals,
    minGapMs: MIN_GAP_MS,
    count: RANDOM_ENTRIES,
    seed: Number(BigInt(t.id) % 2_147_483_647n),
  })
    .map((m) => at(m))
    .filter((r): r is ControlResult => r !== null);
  if (random.length < MIN_RANDOM_ENTRIES)
    notes.push(`only ${random.length} usable moments 4 h away from a signal in that week`);
  else random.forEach((r, n) => add('random', n, r));
  return { rows, note: notes.length > 0 ? notes.join('; ') : null };
}

/** Weekly job: controls for every trade whose calendar week has closed. Reads stored candles only. */
export class ControlJob {
  readonly #log: Logger;
  readonly #cache = new Map<string, Promise<ControlCandle[]>>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly fees: FeeSource,
    /** Variants compared with unselected carry instead of random entries (group A). */
    private readonly isCarry: (variantId: string) => boolean,
    logger: Logger,
  ) {
    this.#log = logger.child({ component: 'controls' });
  }

  /** `weekClosedBy` can be moved for tests and manual runs. Returns the number of trades handled. */
  async run(now: number, weekClosedBy = weekStart(now - SETTLE_MS)): Promise<number> {
    const trades = await this.prisma.simTrade.findMany({
      where: { status: 'closed', controlsAt: null, openedAt: { lt: new Date(weekClosedBy) } },
      include: { legs: { orderBy: { legNo: 'asc' }, include: { fills: true } } },
      orderBy: { openedAt: 'asc' },
      take: BATCH,
    });
    this.#cache.clear();
    let done = 0;
    for (const t of trades) {
      const openedAt = t.openedAt.getTime();
      const closedAt = t.closedAt!.getTime();
      const legs: ControlInput['legs'] = [];
      for (const l of t.legs) {
        const open = l.fills.find((f) => f.kind === 'open')!;
        const close = l.fills.find((f) => f.kind === 'close')!;
        legs.push({
          side: l.side as Side,
          notional: Number(open.notionalUsd),
          entry: open.price,
          feeRate: (open.feeRate + close.feeRate) / 2,
          slippagePct: (open.slippagePct ?? 0) + (close.slippagePct ?? open.slippagePct ?? 0),
          candles: await this.#candles(l.exchange, l.symbol, openedAt),
          funding: await this.#funding(l.exchange, l.symbol, openedAt),
        });
      }
      const input: ControlInput = {
        id: t.id.toString(),
        openedAt,
        closedAt,
        exitReason: t.exitReason,
        expiresAt: t.expiresAt?.getTime() ?? null,
        stop: t.stopPrice,
        target: t.targetPrice,
        legs,
        signals: [],
      };
      let result: { rows: ControlRow[]; note: string | null };
      // Prices of multiplied contracts: candles are per contract, fills per coin; only ratios are used.
      if (this.isCarry(t.variantId)) result = await this.#carry(input);
      else {
        const intents = await this.prisma.simIntent.findMany({
          where: {
            account: { variantId: t.variantId },
            asset: t.asset,
            NOT: { plan: { equals: {} } },
            decidedAt: { gte: new Date(openedAt - WEEK), lte: new Date(openedAt + WEEK) },
          },
          select: { decidedAt: true, plannedAt: true },
        });
        const signals = [...new Set(intents.flatMap((i) => [i.decidedAt.getTime(), i.plannedAt.getTime()]))];
        result = directionalControls({ ...input, signals }, now);
      }
      await this.prisma.$transaction([
        this.prisma.simControl.createMany({
          data: result.rows.map((r) => ({
            tradeId: t.id,
            kind: r.kind,
            n: r.n,
            entryAt: new Date(r.entryAt),
            exitAt: new Date(r.exitAt),
            reason: r.reason,
            netPct: r.netPct,
          })),
          skipDuplicates: true,
        }),
        this.prisma.simTrade.update({
          where: { id: t.id },
          data: { controlsAt: new Date(now), controlsNote: result.note },
        }),
      ]);
      done++;
    }
    this.#cache.clear();
    if (done > 0) this.#log.info({ trades: done }, 'controls computed');
    return done;
  }

  /** Group A: the trade itself, and the same time spent in BTC and ETH carry without any selection. */
  async #carry(t: ControlInput): Promise<{ rows: ControlRow[]; note: string | null }> {
    const x = { entryAt: t.openedAt, holdMs: t.closedAt - t.openedAt, stopPct: null, targetPct: null };
    const replay = controlTrade(asLegs(t), x);
    if (!replay) return { rows: [], note: 'candles of the trade itself are missing' };
    const rows: ControlRow[] = [{ ...replay, kind: 'replay', n: 0 }];
    const notes: string[] = [];
    for (const [n, asset] of ['BTC', 'ETH'].entries()) {
      const legs = await this.#unselectedPair(asset, t.openedAt);
      const r = legs ? controlTrade(legs, x) : null;
      if (r) rows.push({ ...r, kind: 'carry', n });
      else notes.push(`no ${asset} carry to compare with`);
    }
    return { rows, note: notes.length > 0 ? notes.join('; ') : null };
  }

  /** Long the exchange with the lowest funding, short the one with the highest, whatever it pays. */
  async #unselectedPair(asset: string, at: number): Promise<ControlLeg[] | null> {
    const instruments = await this.prisma.instrument.findMany({
      where: { asset },
      select: { exchange: true, symbol: true },
    });
    const minute = Math.floor(at / MINUTE) * MINUTE;
    const rows = await this.prisma.marketSnapshot.findMany({
      where: { ts: { gte: new Date(minute - 2 * MINUTE), lte: new Date(minute) }, OR: instruments },
      orderBy: { ts: 'desc' },
    });
    const seen = new Set<string>();
    const quotes = rows
      .filter((r) => r.fundingRate !== null && r.fundingInterval && r.bid && r.ask)
      // Newest first: one row per exchange.
      .filter((r) => !seen.has(r.exchange) && seen.add(r.exchange))
      .map((r) => ({
        exchange: r.exchange as ExchangeId,
        symbol: r.symbol,
        rate24h: (r.fundingRate! * 24) / r.fundingInterval!,
        halfSpreadPct: ((r.ask! - r.bid!) / (r.ask! + r.bid!)) * 100,
      }))
      .sort((a, b) => a.rate24h - b.rate24h);
    const long = quotes[0];
    const short = quotes.at(-1);
    if (!long || !short || long === short) return null;
    return Promise.all(
      (
        [
          [long, 1],
          [short, -1],
        ] as const
      ).map(async ([q, side]) => ({
        side,
        weight: 1,
        candles: await this.#candles(q.exchange, q.symbol, at),
        feeRate: this.fees.taker(q.exchange, at).rate,
        slippagePct: 2 * q.halfSpreadPct,
        funding: await this.#funding(q.exchange, q.symbol, at),
      })),
    );
  }

  /** The candles of a trade's week and three days on, shared by all trades of that week. */
  #candles(exchange: string, symbol: string, at: number): Promise<ControlCandle[]> {
    const from = weekStart(at);
    const key = `${exchange}|${symbol}|${from}`;
    let p = this.#cache.get(key);
    if (!p) {
      // Trades come in time order; a small cache keeps memory flat over hundreds of coins.
      if (this.#cache.size >= 40) this.#cache.delete(this.#cache.keys().next().value!);
      p = this.prisma.candle1m
        .findMany({
          where: {
            exchange,
            symbol,
            openTime: { gte: new Date(from), lt: new Date(from + WEEK + 4 * 24 * HOUR) },
          },
          orderBy: { openTime: 'asc' },
          select: { openTime: true, open: true, high: true, low: true, close: true },
        })
        .then((rows) => rows.map((r) => ({ ...r, openTime: r.openTime.getTime() })));
      this.#cache.set(key, p);
    }
    return p;
  }

  async #funding(exchange: string, symbol: string, at: number): Promise<{ at: number; rate: number }[]> {
    const from = weekStart(at);
    const rows = await this.prisma.fundingSettlement.findMany({
      where: { exchange, symbol, ts: { gte: new Date(from), lt: new Date(from + WEEK + 4 * 24 * HOUR) } },
      select: { ts: true, rate: true },
    });
    return rows.map((r) => ({ at: r.ts.getTime(), rate: r.rate }));
  }
}
