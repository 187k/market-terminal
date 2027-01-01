import type { InstrumentInfo, MarketsBootstrap, MarketUpdate } from '@mip/core';
import { BaseConnector, type ConnectorContext } from '../base/connector.js';
import type { RestClient } from '../base/rest-client.js';
import { SPOT_REFRESH_MS, sideOrNone, spotCapabilities, spotInstrument } from '../base/spot.js';
import { batchMessages, SubscriptionManager } from '../base/subscriptions.js';
import { num, putNumbers } from '../base/symbols.js';
import type { WsMessage } from '../base/ws-client.js';
import { createPublicRestClient } from '../public-rest.js';

/** Port 443 is documented next to 9443 and passes more networks. */
const WS_URL = 'wss://stream.binance.com:443/stream';

/** One stream has every field: pushed once a second when something changed. */
export const BINANCE_SPOT_CAPABILITIES = spotCapabilities({
  source: 'ws',
  refresh: 'change',
  maxAgeMs: 300_000,
  note: '24 h ticker stream: every second when it changes',
});

/** `/api/v3/exchangeInfo` symbol (fields we use). */
export interface BinanceSpotSymbol {
  symbol: string;
  status: string;
  baseAsset: string;
  quoteAsset: string;
  isSpotTradingAllowed?: boolean;
  filters?: {
    filterType: string;
    tickSize?: string;
    stepSize?: string;
    minQty?: string;
    minNotional?: string;
  }[];
}

export const isBinanceSpotPair = (s: BinanceSpotSymbol): boolean =>
  s.status === 'TRADING' && s.quoteAsset === 'USDT' && s.isSpotTradingAllowed !== false;

export function binanceSpotInstrument(s: BinanceSpotSymbol): InstrumentInfo {
  const filter = (type: string) => s.filters?.find((f) => f.filterType === type);
  return spotInstrument({
    exchange: 'binance',
    symbol: s.symbol,
    base: s.baseAsset,
    quote: s.quoteAsset,
    tickSize: filter('PRICE_FILTER')?.tickSize,
    qtyStep: filter('LOT_SIZE')?.stepSize,
    minQty: filter('LOT_SIZE')?.minQty,
    minNotional: filter('NOTIONAL')?.minNotional,
    url: `https://www.binance.com/en/trade/${s.baseAsset}_${s.quoteAsset}?type=spot`,
  });
}

/** REST `ticker/24hr` row. */
export const parseBinanceSpotTicker24h = (t: Record<string, unknown>): MarketUpdate['values'] => ({
  ...putNumbers({}, [
    ['last', t.lastPrice],
    ['turnover24h', t.quoteVolume],
  ]),
  bid: sideOrNone(t.bidPrice),
  bidSize: sideOrNone(t.bidQty),
  ask: sideOrNone(t.askPrice),
  askSize: sideOrNone(t.askQty),
});

/** `<symbol>@ticker` stream event. */
export const parseBinanceSpotTicker = (d: Record<string, unknown>): MarketUpdate['values'] => ({
  ...putNumbers({}, [
    ['last', d.c],
    ['turnover24h', d.q],
  ]),
  bid: sideOrNone(d.b),
  bidSize: sideOrNone(d.B),
  ask: sideOrNone(d.a),
  askSize: sideOrNone(d.A),
});

/**
 * Binance spot pairs (Stage 8, phase 5). Another host than the futures, with its own weight limit
 * (6,000 per minute) and its own bans. WS: 1,024 streams per connection, 5 incoming messages a second,
 * a forced disconnect after 24 h ([D]).
 */
export class BinanceSpotConnector extends BaseConnector {
  readonly exchange = 'binance' as const;
  readonly capabilities = BINANCE_SPOT_CAPABILITIES;
  protected override readonly instrumentRefreshMs = SPOT_REFRESH_MS;
  readonly #rest: RestClient;
  readonly #wsUrl: string;
  #stream: SubscriptionManager | null = null;

  constructor(ctx: ConnectorContext) {
    super(ctx, 'binance');
    this.#wsUrl = ctx.endpoints?.wsUrl ?? WS_URL;
    this.#rest = this.registerRest(createPublicRestClient('binance-spot', this.log, ctx.endpoints?.restUrl));
  }

  async loadMarkets(): Promise<MarketsBootstrap> {
    const [info, tickers] = await Promise.all([
      this.#rest.get<{ symbols: BinanceSpotSymbol[] }>(
        '/api/v3/exchangeInfo',
        { permissions: 'SPOT', symbolStatus: 'TRADING', showPermissionSets: 'false' },
        { weight: 20 },
      ),
      this.#rest.get<Record<string, unknown>[]>('/api/v3/ticker/24hr', undefined, { weight: 80 }),
    ]);
    const instruments = info.symbols.filter(isBinanceSpotPair).map(binanceSpotInstrument);
    const listed = new Set(instruments.map((i) => i.symbol));
    const receivedAt = Date.now();
    return {
      instruments,
      updates: tickers
        .filter((t) => listed.has(String(t.symbol)))
        .map((t) => ({
          symbol: String(t.symbol),
          values: parseBinanceSpotTicker24h(t),
          exchangeTs: num(t.closeTime) ?? null,
          receivedAt,
          connection: null,
        })),
    };
  }

  protected async onStart(): Promise<void> {
    let id = 0;
    const encode = (method: string) => (topics: readonly string[]) =>
      batchMessages(topics, { maxItems: 100 }, (params) => JSON.stringify({ method, params, id: ++id }));
    const stream = new SubscriptionManager({
      name: 'binance/spot',
      url: this.#wsUrl,
      maxTopicsPerConnection: 400,
      maxConnections: 3,
      logger: this.log,
      protocol: { subscribe: encode('SUBSCRIBE'), unsubscribe: encode('UNSUBSCRIBE') },
      sendRate: { limit: 3, windowMs: 1_000 },
      socket: { maxLifetimeMs: 23 * 60 * 60_000 },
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
    return symbols.map((s) => `${s.toLowerCase()}@ticker`);
  }

  #onMessage(m: WsMessage): void {
    let msg: { data?: Record<string, unknown>; error?: { code?: number; msg?: string } };
    try {
      msg = JSON.parse(m.text);
    } catch {
      this.log.warn({ connection: m.connection }, 'non-JSON message');
      return;
    }
    if (msg.data?.e === '24hrTicker')
      this.push({
        symbol: String(msg.data.s),
        values: parseBinanceSpotTicker(msg.data),
        exchangeTs: num(msg.data.E) ?? null,
        receivedAt: m.receivedAt,
        connection: m.connection,
      });
    else if (msg.error) {
      this.log.warn({ error: msg.error }, 'subscription request rejected');
      this.setDetail(`subscription rejected: ${msg.error.msg ?? msg.error.code ?? 'unknown'}`);
    }
  }
}
