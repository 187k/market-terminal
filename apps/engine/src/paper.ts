import {
  inferSettlements,
  largestGapMs,
  legFundingUsd,
  mergeSettlements,
  paperTradeResult,
  vwap,
  type FundingPoint,
  type StoredSettlement,
} from '@mip/analytics';
import type { ExchangeId, Logger, SignalDto, SpreadData } from '@mip/core';
import type { DepthSource } from './scanners/spread.js';
import { val, type MarketView } from './view.js';

/**
 * Paper trades of Spread signals (Stage 7, task 1.9). Entry = the signal's own execution at
 * opening (order-book VWAP for the configured position, top of book when the book was missing).
 * Exit when the signal resolves or after `paperMaxHoldingHours`: sell the long leg into the bids and
 * buy the short leg back from the asks, VWAP again. Fees on all four fills; funding from the
 * settlements visible in the stored snapshots. Analytical record only: nothing goes to an exchange.
 */

export interface PaperTradeOpen {
  signalId: string;
  scanner: string;
  asset: string;
  longExchange: ExchangeId;
  longSymbol: string;
  longMultiplier: number;
  longContractSize: number;
  shortExchange: ExchangeId;
  shortSymbol: string;
  shortMultiplier: number;
  shortContractSize: number;
  qty: number;
  positionUsd: number;
  longFeeRate: number;
  shortFeeRate: number;
  entryAt: number;
  entryLong: number;
  entryShort: number;
  notes: string[];
}

export interface PaperTradeClose {
  status: 'closed' | 'failed';
  exitAt: number;
  exitLong: number | null;
  exitShort: number | null;
  exitReason: 'resolved' | 'max_hold';
  grossUsd: number | null;
  feesUsd: number | null;
  fundingUsd: number | null;
  netUsd: number | null;
  netPct: number | null;
  notes: string[];
}

export interface PaperStore {
  open(t: PaperTradeOpen): Promise<void>;
  close(signalId: string, c: PaperTradeClose): Promise<void>;
  loadOpen(): Promise<PaperTradeOpen[]>;
}

/** Funding data of one instrument in a time range (oldest first). */
export interface FundingHistory {
  /** Per-minute snapshots (live rate, next funding time, mark). */
  series(exchange: string, symbol: string, from: number, to: number): Promise<FundingPoint[]>;
  /** Settlements from the exchange's history (`funding_settlements`) with from < at ≤ to. */
  settlements(exchange: string, symbol: string, from: number, to: number): Promise<StoredSettlement[]>;
}

/** Stop trying to close a trade without any usable price after this long. */
const EXIT_GIVE_UP_MS = 15 * 60_000;
/** Snapshot gaps longer than this may hide a settlement. */
const FUNDING_GAP_MS = 10 * 60_000;

interface Open {
  dto: SignalDto | null;
  trade: PaperTradeOpen;
  stored: boolean;
  closing: boolean;
  exitSince: number | null;
  exitReason: 'resolved' | 'max_hold' | null;
  chain: Promise<void>;
}

/** The trade a spread signal opens, from its data at opening; null when the data is incomplete. */
export function paperEntry(dto: SignalDto): Omit<PaperTradeOpen, 'signalId'> | null {
  const d = dto.data as Partial<SpreadData>;
  if (!d.buy || !d.sell || !d.execution || !(d.qty! > 0)) return null;
  const notes: string[] = [];
  if (d.execution.error) notes.push(`entry at top of book: order book unavailable (${d.execution.error})`);
  else if (!d.execution.buyComplete || !d.execution.sellComplete)
    notes.push('entry VWAP covers only part of the position (thin book)');
  if (d.buy.quote !== d.sell.quote)
    notes.push(`mixed quotes (${d.buy.quote} / ${d.sell.quote}): basis not included`);
  return {
    scanner: dto.scanner,
    asset: dto.asset,
    longExchange: d.buy.exchange,
    longSymbol: d.buy.symbol,
    longMultiplier: d.buy.multiplier,
    longContractSize: d.buy.contractSize,
    shortExchange: d.sell.exchange,
    shortSymbol: d.sell.symbol,
    shortMultiplier: d.sell.multiplier,
    shortContractSize: d.sell.contractSize,
    qty: d.qty!,
    positionUsd: d.positionUsd ?? d.qty! * d.buy.ask,
    longFeeRate: d.buyFeeRate ?? 0,
    shortFeeRate: d.sellFeeRate ?? 0,
    entryAt: dto.firstSeenAt,
    // In each venue's own quote currency, like the exit prices read from its book later
    // (the scanner converts Hyperliquid's USDC prices by `fx` since Stage 7, 2C).
    entryLong: (d.execution.buyVwap ?? d.buy.ask) / (d.buy.fx ?? 1),
    entryShort: (d.execution.sellVwap ?? d.sell.bid) / (d.sell.fx ?? 1),
    notes,
  };
}

