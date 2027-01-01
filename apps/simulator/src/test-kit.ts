// Test helper (not a test file): an in-memory ledger, order books and a market view.
import { buildSpotView, buildView, type MarketView, type SpotView } from '@mip/bus';
import {
  available,
  createLogger,
  MARKET_FIELDS,
  SPOT_FIELDS,
  unavailable,
  type ExchangeId,
  type InstrumentInfo,
  type MarketField,
  type MarketKind,
  type QuoteRate,
  type SimPlan,
  type SpotExchangeId,
  type SpotInstrument,
  type SpotRow,
  type UniverseInfo,
} from '@mip/core';
import type { GapCandle } from '@mip/analytics';
import type { Book, BookSource } from './books.js';
import { SimBroker, type BrokerOptions } from './broker.js';
import { FundingBooker } from './funding.js';
import { quoteKey, spotQuotesOf } from './quotes.js';
import type {
  Account,
  Closing,
  FundingBooking,
  Intent,
  NewIntent,
  NewTrade,
  PendingFunding,
  Settlement,
  SimStore,
  Trade,
} from './model.js';

export const T0 = Date.UTC(2027, 0, 4, 10, 0, 0);
export const SEC = 1_000;
export const MIN = 60_000;
export const HOUR = 3_600_000;

interface StoredTrade {
  trade: Trade;
  status: 'open' | 'closed' | 'failed';
  closing: Closing | null;
  detail: string | null;
  provisional: boolean;
  fundingMissing: boolean;
}
interface FundingRow {
  id: string;
  legId: string;
  settleAt: number;
  status: 'pending' | 'done' | 'missing';
  booking: FundingBooking | null;
}

export class MemoryStore implements SimStore {
  intents = new Map<string, Intent & { status: string; reason: string | null; detail: string | null }>();
  trades = new Map<string, StoredTrade>();
  funding: FundingRow[] = [];
  balances = new Map<number, bigint>();
  equity: { accountId: number; at: number; balance: bigint; openPnl: bigint | null; openTrades: number }[] =
    [];
  settled: (Settlement & { exchange: string; symbol: string })[] = [];
  marks: { mark: number; source: 'snapshot' | 'candle' } | null = null;
  candleRows = new Map<string, GapCandle[]>();
  ended: { key: string; at: number }[] = [];
  failNext: string | null = null;
  #id = 0;

