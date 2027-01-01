// One recorded stretch of market, minute by minute, through the engine's own scanners and the
// simulator's own strategies. Nothing here knows a strategy rule or a threshold.
import { type FlowMinute } from '@mip/analytics';
import { viewForTiers, type MarketView } from '@mip/bus';
import {
  createLogger,
  SIM_RULES,
  type CommonSettings,
  type LiquidationFeedInfo,
  type ScannerId,
  type SimPlanOption,
} from '@mip/core';
import { LIQUIDATION_FEEDS } from '@mip/connectors';
import { prismaVolatilitySource, VolatilityBook, type PrismaClient } from '@mip/db';
import { BaselineBook, prismaBucketSource } from '../../apps/engine/src/baselines.js';
import { FlowBook } from '../../apps/engine/src/flow-book.js';
import { SnapshotHistory } from '../../apps/engine/src/history.js';
import { LiquidationBook } from '../../apps/engine/src/liquidation-book.js';
import { createFairPriceScanner, type FairPriceDeps } from '../../apps/engine/src/scanners/fair-price.js';
import { createLiquidationsScanner } from '../../apps/engine/src/scanners/liquidations.js';
import { createOpenInterestScanner, type OiDeps } from '../../apps/engine/src/scanners/open-interest.js';
import type { ScannerDefinition } from '../../apps/engine/src/scanners/types.js';
import { TriggerRecorder, type TriggerRow } from '../../apps/engine/src/triggers.js';
import {
  flowBetween,
  laggingVenues,
  queryBeta,
  type Beta,
  type PastPoint,
  type StrategyContext,
} from '../../apps/simulator/src/context.js';
import { Director, type ActiveVariant } from '../../apps/simulator/src/director.js';
import type { NewIntent, Trade } from '../../apps/simulator/src/model.js';
import { quoteKey, quotesOf, type Quote, type Quotes } from '../../apps/simulator/src/quotes.js';
import type { VariantDef } from '../../apps/simulator/src/registry.js';
import { Places, runPlan, type PastMarket, type PastTrade } from './account.js';
import type { Session } from './inventory.js';
import {
  CANDLE_LAG_MS,
  pastFlow,
  pastHistory,
  pastLiquidations,
  viewFrom,
  type Clock,
  type Reference,
} from './past.js';

const MINUTE = 60_000;
const HOUR = 3_600_000;
/**
 * A decision is made this long after the minute its data belongs to. By then the snapshot and the trade
 * flow of that minute are stored and read, so the decision uses nothing that was not there yet.
 */
export const DECISION_LAG_MS = 30_000;
/** Minute data cannot tell "at once" from "after 30 s": both enter at the next minute. */
export const DELAYS_SEC = [30, 300] as const;

const silent = createLogger({ service: 'backtest', level: 'silent' });

/** What a strategy may look at, answered from stored data up to the replayed moment. */
export class PastContext implements StrategyContext {
  #quotes: Quotes = new Map();
  #byAsset = new Map<string, Quote[]>();
  #lagging = new Set<string>();
  readonly #betas = new Map<string, Promise<Beta | null>>();

  constructor(
    private readonly prisma: PrismaClient,
    readonly clock: Clock,
    private readonly history: Pick<SnapshotHistory, 'series'>,
    private readonly flows: { minutes(exchange: string, symbol: string): readonly FlowMinute[] },
    private readonly volatility: Pick<VolatilityBook, 'sigma'>,
    private readonly scannerSettings: ReadonlyMap<ScannerId, Record<string, unknown>>,
  ) {}

  now = () => this.clock.now + DECISION_LAG_MS;
  quotes = () => this.#quotes;
  /** No past USDC rate is stored: Hyperliquid's prices cannot be converted, and nothing is assumed. */
  rate = () => null;
  btc24hPct = () => null;
  twapOver = () => null;
  settled = () => null;
  settings = (id: ScannerId) => this.scannerSettings.get(id) ?? {};
  sigma1m = (exchange: string, symbol: string) => this.volatility.sigma(exchange, symbol)?.sigmaPct ?? null;
  quote = (exchange: string, symbol: string) => this.#quotes.get(quoteKey(exchange, symbol)) ?? null;
  venuesOf = (assetId: string) => this.#byAsset.get(assetId) ?? [];
  lagging = (assetId: string, exchange: string) => this.#lagging.has(`${assetId}|${exchange}`);

