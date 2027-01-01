import {
  flowWindow,
  leadLagStatsByAsset,
  type FlowMinute,
  type FlowWindow,
  type LeadLagMoveRecord,
} from '@mip/analytics';
import { parseScannerSettings, SCANNER_IDS, type Logger, type QuoteRate, type ScannerId } from '@mip/core';
import {
  prismaSettlementSource,
  prismaVolatilitySource,
  SettlementBook,
  VolatilityBook,
  type PrismaClient,
} from '@mip/db';
import type { Book } from './books.js';
import { quoteKey, type Quote, type Quotes, type SpotPair } from './quotes.js';

const MINUTE = 60_000;
const DAY = 86_400_000;

/** Stored values of an instrument near a moment (minute snapshots, per contract base unit). */
export interface PastPoint {
  ts: number;
  last: number | null;
  mark: number | null;
  openInterest: number | null;
  fundingRate: number | null;
  fundingHours: number | null;
}

export interface Beta {
  /** Slope of the coin's one-minute returns on BTC's, clamped to 0–3. */
  beta: number;
  /** Common minutes behind it. */
  minutes: number;
}

/** Spot next to the perpetuals (strategy A1). */
export interface SpotAccess {
  /** Coins with fresh prices on both markets of one exchange. */
  pairs(): readonly SpotPair[];
  /** Taker fee of the quote's own market, fraction. */
  feeRate(q: Quote): number;
  /** The order book as of now; null when it cannot be had in time. */
  book(q: Quote): Promise<Book | null>;
}

/**
 * Everything a strategy may look at. Each value is what was known at the time of the call: live prices
 * from Redis and rows already stored, so a decision never sees the future.
 */
export interface StrategyContext {
  now(): number;
  quotes(): Quotes;
  quote(exchange: string, symbol: string): Quote | null;
  /** Fresh quotes of the same coin on every exchange (by universe id, not by ticker). */
  venuesOf(assetId: string): Quote[];
  /** σ of one-minute returns over 24 h, percent. */
  sigma1m(exchange: string, symbol: string): number | null;
  beta(coin: Quote, btc: Quote): Promise<Beta | null>;
  past(exchange: string, symbol: string, at: number): Promise<PastPoint | null>;
  flow(exchange: string, symbol: string, from: number, to: number): Promise<FlowWindow>;
  settings(scanner: ScannerId): Record<string, unknown>;
  /** Settled funding rates, oldest first; null while loading. */
  settled(exchange: string, symbol: string): { at: number; rate: number }[] | null;
  /** The exchange usually moves later than the others on this coin. */
  lagging(assetId: string, exchange: string): boolean;
  rate(): QuoteRate | null;
  /** BTC's change over 24 h, percent: the market regime noted with each trade. */
  btc24hPct(): number | null;
  /** State of a TWAP order followed by an open trade; null = nothing new known. */
  twapOver(findingKey: string, startedAt: number): string | null;
  /** Absent in the backtest: no spot history is stored from before phase 5. */
  readonly spot?: SpotAccess;
}

/** σ over a horizon: one-minute σ × √minutes, percent. */
export const sigmaPct = (sigma1m: number, minutes: number): number => sigma1m * Math.sqrt(minutes);

/** Largest number of minutes that may be missing in a sum of trade flow. */
export const FLOW_MIN_SHARE = 0.9;
export const MIN_BETA_MINUTES = 3 * 1440;
const BETA_TTL_MS = 6 * 3_600_000;
/** Same rule as the Spread bot's note: enough moves, mostly later, by a visible margin. */
const LAG = { moves: 5, behind: 3, share: 0.5, delayMs: 300 };

/** Trade flow of the whole minutes in [from, to), judged by what can be stored at `to`. */
export function flowBetween(stored: readonly FlowMinute[], from: number, to: number): FlowWindow {
  const start = Math.floor(from / MINUTE) * MINUTE;
  const end = Math.floor(to / MINUTE) * MINUTE;
  const minutes = stored.filter((m) => m.openTime >= start && m.openTime < end);
  // The newest minute is stored up to a minute after it ends: judge what can be there by now.
  const newest = minutes.reduce((m, x) => Math.max(m, x.openTime), start);
  return flowWindow(minutes, start, Math.max(newest + MINUTE, end - 2 * MINUTE));
}

/** "asset id|exchange" of the exchanges that usually move later than the others. */
export function laggingVenues(
  moves: readonly { assetId: string; asset: string; venues: unknown }[],
): Set<string> {
  const lagging = new Set<string>();
  for (const [assetId, s] of leadLagStatsByAsset(
    moves.map((m) => ({ ...m, venues: (m.venues ?? []) as LeadLagMoveRecord['venues'] })),
  ))
    for (const v of s.venues)
      if (
        s.moves >= LAG.moves &&
        v.behind >= LAG.behind &&
        v.behind / v.moves >= LAG.share &&
        (v.medianDelayMs ?? 0) >= LAG.delayMs
      )
        lagging.add(`${assetId}|${v.exchange}`);
  return lagging;
}

