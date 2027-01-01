import {
  assumedMaintenanceRate,
  fillFeeUsd,
  fillSlippageUsd,
  isLiquidated,
  isolatedBankruptcyPrice,
  isolatedLiquidationPrice,
  legGrossUsd,
  levelFromPct,
  levelHit,
  missingMinutes,
  moneyNumber,
  openLegPnlUsd,
  replayGap,
  settlementTimes,
  sizeFor,
  takerFill,
  toMoney,
  type GapCandle,
  type GapExit,
} from '@mip/analytics';
import type { MarketView } from '@mip/bus';
import {
  SIM_RULES,
  type ExchangeId,
  type Logger,
  type MarketKind,
  type QuoteRate,
  type SimExitReason,
  type SimFeeSource,
  type SimPlanOption,
  type SimSide,
  type SimSkipReason,
} from '@mip/core';
import type { Book, BookSource } from './books.js';
import type {
  Account,
  Closing,
  Fill,
  Intent,
  Leg,
  NewIntent,
  NewTrade,
  SimStore,
  Trade,
  VenueCheck,
} from './model.js';
import { fxOf, keyOf, placeOf, quoteKey, quotesOf, type Quote, type Quotes } from './quotes.js';

const MINUTE = 60_000;
/** Check times and excursions are written this often. */
const TOUCH_EVERY_MS = 10_000;
const EQUITY_EVERY_MS = 5 * MINUTE;
const RECONCILE_EVERY_MS = 5 * MINUTE;
/** Gap candles are looked for this often while they are missing. */
const GAP_RETRY_MS = 20_000;
/** A few minutes may lack a candle; more missing than this is no data. */
const GAP_MAX_MISSING_SHARE = 0.05;
/**
 * Hyperliquid sends no candle for a minute without trades (thin coins: most minutes, seen live on
 * 2026-12-28). The collector fetches a range in one piece, so between stored candles a missing minute
 * means that nothing was traded, not that data was lost.
 */
const OMITS_QUIET_MINUTES: ReadonlySet<ExchangeId> = new Set(['hyperliquid']);
/** The collector refills at most this much (CANDLE_BACKFILL_HOURS); before it nothing is known. */
const GAP_MAX_REFILL_MS = 24 * 60 * MINUTE;
/** Candles up to this long after the gap show that the collector has passed its end. */
const GAP_LOOK_AHEAD_MS = 30 * MINUTE;
const EXIT_RETRY_MAX_MS = 10_000;
/** Order books compared per entry when the strategy leaves the exchange open. */
const MAX_BOOKS_COMPARED = 3;

export interface FeeSource {
  /** `market` absent = perpetual. */
  taker(exchange: ExchangeId, now: number, market?: MarketKind): { rate: number; source: SimFeeSource };
}

/** A variant's own exit rule, for exits that are not a price level or a time. */
export type ExitRule = (trade: Trade, quotes: Quotes, now: number) => { detail: string } | null;

export interface BrokerOptions {
  store: SimStore;
  books: BookSource;
  fees: FeeSource;
  rate: () => QuoteRate | null;
  exitRule?: (variantId: string, version: number) => ExitRule | null;
  /** False = the owner stopped the variant: waiting entries are cancelled, open trades run on. */
  enabled?: (accountId: number) => boolean;
  logger: Logger;
  /** Current time, read again after an order book arrived. */
  now?: () => number;
}

interface Position {
  trade: Trade;
  /** Last check with fresh prices on every leg. */
  freshAt: number;
  /** Time without checks that still has to be replayed from candles. */
  gap: { from: number; to: number; since: number; nextTryAt: number } | null;
  exit: {
    reason: SimExitReason;
    detail: string | null;
    since: number;
    attempts: number;
    nextAt: number;
    liquidated: Set<number>;
  } | null;
  /** An exit made at real prices while a gap was still unresolved: it counts only if the gap was clean. */
  held: Closing | null;
  busy: boolean;
  dirty: boolean;
}

/** One exchange option with fresh prices and quantities. */
interface Prepared {
  option: SimPlanOption;
  legs: { q: Quote; side: SimSide; notionalUsd: number; fx: number }[];
  qty: number[];
  stepKnown: boolean;
}

const NO_QUOTES: Quotes = new Map();
/** Spot is paid in full; the specification's leverage is for contracts. It changes no result. */
const SPOT_LEVERAGE = 1;

const leverageOf = (market: MarketKind, legs: number): number =>
  market === 'spot' ? SPOT_LEVERAGE : legs > 1 ? SIM_RULES.leveragePair : SIM_RULES.leverageSingle;

const venueOf = (p: Prepared) => ({ exchange: p.legs[0]!.q.exchange, symbol: p.legs[0]!.q.symbol });

type Quoted = { ok: true; fills: Fill[]; at: number } | { ok: false; reason: 'no_book' | 'too_thin' };

/**
 * The simulated broker (Stage 8): turns intents into virtual positions at real order-book prices and
 * runs them to their exit. It holds no strategy logic and cannot send an order: its only outside calls
 * are the public order books of `BookSource`.
 */
export class SimBroker {
  readonly #o: BrokerOptions;
  readonly #log: Logger;
  readonly #now: () => number;
  readonly #accounts = new Map<number, Account>();
  readonly #positions = new Map<string, Position>();
  /** Coins an account holds or is entering right now. */
  readonly #reserved = new Map<number, Set<string>>();
  #pending: Intent[] = [];
  /** Accounts with entries being filled right now. */
  #entering = 0;
  /** Prices of the newest second. */
  #quotes: Quotes = new Map();
  readonly #tasks = new Set<Promise<unknown>>();
  #touchedAt = 0;
  #reconciledAt = 0;
  /** Trades finished by this process, so a slow read cannot bring one back. */
  readonly #closed = new Set<string>();
  #equityAt: number | null = null;