export class PaperTrader {
  readonly #store: PaperStore;
  readonly #depth: DepthSource;
  readonly #history: FundingHistory;
  readonly #log: Logger;
  readonly #open: Open[] = [];
  readonly #finishing = new Set<Promise<void>>();

  constructor(store: PaperStore, depth: DepthSource, history: FundingHistory, logger: Logger) {
    this.#store = store;
    this.#depth = depth;
    this.#history = history;
    this.#log = logger.child({ component: 'paper' });
  }

  onOpened(dto: SignalDto): void {
    if (dto.scanner !== 'spread') return;
    const entry = paperEntry(dto);
    if (!entry) return;
    this.#open.push({
      dto,
      trade: { ...entry, signalId: '' },
      stored: false,
      closing: false,
      exitSince: null,
      exitReason: null,
      chain: Promise.resolve(),
    });
  }

  async restore(): Promise<number> {
    const rows = await this.#store.loadOpen();
    for (const trade of rows)
      this.#open.push({
        dto: null,
        trade,
        stored: true,
        closing: false,
        exitSince: null,
        exitReason: null,
        chain: Promise.resolve(),
      });
    return rows.length;
  }

  get openCount(): number {
    return this.#open.length;
  }

  /**
   * `activeIds`: ids of the scanner's open signals; a trade whose signal is not among them is
   * closed. Exits run in the background and never hold up the engine tick.
   */
  tick(view: MarketView, now: number, activeIds: ReadonlySet<string>, maxHoldingHours: number): void {
    for (let i = this.#open.length - 1; i >= 0; i--) {
      const o = this.#open[i]!;
      if (!o.stored) {
        if (!o.dto?.id) continue;
        o.trade.signalId = o.dto.id;
        o.stored = true;
        const t = { ...o.trade, notes: [...o.trade.notes] };
        this.#enqueue(o, () => this.#store.open(t));
      }
      if (o.closing) continue;
      if (o.exitReason === null) {
        if (!activeIds.has(o.trade.signalId)) o.exitReason = 'resolved';
        else if (now - o.trade.entryAt >= maxHoldingHours * 3_600_000) o.exitReason = 'max_hold';
        else continue;
        o.exitSince = now;
      }
      o.closing = true;
      const top = topOfBook(view, o.trade);
      this.#enqueue(o, async () => {
        const done = await this.#close(o, top, now);
        o.closing = false;
        if (done) {
          const idx = this.#open.indexOf(o);
          if (idx !== -1) this.#open.splice(idx, 1);
          const p = o.chain.finally(() => this.#finishing.delete(p));
          this.#finishing.add(p);
        }
      });
    }
  }

  async settle(): Promise<void> {
    // Closing can enqueue nothing further, but a close may finish while we wait: loop until quiet.
    for (let i = 0; i < 3; i++) await Promise.all([...this.#open.map((o) => o.chain), ...this.#finishing]);
  }

  /** True when the trade is finished (closed or failed). */
  async #close(o: Open, top: { long: number | null; short: number | null }, now: number): Promise<boolean> {
    const t = o.trade;
    const notes = [...t.notes];
    let exitLong: number | null = null;
    let exitShort: number | null = null;
    try {
      const [lb, sb] = await Promise.all([
        this.#depth.fetch(t.longExchange, t.longSymbol, t.longContractSize),
        this.#depth.fetch(t.shortExchange, t.shortSymbol, t.shortContractSize),
      ]);
      // Books are per base unit of each contract: convert the asset quantity, then back to asset prices.
      const l = vwap(lb.bids, t.qty / t.longMultiplier);
      const s = vwap(sb.asks, t.qty / t.shortMultiplier);
      if (l && s) {
        exitLong = l.vwap / t.longMultiplier;
        exitShort = s.vwap / t.shortMultiplier;
        if (!l.complete || !s.complete) notes.push('exit VWAP covers only part of the position (thin book)');
      }
    } catch (err) {
      notes.push(`exit at top of book: order book unavailable (${(err as Error).message})`);
    }
    if (exitLong === null || exitShort === null) {
      if (top.long === null || top.short === null) {
        if (now - (o.exitSince ?? now) < EXIT_GIVE_UP_MS) return false; // retry on a later tick
        await this.#store.close(t.signalId, {
          status: 'failed',
          exitAt: now,
          exitLong: null,
          exitShort: null,
          exitReason: o.exitReason!,
          grossUsd: null,
          feesUsd: null,
          fundingUsd: null,
          netUsd: null,
          netPct: null,
          notes: [...notes, 'no order book and no fresh top of book within 15 minutes of the exit'],
        });
        return true;
      }
      if (!notes.some((n) => n.startsWith('exit at top of book')))
        notes.push('exit at top of book: order book had no usable depth');
      exitLong = top.long;
      exitShort = top.short;
    }
    const fundingUsd = await this.#funding(t, now, notes);
    const r = paperTradeResult({
      qty: t.qty,
      entryLong: t.entryLong,
      entryShort: t.entryShort,
      exitLong,
      exitShort,
      longFeeRate: t.longFeeRate,
      shortFeeRate: t.shortFeeRate,
      fundingUsd,
    });
    await this.#store.close(t.signalId, {
      status: 'closed',
      exitAt: now,
      exitLong,
      exitShort,
      exitReason: o.exitReason!,
      grossUsd: r.grossUsd,
      feesUsd: r.feesUsd,
      fundingUsd: r.fundingUsd,
      netUsd: r.netUsd,
      netPct: r.netPct,
      notes,
    });
    this.#log.info(
      {
        signalId: t.signalId,
        asset: t.asset,
        netUsd: Math.round(r.netUsd * 100) / 100,
        reason: o.exitReason,
      },
      'paper trade closed',
    );
    return true;
  }

  /**
   * Funding paid by both legs between entry and exit; null (with a note) when unknown. Settled
   * rates from the exchanges' history where stored (task 1.13); a settlement the history does not
   * hold yet (the collector fetches them a few minutes after they happen) is inferred from the
   * snapshots and the note says so.
   */
  async #funding(t: PaperTradeOpen, exitAt: number, notes: string[]): Promise<number | null> {
    try {
      // A little history before entry lets the first settlement after entry be detected.
      const from = t.entryAt - FUNDING_GAP_MS;
      const [lp, sp, ls, ss] = await Promise.all([
        this.#history.series(t.longExchange, t.longSymbol, from, exitAt),
        this.#history.series(t.shortExchange, t.shortSymbol, from, exitAt),
        this.#history.settlements(t.longExchange, t.longSymbol, t.entryAt, exitAt),
        this.#history.settlements(t.shortExchange, t.shortSymbol, t.entryAt, exitAt),
      ]);
      const inWindow = (points: FundingPoint[]) =>
        inferSettlements(points).filter((s) => s.at > t.entryAt && s.at <= exitAt);
      const lm = mergeSettlements(ls, inWindow(lp), lp);
      const sm = mergeSettlements(ss, inWindow(sp), sp);
      const long = legFundingUsd(lm.settlements, t.entryAt, exitAt, t.qty, t.longMultiplier, 1);
      const short = legFundingUsd(sm.settlements, t.entryAt, exitAt, t.qty, t.shortMultiplier, -1);
      // Without stored settlements, a gap in the snapshots may hide one.
      if (
        (ls.length === 0 && largestGapMs(lp, t.entryAt, exitAt) > FUNDING_GAP_MS) ||
        (ss.length === 0 && largestGapMs(sp, t.entryAt, exitAt) > FUNDING_GAP_MS)
      )
        notes.push('funding may be incomplete: gap in stored snapshots');
      if (long === null || short === null) {
        notes.push('funding unknown: a settlement without mark price');
        return null;
      }
      const fromHistory = lm.fromHistory + sm.fromHistory;
      const inferred = lm.inferred + sm.inferred;
      if (inferred > 0 && fromHistory > 0)
        notes.push(
          `funding partly inferred from stored snapshots: ${inferred} of ${inferred + fromHistory} settlements not yet in the exchange history`,
        );
      else if (inferred > 0)
        notes.push('funding inferred from stored snapshots (live rate taken as the settled rate)');
      else if (fromHistory > 0) notes.push("funding from the exchanges' settlement history");
      return long + short;
    } catch (err) {
      notes.push(`funding unknown: ${(err as Error).message}`);
      return null;
    }
  }

  #enqueue(o: Open, task: () => Promise<void>): void {
    o.chain = o.chain.then(task).catch((err: unknown) => {
      o.closing = false;
      this.#log.warn({ signalId: o.trade.signalId, err: (err as Error).message }, 'paper trade write failed');
    });
  }
}

/** Fresh best bid of the long leg and best ask of the short leg, per asset unit. */
function topOfBook(view: MarketView, t: PaperTradeOpen): { long: number | null; short: number | null } {
  if (view.staleExchanges.includes(t.longExchange) || view.staleExchanges.includes(t.shortExchange))
    return { long: null, short: null };
  let long: number | null = null;
  let short: number | null = null;
  for (const r of view.rows) {
    if (r.exchange === t.longExchange && r.symbol === t.longSymbol) {
      const b = val(r.fields.bid);
      long = b !== null && b > 0 ? b / t.longMultiplier : null;
    } else if (r.exchange === t.shortExchange && r.symbol === t.shortSymbol) {
      const a = val(r.fields.ask);
      short = a !== null && a > 0 ? a / t.shortMultiplier : null;
    }
  }
  return { long, short };
}