/** Slope of a coin's one-minute returns on BTC's over the 7 days before `now`. */
export async function queryBeta(
  prisma: PrismaClient,
  coin: Pick<Quote, 'exchange' | 'symbol'>,
  btc: Pick<Quote, 'exchange' | 'symbol'>,
  now: number,
): Promise<Beta | null> {
  const since = new Date(now - 7 * DAY);
  const until = new Date(now);
  const [r] = await prisma.$queryRaw<{ beta: number | null; n: bigint }[]>`
    WITH a AS (
      SELECT "openTime" AS t, ln("close" / lag("close") OVER w) AS r, "openTime" - lag("openTime") OVER w AS gap
      FROM "candles_1m" WHERE "exchange" = ${coin.exchange} AND "symbol" = ${coin.symbol}
        AND "openTime" >= ${since} AND "openTime" < ${until} AND "close" > 0 WINDOW w AS (ORDER BY "openTime")
    ), b AS (
      SELECT "openTime" AS t, ln("close" / lag("close") OVER w) AS r, "openTime" - lag("openTime") OVER w AS gap
      FROM "candles_1m" WHERE "exchange" = ${btc.exchange} AND "symbol" = ${btc.symbol}
        AND "openTime" >= ${since} AND "openTime" < ${until} AND "close" > 0 WINDOW w AS (ORDER BY "openTime")
    )
    SELECT regr_slope(a.r, b.r) AS beta, count(*) AS n FROM a JOIN b USING (t)
    WHERE a.gap = interval '1 minute' AND b.gap = interval '1 minute'`;
  if (!r || r.beta === null || !Number.isFinite(r.beta)) return null;
  return { beta: Math.min(3, Math.max(0, r.beta)), minutes: Number(r.n) };
}