  setView(view: MarketView): void {
    this.#quotes = quotesOf(view);
    this.#byAsset = new Map();
    for (const q of this.#quotes.values())
      this.#byAsset.set(q.assetId, [...(this.#byAsset.get(q.assetId) ?? []), q]);
  }

  async refreshLagging(): Promise<void> {
    const moves = await this.prisma.leadLagMove.findMany({
      where: { ts: { gte: new Date(this.clock.now - 24 * HOUR), lte: new Date(this.clock.now) } },
      select: { assetId: true, asset: true, venues: true },
    });
    this.#lagging = laggingVenues(moves);
  }

  beta(coin: Quote, btc: Quote): Promise<Beta | null> {
    const key = `${quoteKey(coin.exchange, coin.symbol)}|${Math.floor(this.clock.now / (6 * HOUR))}`;
    let b = this.#betas.get(key);
    if (!b) this.#betas.set(key, (b = queryBeta(this.prisma, coin, btc, this.clock.now - CANDLE_LAG_MS)));
    return b;
  }

  async past(exchange: string, symbol: string, at: number): Promise<PastPoint | null> {
    const near = this.history
      .series(exchange, symbol)
      .filter((p) => Math.abs(p.ts - at) <= 90_000 && p.ts <= this.clock.now)
      .sort((a, b) => Math.abs(a.ts - at) - Math.abs(b.ts - at))[0];
    return near ? { ...near, fundingHours: near.fundingInterval } : null;
  }

  flow = async (exchange: string, symbol: string, from: number, to: number) =>
    flowBetween(this.flows.minutes(exchange, symbol), from, to);
}

export interface VariantRun {
  def: VariantDef;
  delaySec: number;
  trades: (PastTrade & { asset: string })[];
  /** Entries that the stored data could not follow to their exit. */
  unfinished: number;
  /** Refusals and cancelled entries by reason. */
  skipped: Map<string, number>;
  /** Decision times by coin, for the random control. */
  signals: Map<string, number[]>;
  /** Opportunities the strategy looked at. */
  judged: number;
}

export interface ReplayResult {
  minutes: number;
  /** Findings that fired, for the comparison with what the live engine recorded. */
  fired: { scanner: ScannerId; findingKey: string; at: number; ageKnown: boolean }[];
}

interface Pending {
  run: VariantRun;
  row: NewIntent;
  entryAt: number;
  /** When the plan can be computed: at its entry, or once its own exit rule can no longer fire. */
  readyAt: number;
  ruleFiredAt: number[];
}

const short = (reason: string) =>
  reason
    .replace(/[+−-]?\d+(\.\d+)?/g, 'n')
    .replace(/\b(bybit|binance|mexc|hyperliquid|bitget|bingx|gate|okx)\b/g, 'exchange')
    .split('; ')[0]!
    .slice(0, 90);
const count = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

export function newRuns(defs: readonly VariantDef[]): VariantRun[] {
  return defs.flatMap((def) =>
    DELAYS_SEC.map((delaySec) => ({
      def,
      delaySec,
      trades: [],
      unfinished: 0,
      skipped: new Map(),
      signals: new Map(),
      judged: 0,
    })),
  );
}

/** Replays one session and adds its trades to `runs`. */
export async function replaySession(
  prisma: PrismaClient,
  session: Session,
  ref: Reference,
  settings: ReadonlyMap<ScannerId, Record<string, unknown>>,
  runs: readonly VariantRun[],
  market: PastMarket & { noteSpreads(at: number, quotes: Quotes): void },
  onProgress: (at: number) => void = () => undefined,
): Promise<ReplayResult> {
  const clock: Clock = { now: session.from };
  const need = new Set(runs.map((r) => r.def.scanner).filter((s) => s !== null));
  const days = (id: ScannerId) => Number(settings.get(id)?.baselineDays ?? 7);

  const history = new SnapshotHistory(pastHistory(prisma, clock), 9 * HOUR);
  const flow = new FlowBook(pastFlow(prisma, clock), 4.5 * HOUR);
  const volatility = new VolatilityBook(prismaVolatilitySource(prisma));
  const oiBook = new BaselineBook(prismaBucketSource(prisma), ['openInterest'], days('open-interest'));
  const quoteBook = new BaselineBook(
    prismaBucketSource(prisma),
    ['mark', 'bid', 'ask', 'bidSize', 'askSize'],
    days('fair-price'),
  );
  const liquidations = new LiquidationBook(pastLiquidations(prisma, clock));
  const oiDeps: OiDeps = { history, baselines: oiBook, volatility };
  const fairDeps: FairPriceDeps = { baselines: null, quoteRate: () => null };
  /**
   * The consensus baselines cost minutes of computing per replayed hour. With fewer stored buckets than
   * the scanner's minimum every z-score is "warming up" anyway, so they are not computed then.
   */
  const quoteHistoryIsEnough = async (ts: number): Promise<boolean> => {
    const [row] = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(DISTINCT date_bin('5 minutes'::interval, "ts", TIMESTAMPTZ '2000-01-01 00:00:00+00')) AS n
      FROM "market_snapshots" WHERE "bid" IS NOT NULL
        AND "ts" >= ${new Date(ts - days('fair-price') * 24 * HOUR)} AND "ts" < ${new Date(ts)}`;
    return Number(row?.n ?? 0) >= Number(settings.get('fair-price')?.minBaselineHours ?? 0) * 12;
  };
  const all: ScannerDefinition<any>[] = [
    createOpenInterestScanner(oiDeps),
    createFairPriceScanner(fairDeps),
    createLiquidationsScanner(() => ({
      book: liquidations,
      history,
      flow,
      feeds: LIQUIDATION_FEEDS as Readonly<Record<keyof typeof LIQUIDATION_FEEDS, LiquidationFeedInfo>>,
    })),
  ];
  const scanners = all.filter((s) => need.has(s.id));

  const ctx = new PastContext(prisma, clock, history, flow, volatility, settings);
  const result: ReplayResult = { minutes: 0, fired: [] };
  const ended = new Map<string, number[]>();
  let batch: TriggerRow[] = [];
  const recorder = new TriggerRecorder(
    { insert: async (rows) => (batch.push(...rows), '0'), open: async () => [] },
    silent,
  );

  const byAccount = new Map<number, VariantRun>();
  const variants: ActiveVariant[] = [];
  runs.forEach((run, i) => {
    byAccount.set(i, run);
    let v = variants.find((x) => x.def === run.def);
    if (!v) variants.push((v = { def: run.def, version: 1, enabled: true, accounts: [] }));
    v.accounts.push({
      id: i,
      variantId: run.def.id,
      version: 1,
      paramsHash: '',
      delaySec: run.delaySec,
      balance: 0n,
    });
  });
  const places = new Map(runs.map((r) => [r, new Places()]));
  let pending: Pending[] = [];
  const director = new Director({
    ctx,
    logger: silent,
    async submit(rows) {
      for (const row of rows) {
        const run = byAccount.get(row.accountId)!;
        run.judged++;
        run.signals.set(row.asset, [...(run.signals.get(row.asset) ?? []), row.decidedAt]);
        const entryAt = Math.max(row.plannedAt, ctx.now());
        const hold = row.plan.holdMs ?? (row.plan.exitAt ?? entryAt) - entryAt;
        pending.push({
          run,
          row,
          entryAt,
          readyAt: run.def.exitRule ? entryAt + hold + MINUTE : entryAt,
          ruleFiredAt: [],
        });
      }
      return rows.length;
    },
    async decline(rows, _reason, detail) {
      for (const row of rows) {
        const run = byAccount.get(row.accountId)!;
        run.judged++;
        count(run.skipped, short(detail));
      }
    },
  });
  director.setVariants(variants);

  const finish = async (p: Pending): Promise<void> => {
    const { run, row } = p;
    const end = row.plan.cancelOnEnd;
    const gone =
      end &&
      (ended.get(`${end.scanner}|${end.findingKey}`) ?? []).some((t) => t > row.decidedAt && t <= p.entryAt);
    if (gone) return void count(run.skipped, 'the signal ended before the entry');
    const blocked = places.get(run)!.blocked(row.asset, p.entryAt);
    if (blocked) return void count(run.skipped, blocked.replace(row.asset, 'the coin'));
    const out = await runPlan(
      row.plan,
      p.entryAt,
      market,
      (_o: SimPlanOption, from, to) => p.ruleFiredAt.find((t) => t > from && t <= to) ?? null,
    );
    if ('skip' in out) return void count(run.skipped, short(out.detail));
    if ('unfinished' in out) {
      run.unfinished++;
      const hold = row.plan.holdMs ?? (row.plan.exitAt ?? p.entryAt) - p.entryAt;
      places.get(run)!.take(row.asset, p.entryAt + hold);
      return;
    }
    places.get(run)!.take(row.asset, out.trade.exitAt);
    run.trades.push({ ...out.trade, asset: row.asset });
  };
  const finishDue = async (now: number): Promise<void> => {
    const due = pending
      .filter((p) => p.readyAt <= now)
      .sort((a, b) => a.entryAt - b.entryAt || b.row.priority - a.row.priority);
    pending = pending.filter((p) => p.readyAt > now);
    for (const p of due) await finish(p);
  };

  let volatilityAt = 0;
  let liquidationBaselineAt = 0;
  for (let ts = session.from; ts <= session.to; ts += MINUTE) {
    const rows = await prisma.marketSnapshot.findMany({ where: { ts: new Date(ts), last: { not: null } } });
    if (rows.length === 0) continue; // nothing was recorded: nothing is decided
    clock.now = ts;
    result.minutes++;
    await Promise.all([history.refresh(ts), flow.refresh(ts)]);
    if (need.has('open-interest')) await oiBook.refresh(ts);
    if (need.has('fair-price') && fairDeps.baselines) await quoteBook.refresh(ts);
    if (need.has('liquidations')) {
      await liquidations.refresh(ts);
      if (ts - liquidationBaselineAt >= 15 * MINUTE) {
        await liquidations.refreshBaselines(ts, days('liquidations'));
        liquidationBaselineAt = ts;
      }
    }
    if (ts - volatilityAt >= HOUR) {
      await volatility.refresh(ts - CANDLE_LAG_MS);
      await ctx.refreshLagging();
      if (need.has('fair-price') && !fairDeps.baselines && (await quoteHistoryIsEnough(ts))) {
        await quoteBook.refresh(ts);
        fairDeps.baselines = quoteBook;
      }
      volatilityAt = ts;
    }
    const view = viewFrom(rows, ref, ts);
    ctx.setView(view);
    market.noteSpreads(ts, ctx.quotes());

    // A strategy's own exit rule, asked once a minute while its position would be open.
    for (const p of pending)
      if (p.run.def.exitRule && ts >= p.entryAt) {
        const leg = p.row.plan.legs[0]!;
        const stub = { legs: [leg], state: p.row.plan.state ?? {} } as unknown as Trade;
        if (p.run.def.exitRule(stub, ctx.quotes(), ts, ctx)) p.ruleFiredAt.push(ts + DECISION_LAG_MS);
      }

    for (const def of scanners) {
      const s = settings.get(def.id) as unknown as CommonSettings;
      const r = await def.evaluate(viewForTiers(view, s.tiers), s, ts);
      // "Held for a few seconds" cannot be checked once a minute: a finding counts when it is first seen.
      recorder.record(def, { ...s, confirmSec: 0 }, r.candidates, ts);
      await recorder.settle();
    }
    const rowsNow = batch;
    batch = [];
    for (const r of rowsNow) {
      const key = `${r.scanner}|${r.findingKey}`;
      if (r.kind === 'ended') ended.set(key, [...(ended.get(key) ?? []), r.at]);
      if (r.kind === 'fired')
        result.fired.push({ scanner: r.scanner, findingKey: r.findingKey, at: r.at, ageKnown: r.ageKnown });
    }
    await director.onTriggers(
      rowsNow.map((r, i) => ({
        ...r,
        id: `${ts}-${i}`,
        data: JSON.parse(r.data) as Record<string, unknown>,
      })),
    );
    // The snapshot of the full hour may still show an hourly contract's settlement of that hour. The one
    // a minute later does not, so the schedule is judged then: later than live, never earlier.
    await director.onClock(ts - MINUTE + DECISION_LAG_MS);
    await finishDue(ts);
    onProgress(ts);
  }
  await finishDue(Number.POSITIVE_INFINITY);
  return result;
}

/** Spread, candles and funding for `runPlan`, from the database; candles are kept per instrument and week. */
export class StoredMarket implements PastMarket {
  readonly #spreads = new Map<string, { at: number; half: number }[]>();
  readonly #candles = new Map<string, Promise<Awaited<ReturnType<PastMarket['candles']>>>>();
  readonly #info = new Map<string, { multiplier: number; quote: string }>();

  constructor(
    private readonly prisma: PrismaClient,
    ref: Reference,
  ) {
    for (const list of Object.values(ref.instruments))
      for (const i of list ?? [])
        this.#info.set(quoteKey(i.exchange, i.symbol), { multiplier: i.multiplier, quote: i.quote });
  }

  noteSpreads(at: number, quotes: Quotes): void {
    for (const [key, q] of quotes) {
      const list = this.#spreads.get(key) ?? [];
      list.push({ at, half: ((q.ask - q.bid) / (q.ask + q.bid)) * 100 });
      // An entry lies at most an hour and a few minutes behind the clock.
      if (list.length > 240) list.splice(0, 60);
      this.#spreads.set(key, list);
    }
  }

  halfSpreadPct(exchange: string, symbol: string, at: number): number | null {
    const s = this.#spreads.get(quoteKey(exchange, symbol))?.findLast((x) => x.at <= at);
    return s && at - s.at <= SIM_RULES.missedAfterMs ? s.half : null;
  }

  async candles(exchange: string, symbol: string, from: number) {
    const day = Math.floor(from / (24 * HOUR));
    const key = `${exchange}|${symbol}|${day}`;
    let p = this.#candles.get(key);
    if (!p) {
      if (this.#candles.size >= 300) this.#candles.delete(this.#candles.keys().next().value!);
      p = this.loadCandles(exchange, symbol, day * 24 * HOUR, (day + 2) * 24 * HOUR);
      this.#candles.set(key, p);
    }
    return (await p).filter((c) => c.openTime >= from);
  }

  async loadCandles(exchange: string, symbol: string, from: number, to: number) {
    const rows = await this.prisma.candle1m.findMany({
      where: { exchange, symbol, openTime: { gte: new Date(from), lt: new Date(to) } },
      orderBy: { openTime: 'asc' },
      select: { openTime: true, open: true, high: true, low: true, close: true },
    });
    return rows.map((r) => ({ ...r, openTime: r.openTime.getTime() }));
  }

  async funding(exchange: string, symbol: string, from: number) {
    const rows = await this.prisma.fundingSettlement.findMany({
      where: { exchange, symbol, ts: { gte: new Date(from), lt: new Date(from + 8 * 24 * HOUR) } },
      select: { ts: true, rate: true },
    });
    return rows.map((r) => ({ at: r.ts.getTime(), rate: r.rate }));
  }

  multiplier = (exchange: string, symbol: string) =>
    this.#info.get(quoteKey(exchange, symbol))?.multiplier ?? null;
  quote = (exchange: string, symbol: string) => this.#info.get(quoteKey(exchange, symbol))?.quote ?? null;
}
