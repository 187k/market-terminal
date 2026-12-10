import type { ExchangeId, Logger } from '@mip/core';
import { ExchangeApiError } from '../base/errors.js';
import type { RestClient } from '../base/rest-client.js';
import { num } from '../base/symbols.js';
import { createPublicRestClient } from '../public-rest.js';

/**
 * Exchange history over public REST (Stage 7, Phase 1C): open interest in 5-minute steps (Bybit,
 * Binance, Gate) and settled funding rates (every exchange). Payloads recorded 2026-12-09 in
 * `fixtures/` (`node tools/record-history.mjs`).
 */

/** Exchanges with a documented open-interest history endpoint. The others warm up from own snapshots. */
export const OI_HISTORY_EXCHANGES = ['bybit', 'binance', 'gate'] as const satisfies readonly ExchangeId[];
export type OiHistoryExchange = (typeof OI_HISTORY_EXCHANGES)[number];
export const hasOiHistory = (ex: ExchangeId): ex is OiHistoryExchange =>
  (OI_HISTORY_EXCHANGES as readonly string[]).includes(ex);

/** Step of the open-interest history requested from every exchange. */
export const OI_HISTORY_STEP_MS = 300_000;
/** Binance keeps only the last 30 days of open-interest history (docs). */
const BINANCE_OI_HISTORY_MS = 30 * 86_400_000;

/** Open interest at one time: one side, base units (like the live value); mark per base unit. */
export interface OiHistoryPoint {
  ts: number;
  openInterest: number;
  mark: number | null;
}

/** One settled funding payment as the exchange reports it. */
export interface FundingSettlementPoint {
  /** Settlement time, rounded to the second (Binance and Hyperliquid add a few ms). */
  ts: number;
  /** Fraction applied at this settlement. */
  rate: number;
  /** Mark price per base unit at settlement, where the exchange reports it (Binance, BingX). */
  mark: number | null;
}

interface RequestSpec {
  method?: 'GET' | 'POST';
  path: string;
  query?: Record<string, string | number>;
  body?: unknown;
  weight?: number;
}

interface PageWindow {
  /** First time wanted (inclusive), Unix ms. */
  start: number;
  /** Last time wanted (inclusive), Unix ms. */
  end: number;
  /** 1-based page number, for page-numbered endpoints. */
  page: number;
}

/**
 * How an endpoint pages through time: `asc` returns the oldest rows from `start` (next page
 * starts after the newest row), `desc` the newest rows up to `end` (next page ends before the
 * oldest), `page` numbered pages, newest first.
 */
interface PagedEndpoint<T extends { ts: number }> {
  order: 'asc' | 'desc' | 'page';
  /** Rows per page; a shorter page is the last one. */
  limit: number;
  request(symbol: string, w: PageWindow): RequestSpec;
  parse(body: any, contractSize: number): (T | null)[];
}

const rows = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const sec = (ms: number) => Math.floor(ms / 1000);
const roundSec = (ms: number) => Math.round(ms / 1000) * 1000;

const oiPoint = (ts: unknown, oi: unknown, mark?: unknown): OiHistoryPoint | null => {
  const t = num(ts);
  const v = num(oi);
  if (t === undefined || v === undefined || v < 0) return null;
  const m = mark === undefined ? undefined : num(mark);
  return { ts: t, openInterest: v, mark: m !== undefined && m > 0 ? m : null };
};

const settlement = (ts: unknown, rate: unknown, mark?: unknown): FundingSettlementPoint | null => {
  const t = num(ts);
  const r = num(rate);
  if (t === undefined || t <= 0 || r === undefined) return null;
  const m = mark === undefined ? undefined : num(mark);
  return { ts: roundSec(t), rate: r, mark: m !== undefined && m > 0 ? m : null };
};

/**
 * Open-interest history. Bybit's `openInterest` counts both sides and `singleOpenInterest` one
 * side, as on its ticker; Binance's `sumOpenInterest` matches its one-side `/fapi/v1/openInterest`;
 * Gate's `open_interest` counts both sides in contracts, like its ticker's `total_size` (all [L],
 * 2026-12-09). Gate's rows carry the mark price; Bybit and Binance get it from mark-price candles.
 */
