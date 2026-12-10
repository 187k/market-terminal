import {
  directionalMovePct,
  funding24h,
  grossSpreadPct,
  pairMovePct,
  updateExcursion,
  type Excursion,
} from '@mip/analytics';
import {
  OUTCOME_HORIZONS,
  type FundingData,
  type Logger,
  type OpenInterestData,
  type OutcomeHorizon,
  type SignalDto,
  type SpreadData,
  type LiquidationsData,
  type CarryData,
  type ActivityData,
  type CrowdData,
  type LeadLagData,
  type ListingsData,
  type WhalesData,
} from '@mip/core';
import { val, type MarketView, type ViewRow } from './view.js';

/**
 * Outcome tracking (Stage 7, tasks 1.7–1.8): what the market did after each signal opened.
 *
 * - Entry = the first fresh observation after opening (normally the next engine tick, ≤ 1 s).
 * - Each tick samples the move in the signal's direction for MFE / MAE.
 * - At each horizon one row is written with the observed values, or with the reason when the data
 *   was stale or missing within the grace period. Nothing is interpolated.
 * - State lives in PostgreSQL (`signals.outcome`, pending `signal_outcomes` rows), so tracking
 *   continues after a restart; a gap in sampling marks the excursions as incomplete.
 */

export type OutcomeSubject =
  | { kind: 'price'; exchange: string; symbol: string; side: 1 | -1 | null }
  | { kind: 'pair'; long: { exchange: string; symbol: string }; short: { exchange: string; symbol: string } };

/** Persisted in `signals.outcome`. */
export interface OutcomeState {
  v: 1;
  subject: OutcomeSubject;
  /** Exchange, or "long/short" exchanges of a pair: the group key for "by exchange". */
  venue: string;
  entryAt: number;
  /** Price kind: last of the instrument. Pair: last of the long and short legs. */
  entry: { a: number; b: number | null; openInterest: number | null };
  mfe: number;
  mae: number;
  sampledAt: number;
  /** False once sampling had a gap (restart, sleep): excursions may miss extremes. */
  complete: boolean;
}

export interface OutcomeValues {
  status: 'done' | 'missing';
  observedAt: number | null;
  last: number | null;
  mark: number | null;
  fundingRate: number | null;
  openInterest: number | null;
  metric: number | null;
  movePct: number | null;
  maxFavourablePct: number | null;
  maxAdversePct: number | null;
  pathComplete: boolean;
  reason: string | null;
}

export interface PendingHorizon {
  horizon: OutcomeHorizon;
  dueAt: number;
}

/** Persistence (PostgreSQL in production, memory in tests). */
export interface OutcomeStore {
  /** Saves the state and one row per horizon (pending, or missing with a reason). */
  start(
    signalId: string,
    state: OutcomeState | null,
    rows: (PendingHorizon & { status: 'pending' | 'missing'; reason: string | null })[],
  ): Promise<void>;
  record(signalId: string, horizon: OutcomeHorizon, values: OutcomeValues): Promise<void>;
  saveState(signalId: string, state: OutcomeState): Promise<void>;
  /** Tracked signals that still have pending horizons. */
  loadPending(): Promise<
    {
      signalId: string;
      scanner: string;
      firstSeenAt: number;
      state: OutcomeState;
      pending: PendingHorizon[];
    }[]
  >;
}

const MIN = 60_000;
const HORIZON_MS: Record<Exclude<OutcomeHorizon, 'funding'>, number> = {
  '1m': MIN,
  '5m': 5 * MIN,
  '15m': 15 * MIN,
  '1h': 60 * MIN,
  '4h': 240 * MIN,
  '24h': 1440 * MIN,
};
/** The funding horizon is observed just after the settlement. */
const AFTER_SETTLEMENT_MS = MIN;
/** Without a fresh price this long after opening, the signal is not tracked. */
const ENTRY_TIMEOUT_MS = 30_000;
/** Sampling gaps longer than this mark the excursions as incomplete. */
const SAMPLE_GAP_MS = 60_000;
/** Running MFE / MAE are written to the database at most this often per signal. */
const SAVE_STATE_EVERY_MS = 120_000;

/** How long after a horizon a fresh observation is still accepted. */
export function graceMs(horizon: OutcomeHorizon): number {
  const span = horizon === 'funding' ? 60 * MIN : HORIZON_MS[horizon];
  return Math.max(10_000, Math.min(5 * MIN, span / 10));
}