  #guard(op: string) {
    if (this.failNext !== op) return;
    this.failNext = null;
    throw new Error('database down');
  }
  async addIntents(rows: readonly NewIntent[]) {
    const out: Intent[] = [];
    for (const r of rows) {
      if ([...this.intents.values()].some((i) => i.accountId === r.accountId && i.dedupeKey === r.dedupeKey))
        continue;
      const i = { ...r, id: String(++this.#id) };
      this.intents.set(i.id, { ...i, status: 'pending', reason: null, detail: null });
      out.push(i);
    }
    return out;
  }
  async addSkipped(rows: readonly NewIntent[], reason: string, detail: string) {
    const added = await this.addIntents(rows);
    for (const i of added) await this.skip(i.id, reason, detail);
    return added.length;
  }
  async pendingIntents() {
    return [...this.intents.values()].filter((i) => i.status === 'pending');
  }
  async skip(id: string, reason: string, detail: string) {
    Object.assign(this.intents.get(id)!, { status: 'skipped', reason, detail });
  }
  async openTrade(t: NewTrade): Promise<Trade> {
    this.#guard('open');
    const intent = this.intents.get(t.intentId)!;
    if (intent.status !== 'pending') throw new Error('already handled');
    intent.status = 'opened';
    const trade: Trade = {
      ...t,
      id: String(++this.#id),
      legs: t.legs.map((l) => ({ ...l, id: String(++this.#id) })),
    };
    this.trades.set(trade.id, {
      trade,
      status: 'open',
      closing: null,
      detail: null,
      provisional: true,
      fundingMissing: false,
    });
    this.balances.set(t.accountId, this.balances.get(t.accountId)! - t.fees);
    return trade;
  }
  /** A deep copy, as a restarted process would read it. */
  async openTrades() {
    return [...this.trades.values()]
      .filter((t) => t.status === 'open')
      .map(({ trade: t }) => ({ ...t, flags: new Set(t.flags), legs: t.legs.map((l) => ({ ...l })) }));
  }
  async closeTrade(c: Closing) {
    this.#guard('close');
    const t = this.trades.get(c.trade.id)!;
    if (t.status !== 'open') return false;
    Object.assign(t, { status: 'closed', closing: c, trade: c.trade });
    this.balances.set(c.trade.accountId, this.balances.get(c.trade.accountId)! + c.gross - c.closeFees);
    return true;
  }
  async balance(id: number) {
    return this.balances.get(id) ?? null;
  }
  async failTrade(t: Trade, _at: number, detail: string) {
    Object.assign(this.trades.get(t.id)!, { status: 'failed', detail });
  }
  async touch() {}
  async addFunding(rows: readonly { legId: string; settleAt: number }[]) {
    for (const r of rows)
      if (!this.funding.some((f) => f.legId === r.legId && f.settleAt === r.settleAt))
        this.funding.push({ id: String(++this.#id), ...r, status: 'pending', booking: null });
  }
  async saveFundingSchedule() {}
  async pendingFunding(): Promise<PendingFunding[]> {
    return this.funding
      .filter((f) => f.status === 'pending')
      .map((f) => {
        const t = [...this.trades.values()].find((x) => x.trade.legs.some((l) => l.id === f.legId))!.trade;
        const l = t.legs.find((x) => x.id === f.legId)!;
        return { ...l, id: f.id, legId: l.id, settleAt: f.settleAt, tradeId: t.id, accountId: t.accountId };
      });
  }
  async bookFunding(p: PendingFunding, b: FundingBooking) {
    const f = this.funding.find((x) => x.id === p.id)!;
    if (f.status !== 'pending') return false;
    Object.assign(f, { status: 'done', booking: b });
    this.balances.set(p.accountId, this.balances.get(p.accountId)! + b.amount);
    return true;
  }
  async dropFunding(id: string) {
    this.funding = this.funding.filter((f) => f.id !== id);
  }
  async missFunding(p: PendingFunding) {
    this.funding.find((f) => f.id === p.id)!.status = 'missing';
  }
  async provisionalTrades() {
    return [...this.trades.values()]
      .filter((t) => t.status === 'closed' && t.provisional)
      .map(({ trade, closing }) => {
        const own = (legId: string) => this.funding.filter((f) => f.legId === legId);
        const all = trade.legs.flatMap((l) => own(l.id));
        return {
          id: trade.id,
          openedAt: trade.openedAt,
          closedAt: closing!.at,
          pending: all.filter((f) => f.status === 'pending').length,
          missing: all.filter((f) => f.status === 'missing').length,
          legs: trade.legs.map((l) => ({
            id: l.id,
            exchange: l.exchange,
            symbol: l.symbol,
            market: l.market,
            known: own(l.id).map((f) => f.settleAt),
          })),
        };
      });
  }
  async finalize(id: string, fundingMissing: boolean) {
    Object.assign(this.trades.get(id)!, { provisional: false, fundingMissing });
  }
  async settlements(exchange: string, symbol: string, from: number, to: number) {
    return this.settled.filter(
      (s) => s.exchange === exchange && s.symbol === symbol && s.at >= from && s.at <= to,
    );
  }
  async lastSettlement(exchange: string, symbol: string) {
    const at = this.settled.filter((s) => s.exchange === exchange && s.symbol === symbol).map((s) => s.at);
    return at.length ? Math.max(...at) : null;
  }
  async markBefore() {
    return this.marks;
  }
  async candles(exchange: string, symbol: string, from: number, to: number, market?: MarketKind) {
    return (this.candleRows.get(quoteKey(exchange, symbol, market)) ?? []).filter(
      (c) => c.openTime >= from && c.openTime <= to,
    );
  }
  async findingEnded(scanner: string, key: string, since: number) {
    return this.ended.some((e) => e.key === `${scanner}:${key}` && e.at > since);
  }
  async addEquity(rows: MemoryStore['equity']) {
    this.equity.push(...rows);
  }
}

export interface Venue {
  exchange: ExchangeId;
  symbol: string;
  /** Absent = perpetual. */
  market?: MarketKind;
  asset: string;
  /** Per contract base unit. */
  price: number;
  /** Half the bid–ask spread, same unit. */
  half?: number;
  size?: number;
  quote?: string;
  multiplier?: number;
  maxLeverage?: number;
  mark?: number;
  nextFundingTime?: number;
  fundingHours?: number;
  stale?: boolean;
  instrument?: Partial<InstrumentInfo>;
}

/** The spot venues alone, as the simulator reads them; each belongs to the perpetual of its coin. */
export function spotViewOf(venues: readonly Venue[], now: number): SpotView {
  const spot = venues.filter((v) => v.market === 'spot');
  const exchanges = [...new Set(spot.map((v) => v.exchange as SpotExchangeId))];
  const on = (ex: string) => spot.filter((v) => v.exchange === ex);
  return buildSpotView(
    exchanges.map((exchange) => ({
      exchange,
      ts: now,
      rows: on(exchange).map((v) => {
        const half = v.half ?? 0;
        const values = [v.price, v.price - half, v.price + half, v.size ?? 1e9, v.size ?? 1e9, 1e9];
        return {
          symbol: v.symbol,
          fields: Object.fromEntries(
            SPOT_FIELDS.map((f, i) => [f, v.stale ? unavailable('stale') : available(values[i]!, now)]),
          ) as SpotRow['fields'],
        };
      }),
    })),
    {
      ts: now,
      instruments: Object.fromEntries(
        exchanges.map((ex) => [
          ex,
          on(ex).map(
            (v) =>
              ({
                exchange: ex,
                symbol: v.symbol,
                quote: 'USDT',
                multiplier: v.multiplier ?? 1,
                assetId: v.asset.toLowerCase(),
                assetSymbol: v.asset,
                perp:
                  venues.find((p) => p.market !== 'spot' && p.exchange === ex && p.asset === v.asset)
                    ?.symbol ?? '',
                ...v.instrument,
              }) as SpotInstrument,
          ),
        ]),
      ),
    },
    now,
  );
}

export function viewOf(all: readonly Venue[], now: number): MarketView {
  const venues = all.filter((v) => v.market !== 'spot');
  const exchanges = [...new Set(venues.map((v) => v.exchange))];
  const assets = [...new Set(venues.map((v) => v.asset))];
  return buildView(
    exchanges.map((exchange) => ({
      exchange,
      ts: now,
      rows: venues
        .filter((v) => v.exchange === exchange)
        .map((v) => {
          const half = v.half ?? 0;
          const values: Partial<Record<MarketField, number>> = {
            last: v.price,
            mark: v.mark ?? v.price,
            bid: v.price - half,
            ask: v.price + half,
            bidSize: v.size ?? 1e9,
            askSize: v.size ?? 1e9,
            ...(v.nextFundingTime ? { nextFundingTime: v.nextFundingTime } : {}),
            ...(v.fundingHours ? { fundingIntervalHours: v.fundingHours } : {}),
          };
          return {
            symbol: v.symbol,
            fields: Object.fromEntries(
              MARKET_FIELDS.map((f) => [
                f,
                v.stale
                  ? unavailable('stale')
                  : values[f] === undefined
                    ? unavailable('not_received')
                    : available(values[f]!, now),
              ]),
            ) as MarketView['rows'][number]['fields'],
          };
        }),
    })),
    {
      ts: now,
      capabilities: {},
      instruments: Object.fromEntries(
        exchanges.map((exchange) => [
          exchange,
          venues
            .filter((v) => v.exchange === exchange)
            .map(
              (v) =>
                ({
                  exchange,
                  symbol: v.symbol,
                  base: v.asset,
                  asset: v.asset,
                  quote: v.quote ?? 'USDT',
                  multiplier: v.multiplier ?? 1,
                  contractSize: 1,
                  tickSize: null,
                  maxLeverage: available(v.maxLeverage ?? 100, now),
                  indexKind: 'index',
                  launchTime: null,
                  url: '',
                  ...v.instrument,
                }) satisfies InstrumentInfo,
            ),
        ]),
      ),
    },
    {
      source: 'coingecko',
      builtAt: now,
      size: assets.length,
      problems: [],
      warnings: [],
      assets: assets.map((a, i) => ({
        id: a.toLowerCase(),
        symbol: a,
        name: a,
        rank: i + 1,
        marketCapRank: null,
        marketCapUsd: null,
        priceUsd: null,
        instruments: venues
          .filter((v) => v.asset === a)
          .map((v) => ({ exchange: v.exchange, symbol: v.symbol })),
      })),
    } satisfies UniverseInfo,
    now,
  );
}

export const BTC: Venue = { exchange: 'bybit', symbol: 'BTCUSDT', asset: 'BTC', price: 100 };
export const FEE = 0.0005;
export const SPOT_FEE = 0.001;

export function planOf(p: Partial<SimPlan> = {}): SimPlan {
  return {
    legs: [{ exchange: 'bybit', symbol: 'BTCUSDT', side: 1, notionalUsd: 1_000 }],
    stop: null,
    target: null,
    exitAt: null,
    holdMs: null,
    refPrice: null,
    cancelOnEnd: null,
    reason: 'test',
    ...p,
  };
}

export interface Kit {
  store: MemoryStore;
  broker: SimBroker;
  booker: FundingBooker;
  now: number;
  venues: Venue[];
  /** Books by "exchange:symbol"; absent = a deep book at the venue's price; null = no book. */
  books: Map<string, Book | null>;
  rate: QuoteRate | null;
  requests: string[];
  /** Runs a second at the current venues. */
  step(ms?: number): Promise<void>;
  run(ms: number): Promise<void>;
  set(p: Partial<Venue>, i?: number): void;
  intent(plan?: Partial<SimPlan>, o?: Partial<NewIntent>): Promise<number>;
  trade(): StoredTrade;
  /** A new process on the same ledger. */
  restart(): Promise<void>;
}

export async function kit(
  venues: Venue[] = [BTC],
  options: Partial<BrokerOptions> = {},
  accounts = 1,
): Promise<Kit> {
  const store = new MemoryStore();
  const logger = createLogger({ service: 'test', level: 'silent' });
  const list = (): Account[] =>
    Array.from({ length: accounts }, (_, i) => ({
      id: i + 1,
      variantId: 'X',
      version: 1,
      paramsHash: 'h',
      delaySec: 0,
      balance: store.balances.get(i + 1)!,
    }));
  for (let i = 0; i < accounts; i++) store.balances.set(i + 1, 10_000n * 100_000_000n);
  let seq = 0;
  const books: BookSource = {
    async book(exchange, symbol, _size, market = 'perp') {
      const key = quoteKey(exchange, symbol, market);
      k.requests.push(key);
      if (k.books.has(key)) return k.books.get(key)!;
      const v = k.venues.find(
        (x) => x.exchange === exchange && x.symbol === symbol && (x.market ?? 'perp') === market,
      )!;
      const h = v.half ?? 0;
      return { bids: [[v.price - h, 1e9]], asks: [[v.price + h, 1e9]], ts: k.now };
    },
  };
  const create = () => {
    k.broker = new SimBroker({
      store,
      books,
      fees: {
        taker: (_ex, _now, market) => ({ rate: market === 'spot' ? SPOT_FEE : FEE, source: 'account' }),
      },
      rate: () => k.rate,
      logger,
      now: () => k.now,
      ...options,
    });
    k.booker = new FundingBooker({
      store,
      rate: () => k.rate,
      onBooked: (...a) => k.broker.onFunding(...a),
      logger,
    });
  };
  const k: Kit = {
    store,
    broker: undefined as unknown as SimBroker,
    booker: undefined as unknown as FundingBooker,
    now: T0,
    venues: venues.map((v) => ({ ...v })),
    books: new Map(),
    rate: null,
    requests: [],
    async step(ms = SEC) {
      k.now += ms;
      k.broker.tick(viewOf(k.venues, k.now), k.now, spotQuotesOf(spotViewOf(k.venues, k.now)));
      await k.broker.settle();
    },
    async run(ms) {
      for (let t = 0; t < ms; t += SEC) await k.step();
    },
    set(p, i = 0) {
      Object.assign(k.venues[i]!, p);
    },
    intent(plan = {}, o = {}) {
      return k.broker.submit([
        {
          accountId: 1,
          dedupeKey: `k${++seq}`,
          triggerId: null,
          asset: 'BTC',
          decidedAt: k.now,
          plannedAt: k.now,
          priority: 0,
          plan: planOf(plan),
          signal: { z: 5 },
          ...o,
        },
      ]);
    },
    trade: () => [...store.trades.values()].at(-1)!,
    async restart() {
      create();
      await k.broker.restore(list());
    },
  };
  await k.restart();
  return k;
}