const OI_ENDPOINTS: Readonly<Record<OiHistoryExchange, PagedEndpoint<OiHistoryPoint>>> = {
  bybit: {
    order: 'desc',
    limit: 200,
    request: (symbol, w) => ({
      path: '/v5/market/open-interest',
      query: {
        category: 'linear',
        symbol,
        intervalTime: '5min',
        startTime: w.start,
        endTime: w.end,
        limit: 200,
      },
    }),
    parse: (b) => rows(b?.result?.list).map((r) => oiPoint(r?.timestamp, r?.singleOpenInterest)),
  },
  binance: {
    // [O] observed 2026-12-09: the endpoint returns the newest `limit` rows up to `endTime` (in
    // ascending order) whatever `startTime` is, so it is paged backwards by `endTime`.
    order: 'desc',
    limit: 500,
    request: (symbol, w) => ({
      path: '/futures/data/openInterestHist',
      query: { symbol, period: '5m', startTime: w.start, endTime: w.end, limit: 500 },
    }),
    parse: (b) => rows(b).map((r) => oiPoint(r?.timestamp, r?.sumOpenInterest)),
  },
  gate: {
    order: 'asc',
    limit: 1000,
    request: (symbol, w) => ({
      path: '/api/v4/futures/usdt/contract_stats',
      query: { contract: symbol, interval: '5m', from: sec(w.start), limit: 1000 },
    }),
    parse: (b, contractSize) =>
      rows(b).map((r) => {
        const t = num(r?.time);
        const oi = num(r?.open_interest);
        return oiPoint(
          t === undefined ? undefined : t * 1000,
          oi === undefined ? undefined : (oi / 2) * contractSize,
          r?.mark_price,
        );
      }),
  },
};

/** Mark-price candles (5 minutes); the open of the candle starting at t is the mark at t. */
const MARK_ENDPOINTS: Readonly<
  Partial<Record<OiHistoryExchange, PagedEndpoint<{ ts: number; mark: number }>>>
> = {
  bybit: {
    order: 'desc',
    limit: 1000,
    request: (symbol, w) => ({
      path: '/v5/market/mark-price-kline',
      query: { category: 'linear', symbol, interval: '5', start: w.start, end: w.end, limit: 1000 },
    }),
    // [start, open, high, low, close], newest first
    parse: (b) => rows(b?.result?.list).map((r) => markPoint(r?.[0], r?.[1])),
  },
  binance: {
    order: 'asc',
    limit: 1000,
    request: (symbol, w) => ({
      path: '/fapi/v1/markPriceKlines',
      query: { symbol, interval: '5m', startTime: w.start, endTime: w.end, limit: 1000 },
      // Same weight table as /fapi/v1/klines: 500–1000 rows weigh 5.
      weight: 5,
    }),
    // [openTime, open, high, low, close, ...], oldest first
    parse: (b) => rows(b).map((r) => markPoint(r?.[0], r?.[1])),
  },
};

const markPoint = (ts: unknown, open: unknown): { ts: number; mark: number } | null => {
  const t = num(ts);
  const m = num(open);
  return t === undefined || m === undefined || m <= 0 ? null : { ts: t, mark: m };
};

/**
 * Settled funding history (documented endpoints). Rates are fractions per settlement. Bybit,
 * BingX and Gate page backwards in time, Binance and Hyperliquid forwards, MEXC and Bitget by
 * page number (newest first).
 */