/** What a signal's outcome is measured on, and which way counts as "in its direction". */
export function subjectOf(s: SignalDto): OutcomeSubject | null {
  const d = s.data;
  switch (s.scanner) {
    case 'fair-price':
    case 'twap': {
      const side =
        s.direction === 'LONG' || s.direction === 'BUY'
          ? 1
          : s.direction === 'SHORT' || s.direction === 'SELL'
            ? -1
            : null;
      if (typeof d.exchange !== 'string' || typeof d.symbol !== 'string') return null;
      return { kind: 'price', exchange: d.exchange, symbol: d.symbol, side };
    }
    case 'open-interest': {
      const oi = d as Partial<OpenInterestData>;
      if (typeof oi.exchange !== 'string' || typeof oi.symbol !== 'string') return null;
      // OI has no price direction of its own: the price direction during the OI move is used
      // (trend-continuation reading); no direction when price did not move.
      const w = oi.primaryWindow ? oi.windows?.[oi.primaryWindow] : undefined;
      const p = w?.available ? w.priceChangePct : null;
      const side = typeof p === 'number' && p !== 0 ? (p > 0 ? 1 : -1) : null;
      return { kind: 'price', exchange: oi.exchange, symbol: oi.symbol, side };
    }
    case 'funding': {
      const f = d as Partial<FundingData>;
      if (f.kind === 'arbitrage' && f.long && f.short)
        return {
          kind: 'pair',
          long: { exchange: f.long.exchange, symbol: f.long.symbol },
          short: { exchange: f.short.exchange, symbol: f.short.symbol },
        };
      if (f.kind === 'extreme' && f.leg) {
        // The side that receives funding: short when funding is positive, long when negative.
        const side = f.leg.rate > 0 ? -1 : f.leg.rate < 0 ? 1 : null;
        return { kind: 'price', exchange: f.leg.exchange, symbol: f.leg.symbol, side };
      }
      return null;
    }
    case 'liquidations': {
      // Cascade: continuation (longs liquidated → price down). Exhausting: the reversal reading.
      const l = d as Partial<LiquidationsData>;
      if (typeof l.exchange !== 'string' || typeof l.symbol !== 'string' || !l.side) return null;
      const push = l.side === 'long' ? -1 : 1;
      return {
        kind: 'price',
        exchange: l.exchange,
        symbol: l.symbol,
        side: l.kind === 'exhausting' ? (-push as 1 | -1) : push,
      };
    }
    case 'carry': {
      const c = d as Partial<CarryData>;
      if (!c.long || !c.short) return null;
      return {
        kind: 'pair',
        long: { exchange: c.long.exchange, symbol: c.long.symbol },
        short: { exchange: c.short.exchange, symbol: c.short.symbol },
      };
    }
    case 'activity': {
      // No direction of its own: the price direction during the anomaly (continuation reading).
      const a = d as Partial<ActivityData>;
      if (typeof a.exchange !== 'string' || typeof a.symbol !== 'string') return null;
      const p = a.priceChangePct;
      const side = typeof p === 'number' && p !== 0 ? (p > 0 ? 1 : -1) : null;
      return { kind: 'price', exchange: a.exchange, symbol: a.symbol, side };
    }
    case 'crowd': {
      // Crowded side: the contrarian reading (against the crowd). Divergence: with the top traders.
      const c = d as Partial<CrowdData>;
      if (typeof c.exchange !== 'string' || typeof c.symbol !== 'string' || !c.side) return null;
      const lean = c.side === 'long' ? 1 : -1;
      return {
        kind: 'price',
        exchange: c.exchange,
        symbol: c.symbol,
        side: c.kind === 'crowded' ? (-lean as 1 | -1) : lean,
      };
    }
    case 'listings': {
      // No direction: the new instrument's price path is recorded without a hit / miss.
      const l = d as Partial<ListingsData>;
      if (l.kind !== 'listing' || typeof l.exchange !== 'string' || typeof l.symbol !== 'string') return null;
      return { kind: 'price', exchange: l.exchange, symbol: l.symbol, side: null };
    }
    case 'whales': {
      // Open / increase: with the position. Near liquidation: further against it. Reductions: none.
      const w = d as Partial<WhalesData>;
      if (typeof w.exchange !== 'string' || typeof w.symbol !== 'string' || !w.side) return null;
      const pos = w.side === 'long' ? 1 : -1;
      const side =
        w.kind === 'open' || w.kind === 'increase'
          ? pos
          : w.kind === 'near_liquidation'
            ? (-pos as 1 | -1)
            : null;
      return { kind: 'price', exchange: w.exchange, symbol: w.symbol, side };
    }
    case 'lead-lag': {
      // The lagging venue catches up with the leader's move.
      const x = d as Partial<LeadLagData>;
      if (typeof x.exchange !== 'string' || typeof x.symbol !== 'string' || !x.move) return null;
      return { kind: 'price', exchange: x.exchange, symbol: x.symbol, side: x.move === 'up' ? 1 : -1 };
    }
    case 'spread': {
      const sp = d as Partial<SpreadData>;
      if (!sp.buy || !sp.sell) return null;
      return {
        kind: 'pair',
        long: { exchange: sp.buy.exchange, symbol: sp.buy.symbol },
        short: { exchange: sp.sell.exchange, symbol: sp.sell.symbol },
      };
    }
    default:
      return null;
  }
}

