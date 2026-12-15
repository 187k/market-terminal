import { crossing, leadOrder, midAt, moveSince, type MidSample } from '@mip/analytics';
import type {
  ExchangeId,
  LeadLagMove,
  LeadLagMoveVenue,
  LeadLagTiming,
  Logger,
  MarketUpdate,
  UniverseInfo,
} from '@mip/core';
import type { PrismaClient } from '@mip/db';

/** Where final moves go (Postgres `lead_lag_moves`). */
export interface LeadLagStore {
  insert(moves: readonly LeadLagMove[]): Promise<void>;
  purge(before: number): Promise<number>;
}

export function prismaLeadLagStore(prisma: PrismaClient): LeadLagStore {
  return {
    async insert(moves) {
      await prisma.leadLagMove.createMany({
        data: moves.map((m) => ({
          assetId: m.assetId,
          asset: m.asset,
          ts: new Date(m.leaderAt),
          direction: m.direction,
          leader: m.leader,
          leaderMovePct: m.leaderMovePct,
          thresholdPct: m.thresholdPct,
          windowMs: m.windowMs,
          venues: m.venues as unknown as object,
        })),
      });
    },
    async purge(before) {
      const r = await prisma.leadLagMove.deleteMany({ where: { ts: { lt: new Date(before) } } });
      return r.count;
    },
  };
}

interface Series {
  exchange: ExchangeId;
  symbol: string;
  assetId: string;
  bid: number | null;
  ask: number | null;
  timing: LeadLagTiming;
  samples: MidSample[];
  /** Time of the newest book update, even one that left the mid unchanged (the feed is alive). */
  seenAt: number;
}

export interface LeadLagOptions {
  /** A move is recorded when one venue's mid moves this much within `windowMs`, percent. */
  minMovePct: number;
  windowMs: number;
  /** Samples closer than this to the previous one replace the newest (bounds memory), ms. */
  sampleMs?: number;
  store: LeadLagStore;
  logger: Logger;
  /** The venue's median feed delay (receive − exchange time) for updates without an event time. */
  latencyOf?: (exchange: ExchangeId) => number | null;
}

/** Samples kept per instrument: the window plus the follow-up period, with margin. */
const KEEP_FACTOR = 4;

/**
 * Stage 7, Phase 4.4 (Bot 11): fast moves of universe coins and which venue moved first. Every
 * book update of a universe instrument becomes a mid sample timed by the exchange's event time
 * (else the receive time minus the venue's measured feed delay). Once a second, a coin whose mid
 * moved `minMovePct` within `windowMs` on some venue becomes a move; each venue's time is the first
 * update half that far from its own mid at the start of the window, together with the newest update
 * before it that was not (feeds update at different intervals, so only a gap between the two proves
 * an order). A move stays open for one more window so late venues can still cross, then it is
 * stored. Venues without any book update in the window are left out (a stalled feed is not a
 * lagging market).
 */
export class LeadLagDetector {
  readonly #series = new Map<string, Series>();
  readonly #byAsset = new Map<string, { asset: string; keys: string[] }>();
  /** Open moves by asset, with the start of the window they were detected in. */
  readonly #open = new Map<string, { move: LeadLagMove; from: number }>();
  readonly #coolUntil = new Map<string, number>();
  #recent: LeadLagMove[] = [];
  #failing = false;

  constructor(private readonly o: LeadLagOptions) {}