const FUNDING_ENDPOINTS: Readonly<Record<ExchangeId, PagedEndpoint<FundingSettlementPoint>>> = {
  bybit: {
    order: 'desc',
    limit: 200,
    request: (symbol, w) => ({
      path: '/v5/market/funding/history',
      query: { category: 'linear', symbol, startTime: w.start, endTime: w.end, limit: 200 },
    }),
    parse: (b) => rows(b?.result?.list).map((r) => settlement(r?.fundingRateTimestamp, r?.fundingRate)),
  },
  binance: {
    order: 'asc',
    limit: 1000,
    // Shares a 500 requests / 5 min / IP limit with /fapi/v1/fundingInfo (docs); callers pace it.
    request: (symbol, w) => ({
      path: '/fapi/v1/fundingRate',
      query: { symbol, startTime: w.start, endTime: w.end, limit: 1000 },
    }),
    parse: (b) => rows(b).map((r) => settlement(r?.fundingTime, r?.fundingRate, r?.markPrice)),
  },
  mexc: {
    order: 'page',
    limit: 100,
    request: (symbol, w) => ({
      path: '/api/v1/contract/funding_rate/history',
      query: { symbol, page_num: w.page, page_size: 100 },
    }),
    parse: (b) => rows(b?.data?.resultList).map((r) => settlement(r?.settleTime, r?.fundingRate)),
  },
  hyperliquid: {
    order: 'asc',
    limit: 500,
    request: (symbol, w) => ({
      method: 'POST',
      path: '/info',
      body: { type: 'fundingHistory', coin: symbol, startTime: w.start, endTime: w.end },
      // Info requests weigh 20, plus 1 per 20 rows returned (Hyperliquid rate-limit docs).
      weight: 45,
    }),
    parse: (b) => rows(b).map((r) => settlement(r?.time, r?.fundingRate)),
  },
  bitget: {
    order: 'page',
    limit: 100,
    request: (symbol, w) => ({
      path: '/api/v2/mix/market/history-fund-rate',
      query: { symbol, productType: 'usdt-futures', pageSize: 100, pageNo: w.page },
    }),
    parse: (b) => rows(b?.data).map((r) => settlement(r?.fundingTime, r?.fundingRate)),
  },
  bingx: {
    order: 'desc',
    limit: 1000,
    request: (symbol, w) => ({
      path: '/openApi/swap/v2/quote/fundingRate',
      query: { symbol, startTime: w.start, endTime: w.end, limit: 1000 },
    }),
    parse: (b) => rows(b?.data).map((r) => settlement(r?.fundingTime, r?.fundingRate, r?.markPrice)),
  },
  gate: {
    order: 'desc',
    limit: 1000,
    request: (symbol, w) => ({
      path: '/api/v4/futures/usdt/funding_rate',
      query: { contract: symbol, from: sec(w.start), to: sec(w.end), limit: 1000 },
    }),
    parse: (b) =>
      rows(b).map((r) => {
        const t = num(r?.t);
        return settlement(t === undefined ? undefined : t * 1000, r?.r);
      }),
  },
  okx: {
    // `after` = records older than the time, `before` = newer; newest first, at most 100 (OKX docs).
    order: 'desc',
    limit: 100,
    request: (symbol, w) => ({
      path: '/api/v5/public/funding-rate-history',
      query: { instId: symbol, after: w.end + 1, before: w.start - 1, limit: 100 },
    }),
    // realizedRate is the rate actually settled; fundingRate the period's rate (equal when settled).
    parse: (b) => rows(b?.data).map((r) => settlement(r?.fundingTime, r?.realizedRate ?? r?.fundingRate)),
  },
};

/** Valid rows of one page, oldest first, duplicates removed. */
function cleanPage<T extends { ts: number }>(parsed: (T | null)[]): T[] {
  const byTs = new Map<number, T>();
  for (const p of parsed) if (p !== null) byTs.set(p.ts, p);
  return [...byTs.values()].sort((a, b) => a.ts - b.ts);
}

/** Parses an open-interest history page (exported for tests). */
export const parseOiHistory = (
  ex: OiHistoryExchange,
  body: unknown,
  contractSize: number,
): OiHistoryPoint[] => cleanPage(OI_ENDPOINTS[ex].parse(body, contractSize));

/** Parses a mark-price candle page (exported for tests). */
export const parseMarkKlines = (ex: OiHistoryExchange, body: unknown): { ts: number; mark: number }[] =>
  cleanPage(MARK_ENDPOINTS[ex]?.parse(body, 1) ?? []);

/** Parses a funding history page (exported for tests). */
export const parseFundingHistory = (ex: ExchangeId, body: unknown): FundingSettlementPoint[] =>
  cleanPage(FUNDING_ENDPOINTS[ex].parse(body, 1));

/** Builds the request for one page (exported for tests). */
export function historyRequest(
  kind: 'oi' | 'mark' | 'funding',
  ex: ExchangeId,
  symbol: string,
  w: PageWindow,
): RequestSpec {
  const ep =
    kind === 'funding'
      ? FUNDING_ENDPOINTS[ex]
      : kind === 'oi'
        ? OI_ENDPOINTS[ex as OiHistoryExchange]
        : MARK_ENDPOINTS[ex as OiHistoryExchange];
  if (!ep) throw new Error(`no ${kind} history endpoint for ${ex}`);
  return ep.request(symbol, w);
}

