import type { ExchangeId, Logger, LongShortKind } from '@mip/core';
import { LONG_SHORT_SOURCES } from '@mip/core';
import type { RestClient } from '../base/rest-client.js';
import { num } from '../base/symbols.js';
import { createPublicRestClient } from '../public-rest.js';

/**
 * Long/short ratios over public REST (Stage 7, Phase 3, task 3.5). Payloads recorded 2026-12-10 in
 * `fixtures/` (`node tools/record-long-short.mjs`). Every exchange is asked for 5-minute periods.
 */

export interface LongShortPoint {
  kind: LongShortKind;
  /** Period time as the exchange reports it, Unix ms. */
  ts: number;
  /** Longs ÷ shorts. */
  ratio: number;
  /** Long fraction 0–1, as reported or r / (1 + r). */
  longShare: number;
}

const rows = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** From a ratio (longs ÷ shorts) and, where reported, the long share. */
function point(kind: LongShortKind, ts: unknown, ratio: unknown, share?: unknown): LongShortPoint | null {
  const t = num(ts);
  const r = num(ratio);
  if (t === undefined || t <= 0 || r === undefined || !(r > 0)) return null;
  const s = share === undefined ? undefined : num(share);
  const longShare = s !== undefined && s > 0 && s < 1 ? s : r / (1 + r);
  return { kind, ts: t, ratio: r, longShare };
}

/** From a long share alone (Bybit): ratio = s / (1 − s). */
function fromShare(kind: LongShortKind, ts: unknown, share: unknown): LongShortPoint | null {
  const s = num(share);
  if (s === undefined || !(s > 0 && s < 1)) return null;
  return point(kind, ts, s / (1 - s), s);
}

interface RequestSpec {
  path: string;
  query: Record<string, string | number>;
}

interface Source {
  /** One request may carry several kinds (Gate's contract_stats). */
  requests(symbol: string, limit: number): { kinds: readonly LongShortKind[]; req: RequestSpec }[];
  parse(kinds: readonly LongShortKind[], body: any): (LongShortPoint | null)[];
}

const BINANCE_PATH: Record<LongShortKind, string> = {
  accounts: '/futures/data/globalLongShortAccountRatio',
  top_accounts: '/futures/data/topLongShortAccountRatio',
  top_positions: '/futures/data/topLongShortPositionRatio',
};
const OKX_PATH: Record<LongShortKind, string> = {
  accounts: '/api/v5/rubik/stat/contracts/long-short-account-ratio-contract',
  top_accounts: '/api/v5/rubik/stat/contracts/long-short-account-ratio-contract-top-trader',
  top_positions: '/api/v5/rubik/stat/contracts/long-short-position-ratio-contract-top-trader',
};

const SOURCES: Readonly<Partial<Record<ExchangeId, Source>>> = {
  // [{symbol, longAccount, shortAccount, longShortRatio, timestamp}] oldest first; at most 500 rows,
  // 30 days of history. `longAccount` is the long share for every kind (positions included).
  binance: {
    requests: (symbol, limit) =>
      (['accounts', 'top_accounts', 'top_positions'] as const).map((k) => ({
        kinds: [k],
        req: { path: BINANCE_PATH[k], query: { symbol, period: '5m', limit: Math.min(500, limit) } },
      })),
    parse: (kinds, b) =>
      rows(b).map((r) => point(kinds[0]!, r?.timestamp, r?.longShortRatio, r?.longAccount)),
  },
  // {result: {list: [{buyRatio, sellRatio, timestamp}]}} newest first; buyRatio = share of users
  // with a net long position. At most 500 rows.
  bybit: {
    requests: (symbol, limit) => [
      {
        kinds: ['accounts'],
        req: {
          path: '/v5/market/account-ratio',
          query: { category: 'linear', symbol, period: '5min', limit: Math.min(500, limit) },
        },
      },
    ],
    parse: (kinds, b) => rows(b?.result?.list).map((r) => fromShare(kinds[0]!, r?.timestamp, r?.buyRatio)),
  },
  // [{time (s), lsr_account, top_lsr_account, top_lsr_size, ...}] oldest first: long ÷ short users,
  // top traders by account and by size (long_users / short_users etc., checked 2026-12-10 [L]).
  gate: {
    requests: (symbol, limit) => [
      {
        kinds: ['accounts', 'top_accounts', 'top_positions'],
        req: {
          path: '/api/v4/futures/usdt/contract_stats',
          query: { contract: symbol, interval: '5m', limit: Math.min(100, limit) },
        },
      },
    ],
    parse: (_kinds, b) =>
      rows(b).flatMap((r) => {
        const t = num(r?.time);
        const ts = t === undefined ? undefined : t * 1000;
        return [
          point('accounts', ts, r?.lsr_account),
          point('top_accounts', ts, r?.top_lsr_account),
          point('top_positions', ts, r?.top_lsr_size),
        ];
      }),
  },
  // {data: [[ts, ratio], ...]} newest first; at most 100 rows per request (rubik statistics).
  okx: {
    requests: (symbol, limit) =>
      (['accounts', 'top_accounts', 'top_positions'] as const).map((k) => ({
        kinds: [k],
        req: { path: OKX_PATH[k], query: { instId: symbol, period: '5m', limit: Math.min(100, limit) } },
      })),
    parse: (kinds, b) => rows(b?.data).map((r) => point(kinds[0]!, r?.[0], r?.[1])),
  },
};

/** Parses one response (exported for tests): valid points, oldest first. */
export function parseLongShort(
  ex: ExchangeId,
  kinds: readonly LongShortKind[],
  body: unknown,
): LongShortPoint[] {
  const parsed = SOURCES[ex]?.parse(kinds, body) ?? [];
  return parsed.filter((p): p is LongShortPoint => p !== null).sort((a, b) => a.ts - b.ts);
}

/** Requests needed for one instrument (exported for tests and pacing). */
export function longShortRequests(ex: ExchangeId, symbol: string, limit: number) {
  return SOURCES[ex]?.requests(symbol, limit) ?? [];
}

export const hasLongShort = (ex: ExchangeId): boolean => (LONG_SHORT_SOURCES[ex]?.length ?? 0) > 0;

/**
 * Fetches long/short ratios through the shared per-exchange limiters (low priority). Fails at once
 * while an exchange's REST access is paused; never retries a 4xx (the REST client's rules).
 */
export class LongShortFetcher {
  readonly #clients = new Map<ExchangeId, RestClient>();
  readonly #log: Logger;

  constructor(logger: Logger) {
    this.#log = logger.child({ component: 'long-short' });
  }

  /** One request from `longShortRequests` (one per pacer slot, so OKX's 5 per 2 s is never hit). */
  async request(
    ex: ExchangeId,
    spec: { kinds: readonly LongShortKind[]; req: RequestSpec },
  ): Promise<LongShortPoint[]> {
    const client = this.#client(ex);
    const paused = client.health().pausedUntil;
    if (paused) throw new Error(`${ex} REST requests paused until ${new Date(paused).toISOString()}`);
    const body = await client.get<unknown>(spec.req.path, spec.req.query, { priority: 'low' });
    return parseLongShort(ex, spec.kinds, body);
  }

  #client(ex: ExchangeId): RestClient {
    let c = this.#clients.get(ex);
    if (!c) {
      c = createPublicRestClient(ex, this.#log);
      this.#clients.set(ex, c);
    }
    return c;
  }
}