  constructor(options: BrokerOptions) {
    this.#o = options;
    this.#log = options.logger.child({ component: 'broker' });
    this.#now = options.now ?? Date.now;
  }

  /** Loads open positions and waiting entries after a start. */
  async restore(accounts: readonly Account[]): Promise<{ trades: number; intents: number }> {
    this.setAccounts(accounts);
    for (const trade of await this.#o.store.openTrades()) this.#track(trade);
    this.#pending = await this.#o.store.pendingIntents();
    return { trades: this.#positions.size, intents: this.#pending.length };
  }

  setAccounts(accounts: readonly Account[]): void {
    for (const a of accounts) if (!this.#accounts.has(a.id)) this.#accounts.set(a.id, a);
  }

  get openTrades(): Trade[] {
    return [...this.#positions.values()].map((p) => p.trade);
  }

  get waiting(): number {
    return this.#pending.length;
  }

  balance(accountId: number): bigint | null {
    return this.#accounts.get(accountId)?.balance ?? null;
  }

  /** Takes a strategy's intents for its accounts. An opportunity already seen is ignored. */
  async submit(rows: readonly NewIntent[]): Promise<number> {
    if (rows.length === 0) return 0;
    const added = await this.#o.store.addIntents(rows);
    this.#pending.push(...added);
    return added.length;
  }

  /** Records an opportunity the strategy looked at and declined. */
  async decline(rows: readonly NewIntent[], reason: SimSkipReason, detail: string): Promise<void> {
    if (rows.length > 0) await this.#o.store.addSkipped(rows, reason, detail, this.#now());
  }

  /** One second of work. Order books and writes run in the background; nothing here waits for them. */
  tick(view: MarketView, now: number, spot: Quotes = NO_QUOTES): void {
    const perps = quotesOf(view);
    const quotes = spot.size > 0 ? new Map([...perps, ...spot]) : perps;
    this.#quotes = quotes;
    this.#startEntries(now);
    for (const p of this.#positions.values()) if (!p.busy) this.#check(p, quotes, now);
    if (now - this.#touchedAt >= TOUCH_EVERY_MS) {
      this.#touchedAt = now;
      const dirty = [...this.#positions.values()].filter((p) => p.dirty);
      for (const p of dirty) p.dirty = false;
      if (dirty.length > 0) this.#run('touch', () => this.#o.store.touch(dirty.map((p) => p.trade)));
    }
    if (now - this.#reconciledAt >= RECONCILE_EVERY_MS) {
      if (this.#reconciledAt > 0) this.#run('reconcile', () => this.#reconcile());
      this.#reconciledAt = now;
    }
    this.#recordEquity(quotes, now);
  }

  /** Picks up a trade that was stored although the answer of the write got lost. */
  async #reconcile(): Promise<void> {
    if (this.#entering > 0) return;
    for (const t of await this.#o.store.openTrades()) {
      if (this.#positions.has(t.id) || this.#entering > 0 || this.#closed.has(t.id)) continue;
      this.#log.warn({ trade: t.id }, 'open virtual trade was not tracked; picked up again');
      this.#track(t);
      const account = this.#accounts.get(t.accountId);
      if (account) account.balance = (await this.#o.store.balance(account.id)) ?? account.balance;
    }
  }

  /** Waits for every background task (tests, shutdown). */
  async settle(): Promise<void> {
    while (this.#tasks.size > 0) await Promise.all(this.#tasks);
  }

  /** Funding booked by the funding job: it moves the balance, and the leg's margin while it is open. */
  onFunding(accountId: number, tradeId: string, legId: string, amount: bigint): void {
    const account = this.#accounts.get(accountId);
    if (account) account.balance += amount;
    const trade = this.#positions.get(tradeId)?.trade;
    const leg = trade?.legs.find((l) => l.id === legId);
    if (!trade || !leg) return;
    trade.funding += amount;
    leg.funding += amount;
    leg.liqPrice = liquidationOf(leg);
  }

  // --- Entries ----------------------------------------------------------------------------------

  #startEntries(now: number): void {
    const due = this.#pending.filter((i) => i.plannedAt <= now);
    if (due.length === 0) return;
    this.#pending = this.#pending.filter((i) => i.plannedAt > now);
    // The strongest first where an account cannot take them all.
    due.sort(
      (a, b) => b.priority - a.priority || a.plannedAt - b.plannedAt || Number(BigInt(a.id) - BigInt(b.id)),
    );
    const byAccount = new Map<number, Intent[]>();
    for (const i of due) byAccount.set(i.accountId, [...(byAccount.get(i.accountId) ?? []), i]);
    for (const intents of byAccount.values()) {
      this.#entering++;
      this.#run(
        'entries',
        () => this.#enterAccount(intents, now),
        () => this.#entering--,
      );
    }
  }

  /**
   * Entries of one account that are due together: the strongest take the free places and are filled at
   * the same time, so a slow order book does not delay the others. A place left by a failed entry goes
   * to the next one.
   */
  async #enterAccount(intents: readonly Intent[], now: number): Promise<void> {
    const open = await Promise.all(intents.map((i) => this.#guard(i, () => this.#stillWanted(i, now))));
    let rest = intents.filter((_, i) => open[i]);
    while (rest.length > 0) {
      const wave: Intent[] = [];
      const later: Intent[] = [];
      for (const i of rest) {
        const held = this.#reserved.get(i.accountId) ?? new Set<string>();
        this.#reserved.set(i.accountId, held);
        if (held.has(i.asset)) await this.#skip(i, 'limit', `a trade on ${i.asset} is already open`);
        else if (held.size < SIM_RULES.maxOpenTrades) {
          held.add(i.asset);
          wave.push(i);
        } else later.push(i);
      }
      if (wave.length === 0) {
        for (const i of later)
          await this.#skip(i, 'limit', `${SIM_RULES.maxOpenTrades} trades are already open`);
        return;
      }
      const opened = await Promise.all(
        wave.map((i) => this.#guard(i, () => this.#enter(i, this.#quotes, now))),
      );
      wave.forEach((i, k) => {
        if (!opened[k]) this.#reserved.get(i.accountId)?.delete(i.asset);
      });
      rest = later;
    }
  }

  /** Runs a step of an entry; after an error, usually the database, the entry is tried again. */
  async #guard(intent: Intent, step: () => Promise<boolean>): Promise<boolean> {
    try {
      return await step();
    } catch (err) {
      // After a minute it counts as missed.
      this.#log.warn({ intent: intent.id, err: (err as Error).message }, 'entry failed, trying again');
      this.#pending.push(intent);
      return false;
    }
  }

  async #skip(intent: Intent, reason: SimSkipReason, detail: string): Promise<false> {
    await this.#o.store.skip(intent.id, reason, detail, this.#now());
    return false;
  }

  /** Time, signal and account, before a place in the account is taken. */
  async #stillWanted(intent: Intent, now: number): Promise<boolean> {
    const { plan } = intent;
    if (!this.#accounts.has(intent.accountId)) return this.#skip(intent, 'rule', 'account not active');
    if (now - intent.plannedAt > SIM_RULES.missedAfterMs)
      return this.#skip(
        intent,
        'missed',
        `the simulator was not running at the planned time (${Math.round((now - intent.plannedAt) / 1000)} s late)`,
      );
    if (plan.exitAt !== null && plan.exitAt <= now)
      return this.#skip(intent, 'rule', 'the exit time has already passed');
    if (this.#o.enabled?.(intent.accountId) === false)
      return this.#skip(intent, 'rule', 'the variant was stopped');
    const end = plan.cancelOnEnd;
    if (end && (await this.#o.store.findingEnded(end.scanner, end.findingKey, intent.decidedAt)))
      return this.#skip(intent, 'rule', 'the signal ended before the entry');
    return true;
  }

  /** Fills one entry whose place is reserved. False = not opened. */
  async #enter(intent: Intent, quotes: Quotes, now: number): Promise<boolean> {
    const skip = (reason: SimSkipReason, detail: string) => this.#skip(intent, reason, detail);
    const { plan } = intent;
    const account = this.#accounts.get(intent.accountId)!;
    const options = plan.options ?? [
      { legs: plan.legs, stop: plan.stop, target: plan.target, refPrice: plan.refPrice },
    ];
    const venues: VenueCheck[] = [];
    const usable: Prepared[] = [];
    let problem: { reason: SimSkipReason; detail: string } = {
      reason: 'rule',
      detail: 'the plan has no legs',
    };
    for (const option of options) {
      const p = this.#prepare(option, quotes, now);
      if ('reason' in p) {
        problem = p;
        const first = option.legs[0];
        if (first)
          venues.push({ exchange: first.exchange, symbol: first.symbol, costPct: null, note: p.detail });
      } else usable.push(p);
    }
    if (usable.length === 0) return skip(problem.reason, problem.detail);

    const needed = Math.max(
      ...usable.map((u) =>
        u.legs.reduce((n, l) => n + l.notionalUsd / leverageOf(l.q.market, u.legs.length), 0),
      ),
    );
    if (moneyNumber(account.balance) - this.#marginInUse(account.id) < needed)
      return skip('limit', 'not enough free margin');

    let result: { chosen: Prepared; fills: Fill[]; at: number } | null = null;
    for (const p of await this.#cheapestFirst(usable, venues, now)) {
      const got = await this.#quoteAll(
        p.legs.map((l, i) => ({ q: l.q, orderSide: l.side, qty: p.qty[i]!, fx: l.fx })),
        true,
      );
      if (got.ok) {
        result = { chosen: p, fills: got.fills, at: got.at };
        break;
      }
      problem = {
        reason: got.reason,
        detail:
          got.reason === 'no_book'
            ? 'no order book, and the best level does not cover the size'
            : `the visible book is too thin, or the fill is more than ${SIM_RULES.maxEntrySlippagePct} % from the mid price`,
      };
    }
    if (!result) return skip(problem.reason, problem.detail);
    const { chosen, fills, at } = result;
    const levels = { stop: chosen.option.stop, target: chosen.option.target };
    const trade = await this.#o.store.openTrade(
      this.#newTrade(intent, account, levels, chosen.legs, fills, at, chosen.stepKnown, venues),
    );
    account.balance -= trade.fees;
    this.#track(trade);
    this.#log.info(
      { trade: trade.id, variant: account.variantId, delay: account.delaySec, asset: trade.asset },
      'virtual trade opened',
    );
    return true;
  }

  /** Fresh prices, levels not passed and a tradable size for one exchange, or why not. */
  #prepare(
    option: SimPlanOption,
    quotes: Quotes,
    now: number,
  ): Prepared | { reason: SimSkipReason; detail: string } {
    const legs: Prepared['legs'] = [];
    for (const l of option.legs) {
      if (l.market === 'spot' && l.side !== 1)
        return { reason: 'rule', detail: 'a spot leg can only be bought' };
      const q = quotes.get(quoteKey(l.exchange, l.symbol, l.market));
      if (!q) return { reason: 'stale', detail: `no fresh price for ${l.symbol} on ${placeOf(l)}` };
      const fx = fxOf(q.quote, this.#o.rate(), now);
      if (fx === null)
        return { reason: 'stale', detail: `no fresh USDC rate for ${l.symbol} on ${l.exchange}` };
      legs.push({ q, side: l.side, notionalUsd: l.notionalUsd, fx });
    }
    const first = legs[0];
    if (!first) return { reason: 'rule', detail: 'the plan has no legs' };
    const passed = passedLevel(option, first.side, first.q.last);
    if (passed) return { reason: 'rule', detail: `the price passed the ${passed} before the entry` };
    const sized = sizeLegs(legs);
    if (!sized) return { reason: 'rule', detail: "the size is below the exchange's minimum order" };
    return { option, legs, ...sized };
  }

  /**
   * Execution layer C4: the exchange where entering costs least, i.e. half the spread, slippage and fee
   * of the first leg. Ranked by the best bid and ask first, then by the real books of the best three.
   */
  async #cheapestFirst(usable: Prepared[], venues: VenueCheck[], now: number): Promise<Prepared[]> {
    if (usable.length === 1) return usable;
    const feePct = (p: Prepared) => {
      const { exchange, market } = p.legs[0]!.q;
      return this.#o.fees.taker(exchange, now, market).rate * 100;
    };
    const top = usable
      .map((p) => {
        const { bid, ask } = p.legs[0]!.q;
        return { p, cost: ((ask - bid) / (ask + bid)) * 100 + feePct(p) };
      })
      .sort((a, b) => a.cost - b.cost);
    for (const { p, cost } of top.slice(MAX_BOOKS_COMPARED))
      venues.push({ ...venueOf(p), costPct: cost, note: 'by best bid and ask only' });
    const checked = await Promise.all(
      top.slice(0, MAX_BOOKS_COMPARED).map(async ({ p }) => {
        const leg = p.legs[0]!;
        const book = await this.#o.books.book(leg.q.exchange, leg.q.symbol, leg.q.contractSize, leg.q.market);
        const f = this.#fill({ q: leg.q, orderSide: leg.side, qty: p.qty[0]!, fx: leg.fx }, book, now);
        const cost = typeof f === 'string' || f.slippagePct === null ? null : f.slippagePct + feePct(p);
        venues.push({ ...venueOf(p), costPct: cost, note: typeof f === 'string' ? f : null });
        return { p, cost: cost ?? Number.POSITIVE_INFINITY };
      }),
    );
    return checked.sort((a, b) => a.cost - b.cost).map((c) => c.p);
  }

  #newTrade(
    intent: Intent,
    account: Account,
    levels: Pick<SimPlanOption, 'stop' | 'target'>,
    legs: readonly { q: Quote; side: SimSide }[],
    fills: readonly Fill[],
    at: number,
    stepKnown: boolean,
    venues: VenueCheck[],
  ): NewTrade {
    const { plan } = intent;
    const flags: Trade['flags'] = new Set();
    if (fills.some((f) => f.feeSource === 'default')) flags.add('feesAssumed');
    if (fills.some((f) => f.source === 'top_of_book')) flags.add('top_of_book');
    if (!stepKnown) flags.add('lotUnknown');
    const entry = fills[0]!.price;
    const side = legs[0]!.side;
    const level = (kind: 'stop' | 'target') => {
      const l = levels[kind];
      return l === null ? null : l.kind === 'price' ? l.price : levelFromPct(kind, side, entry, l.pct);
    };
    const expiries = [plan.exitAt, plan.holdMs === null ? null : at + plan.holdMs].filter(
      (x): x is number => x !== null,
    );
    return {
      intentId: intent.id,
      accountId: account.id,
      variantId: account.variantId,
      version: account.version,
      paramsHash: account.paramsHash,
      asset: intent.asset,
      reason: plan.reason,
      signal: intent.signal,
      venues,
      decidedAt: intent.decidedAt,
      plannedAt: intent.plannedAt,
      openedAt: at,
      checkedAt: at,
      stop: level('stop'),
      target: level('target'),
      expiresAt: expiries.length > 0 ? Math.min(...expiries) : null,
      notional: sum(fills.map((f) => f.notional)),
      fees: sum(fills.map((f) => f.fee)),
      slippage: sum(fills.map((f) => f.slippage)),
      funding: 0n,
      mfePct: 0,
      maePct: 0,
      flags,
      state: plan.state ?? {},
      legs: legs.map(({ q, side: legSide }, i) => {
        const open = fills[i]!;
        const leverage = leverageOf(q.market, legs.length);
        const leg: Omit<Leg, 'id'> = {
          exchange: q.exchange,
          symbol: q.symbol,
          market: q.market,
          asset: q.asset,
          quote: q.quote,
          side: legSide,
          qty: open.qty,
          multiplier: q.multiplier,
          contractSize: q.contractSize,
          leverage,
          margin: toMoney(moneyNumber(open.notional) / leverage),
          maintenanceRate: q.market === 'spot' ? 0 : assumedMaintenanceRate(q.maxLeverage),
          liqPrice: 0,
          nextFundingAt: q.nextFundingTime,
          fundingHours: q.fundingHours,
          funding: 0n,
          open,
        };
        leg.liqPrice = liquidationOf(leg);
        return leg;
      }),
    };
  }

  #marginInUse(accountId: number): number {
    let n = 0;
    for (const { trade } of this.#positions.values())
      if (trade.accountId === accountId) for (const l of trade.legs) n += moneyNumber(l.margin);
    return n;
  }

  /** Every leg at order-book prices, or nothing: a pair is only traded when both legs can be. */
  async #quoteAll(
    orders: readonly { q: Quote; orderSide: SimSide; qty: number; fx: number }[],
    entry: boolean,
  ): Promise<Quoted> {
    const books = await Promise.all(
      orders.map((o) => this.#o.books.book(o.q.exchange, o.q.symbol, o.q.contractSize, o.q.market)),
    );
    const at = this.#now();
    const fills: Fill[] = [];
    let problem: 'no_book' | 'too_thin' | null = null;
    orders.forEach((o, i) => {
      const f = this.#fill(o, books[i] ?? null, at);
      if (typeof f === 'string') problem = problem === 'no_book' ? problem : f;
      else if (entry && f.slippagePct !== null && f.slippagePct > SIM_RULES.maxEntrySlippagePct)
        problem ??= 'too_thin';
      else fills.push(f);
    });
    return problem ? { ok: false, reason: problem } : { ok: true, fills, at };
  }

  #fill(
    o: { q: Quote; orderSide: SimSide; qty: number; fx: number },
    book: Book | null,
    at: number,
  ): Fill | 'no_book' | 'too_thin' {
    const f = takerFill({ side: o.orderSide, qty: o.qty, multiplier: o.q.multiplier, book, top: o.q.top });
    if (!f.ok) return f.reason;
    return {
      ...this.#charge(o.q, o.qty, f.price, o.fx, at),
      mid: f.mid,
      slippagePct: f.slippagePct,
      slippage: toMoney(fillSlippageUsd(o.orderSide, o.qty, f.price, f.mid, o.fx)),
      source: f.source,
      bookTs: f.source === 'book' ? (book?.ts ?? null) : null,
      levels: f.levels,
    };
  }

  #charge(
    x: { exchange: ExchangeId; market: MarketKind },
    qty: number,
    price: number,
    fx: number,
    at: number,
  ) {
    const fee = this.#o.fees.taker(x.exchange, at, x.market);
    return {
      at,
      price,
      qty,
      fx,
      notional: toMoney(qty * price * fx),
      feeRate: fee.rate,
      feeSource: fee.source,
      fee: toMoney(fillFeeUsd(qty, price, fx, fee.rate)),
    };
  }

  // --- Open positions ---------------------------------------------------------------------------

  #track(trade: Trade): void {
    this.#positions.set(trade.id, {
      trade,
      freshAt: trade.checkedAt,
      gap: null,
      exit: null,
      held: null,
      busy: false,
      dirty: false,
    });
    const held = this.#reserved.get(trade.accountId) ?? new Set<string>();
    held.add(trade.asset);
    this.#reserved.set(trade.accountId, held);
  }

