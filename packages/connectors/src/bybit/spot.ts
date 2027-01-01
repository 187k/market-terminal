import type { InstrumentInfo, MarketsBootstrap, MarketUpdate } from '@mip/core';
import { BaseConnector, type ConnectorContext } from '../base/connector.js';
import type { RestClient } from '../base/rest-client.js';
import { SPOT_REFRESH_MS, sideOrNone, spotCapabilities, spotInstrument } from '../base/spot.js';
import { batchMessages, SubscriptionManager } from '../base/subscriptions.js';
import { putNumbers } from '../base/symbols.js';
import type { WsMessage } from '../base/ws-client.js';
import { createPublicRestClient } from '../public-rest.js';
import { bybitBodyError } from './parse.js';

const WS_URL = 'wss://stream.bybit.com/v5/public/spot';

/** Pushed when something changes; quiet pairs can be silent for a while, as with the perpetuals. */
export const BYBIT_SPOT_CAPABILITIES = spotCapabilities({
  source: 'ws',
  refresh: 'change',
  maxAgeMs: 300_000,
});

/** `/v5/market/instruments-info?category=spot` row (fields we use). */
export interface BybitSpotInstrument {
  symbol: string;
  baseCoin: string;
  quoteCoin: string;
  status: string;
  /** '' = an ordinary coin; "xstocks" are tokenised stocks, "adventure" pairs cost twice the fee. */
  symbolType?: string;
  lotSizeFilter?: { basePrecision?: string; minOrderQty?: string; minOrderAmt?: string };
  priceFilter?: { tickSize?: string };
}

export const isBybitSpotPair = (i: BybitSpotInstrument): boolean =>
  i.status === 'Trading' && i.quoteCoin === 'USDT' && (i.symbolType ?? '') === '';

export const bybitSpotInstrument = (i: BybitSpotInstrument): InstrumentInfo =>
  spotInstrument({
    exchange: 'bybit',
    symbol: i.symbol,
    base: i.baseCoin,
    quote: i.quoteCoin,
    tickSize: i.priceFilter?.tickSize,
    qtyStep: i.lotSizeFilter?.basePrecision,
    minQty: i.lotSizeFilter?.minOrderQty,
    minNotional: i.lotSizeFilter?.minOrderAmt,
    url: `https://www.bybit.com/trade/spot/${i.baseCoin}/${i.quoteCoin}`,
  });

/** REST ticker row, or the `tickers` stream, which for spot carries no bid and ask. */
export const parseBybitSpotTicker = (t: Record<string, unknown>): MarketUpdate['values'] =>
  putNumbers({}, [
    ['last', t.lastPrice],
    ['turnover24h', t.turnover24h],
    ['bid', t.bid1Price],
    ['ask', t.ask1Price],
    ['bidSize', t.bid1Size],
    ['askSize', t.ask1Size],
  ]);

/** `orderbook.1`: a full snapshot of the best level every time (spot sends no deltas at depth 1, [D]). */
export function parseBybitSpotTop(d: { b?: unknown[][]; a?: unknown[][] }): MarketUpdate['values'] {
  return {
    bid: sideOrNone(d.b?.[0]?.[0]),
    bidSize: sideOrNone(d.b?.[0]?.[1]),
    ask: sideOrNone(d.a?.[0]?.[0]),
    askSize: sideOrNone(d.a?.[0]?.[1]),
  };
}

interface BybitResponse<T> {
  result: T;
  time: number;
}

/** Bybit spot pairs (Stage 8, phase 5). Same host, limiter and bans as the perpetuals. */
export class BybitSpotConnector extends BaseConnector {
  readonly exchange = 'bybit' as const;
  readonly capabilities = BYBIT_SPOT_CAPABILITIES;
  protected override readonly instrumentRefreshMs = SPOT_REFRESH_MS;
  readonly #rest: RestClient;
  readonly #wsUrl: string;
  #stream: SubscriptionManager | null = null;

  constructor(ctx: ConnectorContext) {
    super(ctx, 'bybit');
    this.#wsUrl = ctx.endpoints?.wsUrl ?? WS_URL;
    this.#rest = this.registerRest(
      createPublicRestClient('bybit', this.log, ctx.endpoints?.restUrl, { checkBody: bybitBodyError }),
    );
  }

  async loadMarkets(): Promise<MarketsBootstrap> {
    // Spot lists come in one page; the docs give no cursor for them.
    const [info, tickers] = await Promise.all([
      this.#rest.get<BybitResponse<{ list: BybitSpotInstrument[] }>>('/v5/market/instruments-info', {
        category: 'spot',
        limit: 1000,
      }),
      this.#rest.get<BybitResponse<{ list: Record<string, unknown>[] }>>('/v5/market/tickers', {
        category: 'spot',
      }),
    ]);
    const instruments = info.result.list.filter(isBybitSpotPair).map(bybitSpotInstrument);
    const listed = new Set(instruments.map((i) => i.symbol));
    const receivedAt = Date.now();
    return {
      instruments,
      updates: tickers.result.list
        .filter((t) => listed.has(String(t.symbol)))
        .map((t) => ({
          symbol: String(t.symbol),
          values: parseBybitSpotTicker(t),
          exchangeTs: tickers.time,
          receivedAt,
          connection: null,
        })),
    };
  }

  protected async onStart(): Promise<void> {
    // At most 10 topics per request on spot ([D]).
    const encode = (op: string) => (topics: readonly string[]) =>
      batchMessages(topics, { maxItems: 10 }, (args) => JSON.stringify({ op, args }));
    const stream = new SubscriptionManager({
      name: 'bybit/spot',
      url: this.#wsUrl,
      maxTopicsPerConnection: 400,
      maxConnections: 5,
      logger: this.log,
      protocol: { subscribe: encode('subscribe'), unsubscribe: encode('unsubscribe') },
      sendRate: { limit: 10, windowMs: 1_000 },
      socket: { heartbeat: { intervalMs: 20_000, message: () => '{"op":"ping"}' } },
    });
    stream.on('message', (m) => this.#onMessage(m));
    this.#stream = this.registerStream(stream);
    stream.add(this.#topics(this.tracked()));
    stream.start();
  }

  protected onTrackedChanged(added: string[], removed: string[]): void {
    this.#stream?.add(this.#topics(added));
    this.#stream?.remove(this.#topics(removed));
  }

  #topics(symbols: string[]): string[] {
    return symbols.flatMap((s) => [`tickers.${s}`, `orderbook.1.${s}`]);
  }

  #onMessage(m: WsMessage): void {
    let msg: {
      topic?: string;
      ts?: number;
      data?: Record<string, unknown>;
      op?: string;
      success?: boolean;
      ret_msg?: string;
    };
    try {
      msg = JSON.parse(m.text);
    } catch {
      this.log.warn({ connection: m.connection }, 'non-JSON message');
      return;
    }
    const ticker = msg.topic?.startsWith('tickers.');
    if (msg.topic && msg.data && (ticker || msg.topic.startsWith('orderbook.1.'))) {
      this.push({
        symbol: msg.topic.slice(ticker ? 8 : 12),
        values: ticker ? parseBybitSpotTicker(msg.data) : parseBybitSpotTop(msg.data),
        exchangeTs: typeof msg.ts === 'number' ? msg.ts : null,
        receivedAt: m.receivedAt,
        connection: m.connection,
      });
    } else if (msg.op === 'subscribe' && msg.success === false) {
      this.log.warn({ reason: msg.ret_msg }, 'subscription rejected');
      this.setDetail(`subscription rejected: ${msg.ret_msg ?? 'unknown reason'}`);
    }
  }
}