  /** Instruments to follow: every instrument of every universe asset. */
  setUniverse(u: UniverseInfo): void {
    const keep = new Set<string>();
    this.#byAsset.clear();
    for (const a of u.assets) {
      const keys = a.instruments.map((i) => `${i.exchange}:${i.symbol}`);
      this.#byAsset.set(a.id, { asset: a.symbol, keys });
      for (const [n, i] of a.instruments.entries()) {
        const key = keys[n]!;
        keep.add(key);
        const s = this.#series.get(key);
        if (s) s.assetId = a.id;
        else
          this.#series.set(key, {
            exchange: i.exchange,
            symbol: i.symbol,
            assetId: a.id,
            bid: null,
            ask: null,
            timing: 'receive',
            samples: [],
            seenAt: 0,
          });
      }
    }
    for (const k of this.#series.keys()) if (!keep.has(k)) this.#series.delete(k);
  }

  /** Hot path: called for every market update; cheap when it has no book values. */
  observe(exchange: ExchangeId, u: MarketUpdate): void {
    const bid = u.values.bid;
    const ask = u.values.ask;
    if (bid === undefined && ask === undefined) return;
    const s = this.#series.get(`${exchange}:${u.symbol}`);
    if (!s) return;
    if (bid !== undefined) s.bid = bid;
    if (ask !== undefined) s.ask = ask;
    if (s.bid === null || s.ask === null || !(s.bid > 0) || s.ask < s.bid) return;
    const mid = (s.bid + s.ask) / 2;
    let t: number;
    if (u.exchangeTs !== null) {
      t = u.exchangeTs;
      s.timing = 'exchange';
    } else {
      const lag = this.o.latencyOf?.(exchange) ?? null;
      t = lag === null ? u.receivedAt : u.receivedAt - lag;
      s.timing = lag === null ? 'receive' : 'corrected';
    }
    s.seenAt = Math.max(s.seenAt, t);
    const list = s.samples;
    const last = list[list.length - 1];
    if (last) {
      if (t < last.t) return;
      // An update that changes nothing still shows the venue had not moved by `t`.
      if (mid === last.mid) {
        last.seen = Math.max(last.seen ?? last.t, t);
        return;
      }
      const prev = list[list.length - 2];
      if (prev && t - prev.t < (this.o.sampleMs ?? 50)) {
        list[list.length - 1] = { t, mid };
        return;
      }
    }
    list.push({ t, mid });
    const cutoff = t - this.o.windowMs * KEEP_FACTOR;
    let drop = 0;
    while (drop < list.length - 1 && list[drop]!.t < cutoff) drop++;
    if (drop > 0) list.splice(0, drop);
  }

  /** Detects new moves, follows open ones, stores finished ones. Returns the moves to publish. */
  async tick(now: number): Promise<LeadLagMove[]> {
    const finished: LeadLagMove[] = [];
    for (const [assetId, a] of this.#byAsset) {
      const series = a.keys
        .map((k) => this.#series.get(k))
        .filter((s): s is Series => !!s && s.samples.length > 0);
      if (series.length < 2) continue;
      const open = this.#open.get(assetId);
      if (open) {
        const m = open.move;
        this.#follow(m, open.from, series);
        if (now - m.detectedAt >= m.windowMs) {
          m.final = true;
          finished.push(m);
          this.#open.delete(assetId);
          this.#coolUntil.set(assetId, now + m.windowMs);
        }
        continue;
      }
      if (now < (this.#coolUntil.get(assetId) ?? 0)) continue;
      const move = this.#detect(assetId, a.asset, series, now);
      if (move) this.#open.set(assetId, move);
    }
    if (finished.length > 0) {
      try {
        await this.o.store.insert(finished);
        this.#failing = false;
      } catch (err) {
        if (!this.#failing)
          this.o.logger.warn({ err: (err as Error).message }, 'storing lead-lag moves failed');
        this.#failing = true;
      }
    }
    this.#recent = [...this.#recent, ...finished].filter((m) => now - m.detectedAt <= 60_000);
    return [...this.#recent, ...[...this.#open.values()].map((o) => o.move)];
  }

  #detect(
    assetId: string,
    asset: string,
    series: Series[],
    now: number,
  ): { move: LeadLagMove; from: number } | null {
    // Common time axis: the newest sample of any venue (exchange clocks, not the local one).
    const end = Math.max(...series.map((s) => s.seenAt));
    const from = end - this.o.windowMs;
    let best: { s: Series; move: number } | null = null;
    for (const s of series) {
      const m = moveSince(s.samples, from);
      if (m !== null && (!best || Math.abs(m) > Math.abs(best.move))) best = { s, move: m };
    }
    if (!best || Math.abs(best.move) < this.o.minMovePct) return null;
    const dir: 1 | -1 = best.move > 0 ? 1 : -1;
    const venues: LeadLagMoveVenue[] = [];
    for (const s of series) {
      const ref = midAt(s.samples, from);
      if (!ref || s.seenAt <= from) continue;
      venues.push({
        exchange: s.exchange,
        symbol: s.symbol,
        refMid: ref.mid,
        movePct: ((s.samples[s.samples.length - 1]!.mid - ref.mid) / ref.mid) * 100,
        ...crossing(s.samples, from, ref.mid, dir, this.o.minMovePct / 2),
        delayMs: null,
        timing: s.timing,
      });
    }
    const order = leadOrder(venues.map((v) => ({ ...v, notMovedAt: v.notMovedAt ?? null })));
    if (!order || venues.length < 2) return null;
    for (const v of venues) v.delayMs = order.delays[v.exchange] ?? null;
    const leader = venues.find((v) => v.exchange === order.leader)!;
    const move: LeadLagMove = {
      id: `${assetId}:${order.leaderAt}`,
      assetId,
      asset,
      direction: dir > 0 ? 'up' : 'down',
      detectedAt: now,
      leader: leader.exchange,
      leaderAt: order.leaderAt,
      clearLead: order.clear,
      leaderMovePct: leader.movePct ?? best.move,
      thresholdPct: this.o.minMovePct,
      windowMs: this.o.windowMs,
      venues,
      final: false,
    };
    return { move, from };
  }

  /**
   * Late venues may still cross while the move is open; delays are kept relative to the leader.
   * `from` is the start of the window the move was detected in (deriving it from leaderAt would
   * reach back before the move and could count older prices as crossings).
   */
  #follow(m: LeadLagMove, from: number, series: Series[]): void {
    const dir: 1 | -1 = m.direction === 'up' ? 1 : -1;
    for (const v of m.venues) {
      const s = series.find((x) => x.exchange === v.exchange && x.symbol === v.symbol);
      if (!s) continue;
      v.movePct = (() => {
        const last = s.samples[s.samples.length - 1];
        return last ? ((last.mid - v.refMid) / v.refMid) * 100 : v.movePct;
      })();
      // Until it moves, every new update moves its "not moved yet" time forward.
      if (v.crossAt === null) Object.assign(v, crossing(s.samples, from, v.refMid, dir, m.thresholdPct / 2));
    }
    // A venue whose updates arrive late can turn out to have moved before the first leader.
    const order = leadOrder(m.venues.map((v) => ({ ...v, notMovedAt: v.notMovedAt ?? null })));
    if (!order) return;
    m.clearLead = order.clear;
    if (order.leader !== m.leader) {
      m.leader = order.leader as ExchangeId;
      m.leaderAt = order.leaderAt;
      m.leaderMovePct = m.venues.find((v) => v.exchange === order.leader)?.movePct ?? m.leaderMovePct;
    }
    for (const v of m.venues) v.delayMs = order.delays[v.exchange] ?? null;
  }

  /** Instruments followed and moves open now. */
  counts(): { instruments: number; open: number } {
    return { instruments: this.#series.size, open: this.#open.size };
  }
}