const venueOf = (s: OutcomeSubject) =>
  s.kind === 'price' ? s.exchange : `${s.long.exchange}/${s.short.exchange}`;

interface Obs {
  last: number;
  mark: number | null;
  fundingRate: number | null;
  fundingIntervalHours: number | null;
  openInterest: number | null;
  nextFundingTime: number | null;
  bid: number | null;
  ask: number | null;
  multiplier: number;
}

type Lookup = (exchange: string, symbol: string) => Obs | string;

function lookupIn(view: MarketView): Lookup {
  const rows = new Map<string, ViewRow>();
  for (const r of view.rows) rows.set(`${r.exchange}:${r.symbol}`, r);
  const stale = new Set<string>(view.staleExchanges);
  return (exchange, symbol) => {
    if (stale.has(exchange)) return `no fresh data from ${exchange}`;
    const r = rows.get(`${exchange}:${symbol}`);
    if (!r) return `${exchange} ${symbol} not in the market data`;
    const last = val(r.fields.last);
    if (last === null || !(last > 0)) return `${exchange} ${symbol}: last price not fresh`;
    return {
      last,
      mark: val(r.fields.mark),
      fundingRate: val(r.fields.fundingRate),
      fundingIntervalHours: val(r.fields.fundingIntervalHours),
      openInterest: val(r.fields.openInterest),
      nextFundingTime: val(r.fields.nextFundingTime),
      bid: val(r.fields.bid),
      ask: val(r.fields.ask),
      multiplier: r.instrument?.multiplier ?? 1,
    };
  };
}

const r24 = (o: Obs) =>
  o.fundingRate !== null && o.fundingIntervalHours !== null
    ? funding24h(o.fundingRate, o.fundingIntervalHours)
    : null;

/** One observation of the subject: primary values, move and key figure; or why there is none. */
function observe(
  scanner: string,
  subject: OutcomeSubject,
  entry: OutcomeState['entry'] | null,
  look: Lookup,
): { a: Obs; b: Obs | null; move: number | null; metric: number | null } | string {
  if (subject.kind === 'price') {
    const a = look(subject.exchange, subject.symbol);
    if (typeof a === 'string') return a;
    const move = entry && subject.side !== null ? directionalMovePct(entry.a, a.last, subject.side) : null;
    let metric: number | null = null;
    if (scanner === 'fair-price' && a.mark !== null && a.mark > 0)
      metric = ((a.last - a.mark) / a.mark) * 100;
    else if (
      (scanner === 'open-interest' || scanner === 'liquidations' || scanner === 'activity') &&
      entry?.openInterest &&
      a.openInterest !== null
    )
      metric = ((a.openInterest - entry.openInterest) / entry.openInterest) * 100;
    else if (scanner === 'funding' || scanner === 'crowd') {
      const r = r24(a);
      metric = r === null ? null : r * 100;
    }
    return { a, b: null, move, metric };
  }
  const a = look(subject.long.exchange, subject.long.symbol);
  if (typeof a === 'string') return a;
  const b = look(subject.short.exchange, subject.short.symbol);
  if (typeof b === 'string') return b;
  const move = entry && entry.b !== null ? pairMovePct(entry.a, a.last, entry.b, b.last) : null;
  let metric: number | null = null;
  if (scanner === 'spread' && a.ask !== null && b.bid !== null)
    metric = grossSpreadPct(a.ask / a.multiplier, b.bid / b.multiplier);
  else if (scanner === 'funding' || scanner === 'carry') {
    const ra = r24(a);
    const rb = r24(b);
    metric = ra === null || rb === null ? null : (rb - ra) * 100;
  }
  return { a, b, move, metric };
}