export class LiveContext implements StrategyContext {
  #quotes: Quotes = new Map();
  #byAsset = new Map<string, Quote[]>();
  readonly #volatility: VolatilityBook;
  readonly #settlements: SettlementBook;
  readonly #beta = new Map<string, { at: number; value: Promise<Beta | null> }>();
  #settings = new Map<ScannerId, Record<string, unknown>>();
  #lagging = new Set<string>();
  #btc24h: number | null = null;
  readonly #twap = new Map<string, { startedAt: number | null; state: string }>();
  readonly #log: Logger;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly rateOf: () => QuoteRate | null,
    logger: Logger,
    readonly spot?: SpotAccess,
  ) {
    this.#log = logger.child({ component: 'context' });
    this.#volatility = new VolatilityBook(prismaVolatilitySource(prisma));
    this.#settlements = new SettlementBook(prismaSettlementSource(prisma));
  }

  now = () => Date.now();
  quotes = () => this.#quotes;
  rate = () => this.rateOf();
  btc24hPct = () => this.#btc24h;

  setQuotes(quotes: Quotes): void {
    this.#quotes = quotes;
    const by = new Map<string, Quote[]>();
    for (const q of quotes.values()) {
      const list = by.get(q.assetId);
      if (list) list.push(q);
      else by.set(q.assetId, [q]);
    }
    this.#byAsset = by;
  }

  quote(exchange: string, symbol: string): Quote | null {
    return this.#quotes.get(quoteKey(exchange, symbol)) ?? null;
  }

  venuesOf(assetId: string): Quote[] {
    return this.#byAsset.get(assetId) ?? [];
  }

  sigma1m(exchange: string, symbol: string): number | null {
    return this.#volatility.sigma(exchange, symbol)?.sigmaPct ?? null;
  }

  settled(exchange: string, symbol: string) {
    return this.#settlements.settled(exchange, symbol);
  }

  settings(scanner: ScannerId): Record<string, unknown> {
    return this.#settings.get(scanner) ?? {};
  }

  lagging(assetId: string, exchange: string): boolean {
    return this.#lagging.has(`${assetId}|${exchange}`);
  }

  /** Hourly: volatility (an aggregate over a day of candles). */
  async refreshSlow(now: number): Promise<void> {
    await this.#volatility.refresh(now);
  }

  /** Every five minutes: settled funding, lagging exchanges, BTC's day. */
  async refresh(now: number): Promise<void> {
    await this.#settlements.refresh(now);
    const moves = await this.prisma.leadLagMove.findMany({
      where: { ts: { gte: new Date(now - DAY) } },
      select: { assetId: true, asset: true, venues: true },
    });
    this.#lagging = laggingVenues(moves);
    this.#btc24h = await this.#btcDay(now);
  }

  async #btcDay(now: number): Promise<number | null> {
    const btc = this.quote('bybit', 'BTCUSDT');
    if (!btc) return null;
    const c = await this.prisma.candle1m.findFirst({
      where: {
        exchange: 'bybit',
        symbol: 'BTCUSDT',
        openTime: { gte: new Date(now - DAY - 5 * MINUTE), lte: new Date(now - DAY + 5 * MINUTE) },
      },
      orderBy: { openTime: 'asc' },
      select: { close: true },
    });
    return c ? ((btc.last - c.close) / c.close) * 100 : null;
  }

  /** Scanner settings in force. Returns the scanners' effective settings for the version hash. */
  async loadSettings(): Promise<ReadonlyMap<ScannerId, Record<string, unknown>>> {
    const rows = await this.prisma.scannerSetting.findMany();
    const next = new Map<ScannerId, Record<string, unknown>>();
    for (const id of SCANNER_IDS) {
      const stored = rows.find((r) => r.scanner === id)?.settings ?? {};
      const parsed = parseScannerSettings(id, stored);
      const fallback = parsed.ok ? parsed : parseScannerSettings(id, {});
      if (fallback.ok) next.set(id, fallback.settings as Record<string, unknown>);
    }
    this.#settings = next;
    return next;
  }

  /** One regression over up to 10,000 minutes, kept for six hours per instrument. */
  beta(coin: Quote, btc: Quote): Promise<Beta | null> {
    const key = quoteKey(coin.exchange, coin.symbol);
    const now = this.now();
    const hit = this.#beta.get(key);
    if (hit && now - hit.at < BETA_TTL_MS) return hit.value;
    const value = queryBeta(this.prisma, coin, btc, now).catch((err: Error) => {
      this.#log.warn({ instrument: key, err: err.message }, 'beta not available');
      this.#beta.delete(key);
      return null;
    });
    this.#beta.set(key, { at: now, value });
    return value;
  }

  async past(exchange: string, symbol: string, at: number): Promise<PastPoint | null> {
    const rows = await this.prisma.marketSnapshot.findMany({
      where: { exchange, symbol, ts: { gte: new Date(at - 90_000), lte: new Date(at + 90_000) } },
      select: {
        ts: true,
        last: true,
        mark: true,
        openInterest: true,
        fundingRate: true,
        fundingInterval: true,
      },
    });
    const near = rows.sort((a, b) => Math.abs(a.ts.getTime() - at) - Math.abs(b.ts.getTime() - at))[0];
    return near ? { ...near, ts: near.ts.getTime(), fundingHours: near.fundingInterval } : null;
  }

  async flow(exchange: string, symbol: string, from: number, to: number): Promise<FlowWindow> {
    const rows = await this.prisma.tradeFlow1m.findMany({
      where: {
        exchange,
        symbol,
        openTime: {
          gte: new Date(Math.floor(from / MINUTE) * MINUTE),
          lt: new Date(Math.floor(to / MINUTE) * MINUTE),
        },
      },
    });
    return flowBetween(
      rows.map((r) => ({ ...r, openTime: r.openTime.getTime() })),
      from,
      to,
    );
  }

  // --- TWAP orders of open trades -----------------------------------------------------------------

  noteTwap(findingKey: string, kind: string, data: Record<string, unknown>): void {
    const twap = data.twap as { startedAt?: number } | null | undefined;
    const startedAt = twap?.startedAt ?? null;
    if (kind === 'ended') this.#twap.set(findingKey, { startedAt: null, state: 'no more slices' });
    else if (startedAt !== null) this.#twap.set(findingKey, { startedAt, state: String(data.status) });
    if (this.#twap.size > 2_000) this.#twap.delete(this.#twap.keys().next().value!);
  }

  /** After a restart: the newest known state of the orders that open trades follow. */
  async loadTwaps(findingKeys: readonly string[]): Promise<void> {
    for (const findingKey of new Set(findingKeys)) {
      const r = await this.prisma.simTrigger.findFirst({
        where: { scanner: 'twap', findingKey },
        orderBy: { id: 'desc' },
        select: { kind: true, data: true },
      });
      if (r) this.noteTwap(findingKey, r.kind, r.data as Record<string, unknown>);
    }
  }

  twapOver(findingKey: string, startedAt: number): string | null {
    const s = this.#twap.get(findingKey);
    if (!s) return null;
    if (s.startedAt === null) return s.state;
    if (s.startedAt > startedAt) return 'replaced by a new order';
    if (s.startedAt === startedAt && (s.state === 'completed' || s.state === 'cancelled')) return s.state;
    return null;
  }
}