/** Pages one endpoint has to return before the fetcher gives up (a runaway guard). */
const MAX_PAGES = 40;

/**
 * Fetches history over the exchanges' public REST APIs with the shared per-exchange limiters (low
 * priority, so live connectors go first). Fails at once while an exchange's REST access is paused
 * (ban or rate limit) and never retries a 4xx.
 */
export class HistoryFetcher {
  readonly #clients = new Map<ExchangeId, RestClient>();
  readonly #log: Logger;

  constructor(
    logger: Logger,
    private readonly baseUrls: Partial<Record<ExchangeId, string>> = {},
    private readonly now: () => number = Date.now,
  ) {
    this.#log = logger.child({ component: 'history' });
  }

  /**
   * Open interest (one side, base units) every 5 minutes from `from` to now, with the mark price at
   * each point where available. Binance serves at most the last 30 days.
   */
  async openInterest(
    ex: OiHistoryExchange,
    symbol: string,
    from: number,
    contractSize: number,
  ): Promise<OiHistoryPoint[]> {
    const now = this.now();
    const start = ex === 'binance' ? Math.max(from, now - BINANCE_OI_HISTORY_MS + 60_000) : from;
    const points = await this.#pages(ex, symbol, OI_ENDPOINTS[ex], start, now, contractSize);
    const markEp = MARK_ENDPOINTS[ex];
    if (!markEp) return points;
    const marks = new Map(
      (await this.#pages(ex, symbol, markEp, start, now, 1)).map((m) => [m.ts, m.mark] as const),
    );
    return points.map((p) => ({ ...p, mark: marks.get(p.ts) ?? null }));
  }

  /** Funding settlements after `since` (exclusive) up to now, oldest first. */
  async funding(ex: ExchangeId, symbol: string, since: number): Promise<FundingSettlementPoint[]> {
    const now = this.now();
    const all = await this.#pages(ex, symbol, FUNDING_ENDPOINTS[ex], since + 1, now, 1);
    return all.filter((p) => p.ts > since);
  }

  /** REST pause per exchange (ban / rate limit). */
  pausedUntil(ex: ExchangeId): number | null {
    return this.#clients.get(ex)?.health().pausedUntil ?? null;
  }

  async #pages<T extends { ts: number }>(
    ex: ExchangeId,
    symbol: string,
    ep: PagedEndpoint<T>,
    start: number,
    end: number,
    contractSize: number,
  ): Promise<T[]> {
    const out = new Map<number, T>();
    let w: PageWindow = { start, end, page: 1 };
    for (let i = 0; i < MAX_PAGES; i++) {
      const raw = await this.#request(ex, ep.request(symbol, w));
      const parsed = ep.parse(raw, contractSize);
      const page = cleanPage(parsed);
      for (const p of page) if (p.ts >= start && p.ts <= end) out.set(p.ts, p);
      if (parsed.length < ep.limit || page.length === 0) break;
      const oldest = page[0]!.ts;
      const newest = page[page.length - 1]!.ts;
      if (ep.order === 'asc') {
        if (newest >= end) break;
        w = { ...w, start: newest + 1 };
      } else if (ep.order === 'desc') {
        if (oldest <= start) break;
        w = { ...w, end: oldest - 1 };
      } else {
        if (oldest <= start) break;
        w = { ...w, page: w.page + 1 };
      }
    }
    return [...out.values()].sort((a, b) => a.ts - b.ts);
  }

  async #request(ex: ExchangeId, spec: RequestSpec): Promise<unknown> {
    const client = this.#client(ex);
    const paused = client.health().pausedUntil;
    if (paused)
      throw new ExchangeApiError(
        'aborted',
        `${ex} REST requests paused until ${new Date(paused).toISOString()} (rate limit or ban)`,
        { exchange: ex },
      );
    return client.request({
      method: spec.method ?? 'GET',
      path: spec.path,
      ...(spec.query ? { query: spec.query } : {}),
      ...(spec.body ? { body: spec.body } : {}),
      weight: spec.weight ?? 1,
      priority: 'low',
      retry: true,
      signal: AbortSignal.timeout(30_000),
    });
  }

  #client(ex: ExchangeId): RestClient {
    let c = this.#clients.get(ex);
    if (!c) {
      c = createPublicRestClient(ex, this.#log, this.baseUrls[ex]);
      this.#clients.set(ex, c);
    }
    return c;
  }
}