  #check(p: Position, quotes: Quotes, now: number): void {
    const { trade } = p;
    const legs = trade.legs.map((l) => quotes.get(keyOf(l)));
    if (legs.some((q) => q === undefined)) {
      // An exit already decided still has its deadline while prices are missing.
      if (p.exit && now - p.exit.since >= SIM_RULES.exitGiveUpMs)
        this.#fail(p, now, 'no usable price for 15 minutes after the exit was due');
      return;
    }
    const q = legs as Quote[];
    if (now - p.freshAt > SIM_RULES.gapMs) {
      // A position already closed (held) needs no checks beyond its exit.
      if (p.gap) {
        if (!p.held) p.gap.to = now;
      } else p.gap = { from: trade.checkedAt, to: now, since: now, nextTryAt: now };
    }
    p.freshAt = now;
    if (!p.held && !p.exit) this.#excursion(p, q);
    if (!p.gap) {
      trade.checkedAt = now;
      p.dirty = true;
      if (!p.exit) this.#followFunding(trade, q, now);
    }
    if (p.exit) {
      if (now >= p.exit.nextAt) this.#exit(p, q, now);
      return;
    }
    if (!p.held) {
      const due = this.#exitDue(trade, q, quotes, now);
      if (due) {
        p.exit = { ...due, since: now, attempts: 0, nextAt: now };
        this.#exit(p, q, now);
        return;
      }
    }
    if (p.gap && now >= p.gap.nextTryAt) this.#background(p, () => this.#resolveGap(p, now));
  }

  #excursion(p: Position, q: readonly Quote[]): void {
    const { trade } = p;
    const usd = trade.legs.reduce(
      (n, l, i) => n + legGrossUsd(l.side, l.qty, l.open.price, q[i]!.last, l.open.fx),
      0,
    );
    const pct = (usd / moneyNumber(trade.notional)) * 100;
    if (pct > trade.mfePct) trade.mfePct = pct;
    if (pct < trade.maePct) trade.maePct = pct;
  }

  #exitDue(
    trade: Trade,
    q: readonly Quote[],
    quotes: Quotes,
    now: number,
  ): { reason: SimExitReason; detail: string | null; liquidated: Set<number> } | null {
    const liquidated = new Set<number>();
    trade.legs.forEach((l, i) => {
      const mark = q[i]!.mark;
      if (mark !== null && isLiquidated(l.side, mark, l.liqPrice)) liquidated.add(i);
    });
    if (liquidated.size > 0) {
      const names = [...liquidated].map((i) => trade.legs[i]!.exchange).join(', ');
      return {
        reason: 'liquidation',
        detail: `mark price reached the liquidation price on ${names}`,
        liquidated,
      };
    }
    const last = q[0]!.last;
    const level = levelHit(trade.legs[0]!.side, last, last, trade.stop, trade.target);
    if (level) return { reason: level, detail: null, liquidated };
    if (trade.expiresAt !== null && now >= trade.expiresAt)
      return { reason: 'time', detail: null, liquidated };
    const own = this.#o.exitRule?.(trade.variantId, trade.version)?.(trade, quotes, now);
    return own ? { reason: 'strategy', detail: own.detail, liquidated } : null;
  }

  #exit(p: Position, q: readonly Quote[], now: number): void {
    const exit = p.exit!;
    this.#background(p, async () => {
      const { trade } = p;
      const orders = trade.legs.map((l, i) => ({
        q: q[i]!,
        orderSide: -l.side as SimSide,
        qty: l.qty,
        fx: this.#exitFx(trade, l, now),
      }));
      const open = orders.filter((_, i) => !exit.liquidated.has(i));
      const got: Quoted =
        open.length > 0 ? await this.#quoteAll(open, false) : { ok: true, fills: [], at: this.#now() };
      if (!got.ok) {
        const t = this.#now();
        if (t - exit.since >= SIM_RULES.exitGiveUpMs)
          return this.#failNow(
            p,
            t,
            `no usable order book for 15 minutes after the exit was due (${got.reason})`,
          );
        exit.attempts++;
        exit.nextAt = t + Math.min(1_000 * exit.attempts, EXIT_RETRY_MAX_MS);
        return;
      }
      if (exit.attempts > 0) trade.flags.add('late_exit');
      if (got.fills.some((f) => f.source === 'top_of_book')) trade.flags.add('top_of_book');
      const rest = [...got.fills];
      const fills = trade.legs.map((l, i) =>
        exit.liquidated.has(i)
          ? this.#plainFill(l, isolatedBankruptcyPrice(isolated(l)), got.at, 'liquidation', orders[i]!.fx)
          : rest.shift()!,
      );
      const closing = this.#closing(trade, got.at, exit.reason, exit.detail, fills);
      if (p.gap) {
        // The gap comes first: if the position had already been closed in it, this exit never happened.
        p.held = closing;
        p.exit = null;
      } else await this.#commit(p, closing);
    });
  }

  #exitFx(trade: Trade, l: Leg, now: number): number {
    const fx = fxOf(l.quote, this.#o.rate(), now);
    if (fx !== null) return fx;
    trade.flags.add('fxAssumed');
    return l.open.fx;
  }

  /** A fill at a price that did not come from an order book. */
  #plainFill(l: Leg, price: number, at: number, source: 'candle' | 'liquidation', fx: number): Fill {
    return {
      ...this.#charge(l, l.qty, price, fx, at),
      mid: null,
      slippagePct: null,
      slippage: 0n,
      source,
      bookTs: null,
      levels: [],
    };
  }

  #closing(trade: Trade, at: number, reason: SimExitReason, detail: string | null, fills: Fill[]): Closing {
    if (fills.some((f) => f.feeSource === 'default')) trade.flags.add('feesAssumed');
    return {
      trade,
      at,
      reason,
      detail,
      fills,
      gross: sum(
        trade.legs.map((l, i) =>
          toMoney(legGrossUsd(l.side, l.qty, l.open.price, fills[i]!.price, fills[i]!.fx)),
        ),
      ),
      closeFees: sum(fills.map((f) => f.fee)),
    };
  }

  async #commit(p: Position, c: Closing): Promise<void> {
    const { trade } = c;
    // Settlements up to the exit belong to the trade, also those of an outage.
    await this.#o.store.addFunding(this.#settledUntil(trade, c.at));
    const applied = await this.#o.store.closeTrade(c);
    const account = this.#accounts.get(trade.accountId);
    if (account)
      // Not applied = an earlier attempt was stored although its answer got lost.
      account.balance = applied
        ? account.balance + c.gross - c.closeFees
        : ((await this.#o.store.balance(account.id)) ?? account.balance);
    this.#release(p);
    this.#log.info(
      { trade: trade.id, variant: trade.variantId, asset: trade.asset, reason: c.reason },
      'virtual trade closed',
    );
  }

  #release(p: Position): void {
    this.#positions.delete(p.trade.id);
    this.#closed.add(p.trade.id);
    this.#reserved.get(p.trade.accountId)?.delete(p.trade.asset);
  }

  #fail(p: Position, at: number, detail: string): void {
    this.#background(p, () => this.#failNow(p, at, detail));
  }

  async #failNow(p: Position, at: number, detail: string): Promise<void> {
    await this.#o.store.failTrade(p.trade, at, detail);
    this.#release(p);
    this.#log.warn(
      { trade: p.trade.id, asset: p.trade.asset, detail },
      'virtual trade failed: no result can be established',
    );
  }

  // --- Gaps (restart, sleeping PC, exchange outage) ----------------------------------------------

  async #resolveGap(p: Position, now: number): Promise<void> {
    const gap = p.gap!;
    const { trade } = p;
    const from = Math.floor(gap.from / MINUTE) * MINUTE;
    const lastMinute = Math.floor(gap.to / MINUTE) * MINUTE;
    const minutes = (lastMinute - from) / MINUTE + 1;
    const stored = await Promise.all(
      trade.legs.map((l) =>
        this.#o.store.candles(l.exchange, l.symbol, from, gap.to + GAP_LOOK_AHEAD_MS, l.market),
      ),
    );
    const complete = stored.every((c, i) => {
      if (!c.some((x) => x.openTime >= lastMinute)) return false;
      if (OMITS_QUIET_MINUTES.has(trade.legs[i]!.exchange)) return gap.since - gap.from <= GAP_MAX_REFILL_MS;
      return missingMinutes(c, gap.from, gap.to) <= minutes * GAP_MAX_MISSING_SHARE;
    });
    const perLeg = stored.map((c) => c.filter((x) => x.openTime <= lastMinute));
    if (!complete) {
      if (now - gap.since >= SIM_RULES.gapCandlesTimeoutMs)
        return this.#failNow(
          p,
          now,
          `no candles for the time without checks (${new Date(gap.from).toISOString()} to ${new Date(gap.to).toISOString()})`,
        );
      gap.nextTryAt = now + GAP_RETRY_MS;
      return;
    }
    const series = perLeg.map((c, i) => {
      const m = trade.legs[i]!.multiplier;
      return c.map((x) => ({ openTime: x.openTime, high: x.high / m, low: x.low / m }));
    });
    trade.flags.add('gap');
    let hit: { leg: number; exit: GapExit } | null = null;
    trade.legs.forEach((l, i) => {
      const exit = replayGap(series[i]!, {
        side: l.side,
        stop: i === 0 ? trade.stop : null,
        target: i === 0 ? trade.target : null,
        // The time limit closes every leg, so it is judged once.
        expiresAt: i === 0 && trade.expiresAt !== null && trade.expiresAt <= gap.to ? trade.expiresAt : null,
        liqPrice: l.liqPrice,
        bankruptcy: isolatedBankruptcyPrice(isolated(l)),
        entrySlippagePct: l.open.slippagePct ?? 0,
      });
      if (exit && (!hit || exit.at < hit.exit.at)) hit = { leg: i, exit };
    });
    const found = hit as { leg: number; exit: GapExit } | null;
    if (trade.legs.length === 1)
      this.#gapExcursion(trade, series[0]!, found?.exit.at ?? Number.POSITIVE_INFINITY);
    if (found) {
      const { leg, exit } = found;
      if (exit.reason === 'liquidation') trade.flags.add('markAssumed');
      const fills = trade.legs.map((l, i) => {
        const fx = this.#exitFx(trade, l, now);
        if (i === leg)
          return this.#plainFill(
            l,
            exit.price,
            exit.at,
            exit.reason === 'liquidation' ? 'liquidation' : 'candle',
            fx,
          );
        // The other leg closes in the same minute at its worst price, never beyond its margin.
        const minute = Math.floor((exit.at - 1) / MINUTE) * MINUTE;
        // A real candle in every case: the first one after the gap when none lies in it.
        const m = l.multiplier;
        const raw =
          [...stored[i]!].reverse().find((x) => x.openTime <= minute) ??
          stored[i]!.reduce((a, x) => (x.openTime < a.openTime ? x : a));
        const c = { low: raw.low / m, high: raw.high / m };
        const b = isolatedBankruptcyPrice(isolated(l));
        return this.#plainFill(
          l,
          l.side === 1 ? Math.max(c.low, b) : Math.min(c.high, b),
          exit.at,
          'candle',
          fx,
        );
      });
      p.held = null;
      return this.#commit(
        p,
        this.#closing(trade, exit.at, exit.reason, 'found in the candles of a time without checks', fills),
      );
    }
    p.gap = null;
    trade.checkedAt = gap.to;
    p.dirty = true;
    if (p.held) await this.#commit(p, p.held);
  }

  /** Best and worst price of the missed minutes, up to the exit found in them. */
  #gapExcursion(trade: Trade, candles: readonly GapCandle[], until: number): void {
    const l = trade.legs[0]!;
    for (const c of candles) {
      if (c.openTime + MINUTE > until) continue;
      const a = ((c.low - l.open.price) / l.open.price) * 100 * l.side;
      const b = ((c.high - l.open.price) / l.open.price) * 100 * l.side;
      trade.mfePct = Math.max(trade.mfePct, a, b);
      trade.maePct = Math.min(trade.maePct, a, b);
    }
  }

  // --- Funding schedule -------------------------------------------------------------------------

  /** Notes each settlement the position lived through; the rate is booked once it is published. */
  #followFunding(trade: Trade, q: readonly Quote[], now: number): void {
    const due = trade.legs.some((l) => l.nextFundingAt !== null && l.nextFundingAt <= now);
    const changed: Leg[] = [];
    if (due) {
      const rows = this.#settledUntil(trade, now);
      if (rows.length > 0) this.#run('funding schedule', () => this.#o.store.addFunding(rows));
    }
    trade.legs.forEach((l, i) => {
      const next = q[i]!.nextFundingTime;
      const hours = q[i]!.fundingHours;
      const upcoming = next !== null && next > now ? next : null;
      if (l.nextFundingAt !== null && l.nextFundingAt <= now) {
        // Until the exchange shows the next time, count on from the last interval.
        const step = (l.fundingHours ?? hours ?? 0) * 3_600_000;
        l.nextFundingAt =
          upcoming ??
          (step > 0 ? l.nextFundingAt + step * (Math.floor((now - l.nextFundingAt) / step) + 1) : null);
      } else if (upcoming !== null && upcoming !== l.nextFundingAt) l.nextFundingAt = upcoming;
      else if (hours === l.fundingHours) return;
      l.fundingHours = hours ?? l.fundingHours;
      changed.push(l);
    });
    for (const l of changed) this.#run('funding schedule', () => this.#o.store.saveFundingSchedule(l));
  }

  #settledUntil(trade: Trade, until: number): { legId: string; settleAt: number }[] {
    return trade.legs.flatMap((l) =>
      l.nextFundingAt === null
        ? []
        : (l.fundingHours
            ? settlementTimes(l.nextFundingAt, l.fundingHours, trade.openedAt, until)
            : [l.nextFundingAt].filter((t) => t > trade.openedAt && t <= until)
          ).map((settleAt) => ({ legId: l.id, settleAt })),
    );
  }

  // --- Account value ----------------------------------------------------------------------------

  /** What closing the trade now would add to the balance; null when a leg has no fresh price. */
  openPnl(trade: Trade, quotes: Quotes, now: number): number | null {
    let n = 0;
    for (const l of trade.legs) {
      const q = quotes.get(keyOf(l));
      const fx = fxOf(l.quote, this.#o.rate(), now);
      if (!q || fx === null) return null;
      n += openLegPnlUsd({
        side: l.side,
        qty: l.qty,
        entry: l.open.price,
        bid: q.bid,
        ask: q.ask,
        fx,
        feeRate: this.#o.fees.taker(l.exchange, now, l.market).rate,
      });
    }
    return n;
  }

  #recordEquity(quotes: Quotes, now: number): void {
    const at = Math.floor(now / EQUITY_EVERY_MS) * EQUITY_EVERY_MS;
    if (this.#equityAt === null || at === this.#equityAt) {
      this.#equityAt ??= at;
      return;
    }
    this.#equityAt = at;
    const byAccount = new Map<number, Trade[]>();
    for (const { trade } of this.#positions.values())
      byAccount.set(trade.accountId, [...(byAccount.get(trade.accountId) ?? []), trade]);
    const rows = [...this.#accounts.values()].map((a) => {
      const trades = byAccount.get(a.id) ?? [];
      const values = trades.map((t) => this.openPnl(t, quotes, now));
      const openPnl = values.includes(null) ? null : toMoney(values.reduce<number>((n, v) => n + v!, 0));
      return { accountId: a.id, at, balance: a.balance, openPnl, openTrades: trades.length };
    });
    if (rows.length > 0) this.#run('equity', () => this.#o.store.addEquity(rows));
  }

  // --- Background work --------------------------------------------------------------------------

  #background(p: Position, task: () => Promise<void>): void {
    p.busy = true;
    this.#run('position', task, () => (p.busy = false));
  }

  #run(what: string, task: () => Promise<unknown>, done?: () => void): void {
    const t: Promise<unknown> = task()
      .catch((err: Error) => this.#log.error({ what, err: err.message }, 'simulator task failed'))
      .finally(() => {
        done?.();
        this.#tasks.delete(t);
      });
    this.#tasks.add(t);
  }
}