function missingValues(pathComplete: boolean, reason: string): OutcomeValues {
  return {
    status: 'missing',
    observedAt: null,
    last: null,
    mark: null,
    fundingRate: null,
    openInterest: null,
    metric: null,
    movePct: null,
    maxFavourablePct: null,
    maxAdversePct: null,
    pathComplete,
    reason,
  };
}

interface Tracker {
  dto: SignalDto | null;
  signalId: string;
  scanner: string;
  openedAt: number;
  subject: OutcomeSubject;
  state: OutcomeState | null;
  pending: PendingHorizon[];
  savedAt: number;
  dirty: boolean;
  chain: Promise<void>;
  /** When tracking resumed after a restart (horizons due before it were not observed). */
  resumedAt: number | null;
}

export class OutcomeTracker {
  readonly #store: OutcomeStore;
  readonly #log: Logger;
  readonly #trackers: Tracker[] = [];
  /** Writes of trackers that finished, until they complete. */
  readonly #finishing = new Set<Promise<void>>();

  constructor(store: OutcomeStore, logger: Logger) {
    this.#store = store;
    this.#log = logger.child({ component: 'outcomes' });
  }

  /** Signal engine hook: start tracking a newly opened signal. */
  onOpened(dto: SignalDto): void {
    const subject = subjectOf(dto);
    if (!subject) return;
    this.#trackers.push({
      dto,
      signalId: '',
      scanner: dto.scanner,
      openedAt: dto.firstSeenAt,
      subject,
      state: null,
      pending: [],
      savedAt: dto.firstSeenAt,
      dirty: false,
      chain: Promise.resolve(),
      resumedAt: null,
    });
  }

  /** Reloads tracked signals with pending horizons after a restart. */
  async restore(now: number): Promise<number> {
    const rows = await this.#store.loadPending();
    for (const r of rows) {
      const state = { ...r.state };
      if (now - state.sampledAt > SAMPLE_GAP_MS) state.complete = false;
      this.#trackers.push({
        dto: null,
        signalId: r.signalId,
        scanner: r.scanner,
        openedAt: r.firstSeenAt,
        subject: state.subject,
        state,
        pending: [...r.pending].sort((a, b) => a.dueAt - b.dueAt),
        savedAt: now,
        dirty: true,
        chain: Promise.resolve(),
        resumedAt: now,
      });
    }
    return rows.length;
  }

  /** Number of signals currently tracked. */
  get size(): number {
    return this.#trackers.length;
  }

  tick(view: MarketView, now: number): void {
    const look = lookupIn(view);
    for (let i = this.#trackers.length - 1; i >= 0; i--) {
      const t = this.#trackers[i]!;
      if (!t.signalId) {
        if (!t.dto?.id) continue; // the signal row is not stored yet
        t.signalId = t.dto.id;
      }
      if (!t.state) {
        if (this.#begin(t, look, now)) this.#finish(i);
        continue;
      }
      if (this.#sample(t, look, now)) this.#finish(i);
    }
  }

  /** Waits for every queued write (tests, shutdown). */
  async settle(): Promise<void> {
    await Promise.all([...this.#trackers.map((t) => t.chain), ...this.#finishing]);
  }

  #finish(i: number): void {
    const [t] = this.#trackers.splice(i, 1);
    if (!t) return;
    const p = t.chain.finally(() => this.#finishing.delete(p));
    this.#finishing.add(p);
  }

  /** First fresh observation = entry. True when the tracker is finished (gave up). */
  #begin(t: Tracker, look: Lookup, now: number): boolean {
    const o = observe(t.scanner, t.subject, null, look);
    if (typeof o === 'string') {
      if (now - t.openedAt < ENTRY_TIMEOUT_MS) return false;
      const reason = `not tracked: ${o} at opening`;
      const rows = this.#horizons(t.openedAt, null).map((h) => ({
        ...h,
        status: 'missing' as const,
        reason,
      }));
      this.#enqueue(t, () => this.#store.start(t.signalId, null, rows));
      return true;
    }
    t.state = {
      v: 1,
      subject: t.subject,
      venue: venueOf(t.subject),
      entryAt: now,
      entry: { a: o.a.last, b: o.b?.last ?? null, openInterest: o.a.openInterest },
      mfe: 0,
      mae: 0,
      sampledAt: now,
      complete: true,
    };
    const nextFunding = [o.a.nextFundingTime, o.b?.nextFundingTime ?? null].filter(
      (x): x is number => x !== null && x > now,
    );
    const horizons = this.#horizons(t.openedAt, nextFunding.length ? Math.min(...nextFunding) : null);
    t.pending = horizons.filter((h) => h.dueAt > 0).sort((a, b) => a.dueAt - b.dueAt);
    const rows = horizons.map((h) =>
      h.dueAt > 0
        ? { ...h, status: 'pending' as const, reason: null }
        : { ...h, dueAt: t.openedAt, status: 'missing' as const, reason: 'next funding time not known' },
    );
    const state = { ...t.state };
    t.savedAt = now;
    this.#enqueue(t, () => this.#store.start(t.signalId, state, rows));
    return false;
  }

  #horizons(openedAt: number, nextFunding: number | null): PendingHorizon[] {
    return OUTCOME_HORIZONS.map((horizon) => ({
      horizon,
      dueAt:
        horizon === 'funding'
          ? nextFunding === null
            ? 0
            : nextFunding + AFTER_SETTLEMENT_MS
          : openedAt + HORIZON_MS[horizon],
    }));
  }

  /** Samples the move and records due horizons. True when every horizon is recorded. */
  #sample(t: Tracker, look: Lookup, now: number): boolean {
    const state = t.state!;
    const o = observe(t.scanner, t.subject, state.entry, look);
    if (typeof o !== 'string') {
      if (now - state.sampledAt > SAMPLE_GAP_MS) state.complete = false;
      if (o.move !== null) {
        const x: Excursion = updateExcursion(state, o.move);
        state.mfe = x.mfe;
        state.mae = x.mae;
      }
      state.sampledAt = now;
      t.dirty = true;
    }
    while (t.pending.length > 0 && t.pending[0]!.dueAt <= now) {
      const h = t.pending[0]!;
      const grace = graceMs(h.horizon);
      let values: OutcomeValues;
      if (now > h.dueAt + grace) {
        // Too late for this horizon: a later value would not be its outcome.
        const notRunning = t.resumedAt !== null && t.resumedAt > h.dueAt + grace;
        values = missingValues(
          state.complete,
          notRunning
            ? 'engine was not running at the horizon'
            : typeof o === 'string'
              ? o
              : 'not sampled within the grace period',
        );
      } else if (typeof o !== 'string') {
        values = {
          status: 'done',
          observedAt: now,
          last: o.a.last,
          mark: o.a.mark,
          fundingRate: o.a.fundingRate,
          openInterest: o.a.openInterest,
          metric: o.metric,
          movePct: o.move,
          maxFavourablePct: o.move === null ? null : state.mfe,
          maxAdversePct: o.move === null ? null : state.mae,
          pathComplete: state.complete,
          reason:
            t.subject.kind === 'price' && t.subject.side === null
              ? 'no direction (price did not move)'
              : null,
        };
      } else break; // wait for fresh data within the grace period
      t.pending.shift();
      const horizon = h.horizon;
      this.#enqueue(t, () => this.#store.record(t.signalId, horizon, values));
    }
    if (t.pending.length === 0) {
      const snapshot = { ...state };
      this.#enqueue(t, () => this.#store.saveState(t.signalId, snapshot));
      return true;
    }
    if (t.dirty && now - t.savedAt >= SAVE_STATE_EVERY_MS) {
      t.dirty = false;
      t.savedAt = now;
      const snapshot = { ...state };
      this.#enqueue(t, () => this.#store.saveState(t.signalId, snapshot));
    }
    return false;
  }

  #enqueue(t: Tracker, task: () => Promise<void>): void {
    t.chain = t.chain.then(task).catch((err: unknown) => {
      this.#log.warn({ signalId: t.signalId, err: (err as Error).message }, 'outcome write failed');
    });
  }
}
