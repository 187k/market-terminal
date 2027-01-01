import { pauseSharedLimiter, type OrderBook } from '@mip/connectors';
import { restScope, SIM_RULES, type ExchangeId, type MarketKind, type RestScope } from '@mip/core';

/**
 * The only addresses this process may call: the public order-book endpoint of each exchange. The
 * simulator has no keys and no code for orders or accounts; this guard makes any other request fail
 * before it leaves the machine, whatever a future change does.
 */
const ALLOWED: readonly { host: string; path: RegExp; body?: string }[] = [
  { host: 'api.bybit.com', path: /^\/v5\/market\/orderbook$/ },
  { host: 'api.binance.com', path: /^\/api\/v3\/depth$/ },
  { host: 'fapi.binance.com', path: /^\/fapi\/v1\/depth$/ },
  { host: 'api.mexc.com', path: /^\/api\/v1\/contract\/depth\/[A-Za-z0-9_]+$/ },
  // Hyperliquid has one address for every read request; the body says which.
  { host: 'api.hyperliquid.xyz', path: /^\/info$/, body: 'l2Book' },
  { host: 'api.bitget.com', path: /^\/api\/v2\/mix\/market\/merge-depth$/ },
  { host: 'open-api.bingx.com', path: /^\/openApi\/swap\/v2\/quote\/depth$/ },
  { host: 'api.gateio.ws', path: /^\/api\/v4\/futures\/usdt\/order_book$/ },
  { host: 'www.okx.com', path: /^\/api\/v5\/market\/books$/ },
];

export function assertPublicBookRequest(
  url: URL,
  method: string,
  body: string | undefined,
  mexcHost?: string,
): void {
  const refuse = () => {
    throw new Error(
      `simulator: request refused, not a public order-book address: ${method} ${url.host}${url.pathname}`,
    );
  };
  const rule = ALLOWED.find(
    (a) =>
      (a.host === url.host || (a.host === 'api.mexc.com' && url.host === mexcHost)) &&
      a.path.test(url.pathname),
  );
  if (!rule || url.protocol !== 'https:') return refuse();
  if (rule.body === undefined) {
    if (method !== 'GET' || body !== undefined) refuse();
    return;
  }
  let type: unknown;
  try {
    type = (JSON.parse(body ?? '') as { type?: unknown }).type;
  } catch {
    return refuse();
  }
  if (method !== 'POST' || type !== rule.body) refuse();
}

/** `fetch` that refuses every address outside the list. */
export function guardedFetch(mexcRestUrl?: string, inner: typeof fetch = fetch): typeof fetch {
  const mexcHost = mexcRestUrl ? new URL(mexcRestUrl).host : undefined;
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = typeof init?.body === 'string' ? init.body : init?.body == null ? undefined : '[binary]';
    try {
      assertPublicBookRequest(url, (init?.method ?? 'GET').toUpperCase(), body, mexcHost);
    } catch (err) {
      return Promise.reject(err as Error);
    }
    return inner(input, init);
  };
}

export type Book = Pick<OrderBook, 'bids' | 'asks' | 'ts'>;

export interface BookSource {
  /** The order book as of now, or null when it cannot be had in time. */
  book(exchange: ExchangeId, symbol: string, contractSize: number, market?: MarketKind): Promise<Book | null>;
}

interface Fetcher {
  fetch(exchange: ExchangeId, symbol: string, contractSize: number, market?: MarketKind): Promise<OrderBook>;
  pausedUntil(scope: RestScope): number | null;
}

/** Shared ban state (`mip:pause:<exchange>`), so no process sends requests into a ban. */
export interface PauseStore {
  read(scope: RestScope): Promise<number | null>;
  write(scope: RestScope, until: number): Promise<void>;
}

/**
 * Order books at the moment of a virtual fill. Requests for the same book at the same time are sent
 * once (plain and hedged versions of a variant trade the same coin in the same second).
 */
export class SimBooks implements BookSource {
  readonly #inFlight = new Map<string, Promise<Book | null>>();
  #requests = 0;
  #failures = 0;

  constructor(
    private readonly fetcher: Fetcher,
    private readonly pauses: PauseStore,
  ) {}

  get stats(): { requests: number; failures: number } {
    return { requests: this.#requests, failures: this.#failures };
  }

  book(
    exchange: ExchangeId,
    symbol: string,
    contractSize: number,
    market: MarketKind = 'perp',
  ): Promise<Book | null> {
    const key = `${market}:${exchange}:${symbol}`;
    const running = this.#inFlight.get(key);
    if (running) return running;
    const p = this.#fetch(exchange, symbol, contractSize, market).finally(() => this.#inFlight.delete(key));
    this.#inFlight.set(key, p);
    return p;
  }

  async #fetch(
    exchange: ExchangeId,
    symbol: string,
    contractSize: number,
    market: MarketKind,
  ): Promise<Book | null> {
    const scope = restScope(exchange, market);
    const until = await this.pauses.read(scope).catch(() => null);
    if (until !== null) {
      pauseSharedLimiter(`${scope}/rest`, until);
      this.#failures++;
      return null;
    }
    this.#requests++;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.fetcher.fetch(exchange, symbol, contractSize, market),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            this.#failures++;
            resolve(null);
          }, SIM_RULES.bookTimeoutMs);
        }),
      ]);
    } catch {
      this.#failures++;
      const paused = this.fetcher.pausedUntil(scope);
      if (paused !== null) await this.pauses.write(scope, paused).catch(() => undefined);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