const sum = (xs: readonly bigint[]): bigint => xs.reduce((a, b) => a + b, 0n);

/** A leg's margin in its quote currency, funding included, for the liquidation formulas. */
function isolated(l: Omit<Leg, 'id'>) {
  return {
    side: l.side,
    qty: l.qty,
    entry: l.open.price,
    margin: Math.max(0, moneyNumber(l.margin + l.funding) / l.open.fx),
    feeRate: l.open.feeRate,
  };
}

/** Spot is owned outright: nobody closes it against the holder's will. */
const liquidationOf = (l: Omit<Leg, 'id'>): number =>
  l.market === 'spot' ? 0 : isolatedLiquidationPrice({ ...isolated(l), maintenanceRate: l.maintenanceRate });

/** Whether the price has gone past the stop or the target since the decision. */
export function passedLevel(
  plan: Pick<Intent['plan'], 'stop' | 'target' | 'refPrice'>,
  side: SimSide,
  last: number,
): 'stop' | 'target' | null {
  const price = (kind: 'stop' | 'target') => {
    const l = plan[kind];
    if (l === null) return null;
    if (l.kind === 'price') return l.price;
    return plan.refPrice === null ? null : levelFromPct(kind, side, plan.refPrice, l.pct);
  };
  return levelHit(side, last, last, price('stop'), price('target'));
}

/** Quantities of the legs; two legs on one coin get the same quantity, so the pair is neutral. */
function sizeLegs(
  legs: readonly { q: Quote; notionalUsd: number; fx: number }[],
): { qty: number[]; stepKnown: boolean } | null {
  const size = (l: (typeof legs)[number], maxQty?: number) =>
    sizeFor({
      notionalUsd: l.notionalUsd,
      price: (l.q.bid + l.q.ask) / 2,
      fx: l.fx,
      multiplier: l.q.multiplier,
      lot: l.q.lot,
      ...(maxQty === undefined ? {} : { maxQty }),
    });
  let sizes = legs.map((l) => size(l));
  if (sizes.some((s) => !s.ok)) return null;
  if (legs.length > 1 && legs.every((l) => l.q.asset === legs[0]!.q.asset)) {
    const smallest = Math.min(...sizes.map((s) => (s.ok ? s.qty : 0)));
    sizes = legs.map((l) => size(l, smallest));
  }
  const qty: number[] = [];
  let stepKnown = true;
  for (const s of sizes) {
    if (!s.ok) return null;
    qty.push(s.qty);
    stepKnown &&= s.stepKnown;
  }
  return { qty, stepKnown };
}
