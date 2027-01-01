import type { InstrumentInfo, MarketsBootstrap, MarketUpdate } from '@mip/core';
import { BaseConnector, type ConnectorContext } from '../base/connector.js';
import type { RestClient } from '../base/rest-client.js';
import { SPOT_REFRESH_MS, sideOrNone, spotCapabilities, spotInstrument } from '../base/spot.js';
import { batchMessages, SubscriptionManager } from '../base/subscriptions.js';
import { num, putNumbers } from '../base/symbols.js';
import type { WsMessage } from '../base/ws-client.js';
import { createPublicRestClient } from '../public-rest.js';
import { okxBodyError } from './parse.js';

const WS_URL = 'wss://ws.okx.com/ws/v5/public';

export const OKX_SPOT_CAPABILITIES = spotCapabilities({
  source: 'ws',
  refresh: 'change',
  maxAgeMs: 300_000,
});

/** `/api/v5/public/instruments?instType=SPOT` row (fields we use). */
export interface OkxSpotInstrument {
  instId: string;
  baseCcy: string;
  quoteCcy: string;
  state: string;
  ruleType?: string;
  /** 1 = crypto; other values are tokenised stocks and commodities ([D]). */
  instCategory?: string;
  tickSz?: string;
  lotSz?: string;
  minSz?: string;
  listTime?: string;
}

export const isOkxSpotPair = (i: OkxSpotInstrument): boolean =>
  i.state === 'live' &&
  i.quoteCcy === 'USDT' &&
  (i.ruleType ?? 'normal') === 'normal' &&
  (i.instCategory ?? '1') === '1';

export const okxSpotInstrument = (i: OkxSpotInstrument): InstrumentInfo =>
  spotInstrument({
    exchange: 'okx',
    symbol: i.instId,
    base: i.baseCcy,
    quote: i.quoteCcy,
    tickSize: i.tickSz,
    qtyStep: i.lotSz,
    minQty: i.minSz,
    minNotional: null,
    launchTime: i.listTime,
    url: `https://www.okx.com/trade-spot/${i.instId.toLowerCase()}`,
  });

/**
 * `tickers` of a spot pair, REST or stream. Unlike a swap's, sizes are base units and `volCcy24h` is the
 * turnover in the quote currency ([D], and `volCcy24h ÷ vol24h` is the price in the recorded payload).
 */
export const parseOkxSpotTicker = (t: Record<string, unknown>): MarketUpdate['values'] => ({
  ...putNumbers({}, [
    ['last', t.last],
    ['turnover24h', t.volCcy24h],
  ]),
  bid: sideOrNone(t.bidPx),
  bidSize: sideOrNone(t.bidSz),
  ask: sideOrNone(t.askPx),
  askSize: sideOrNone(t.askSz),
});

interface OkxResponse<T> {
  data: T;
}

/** OKX spot pairs (Stage 8, phase 5). Same host, limiter and bans as the swaps. */
export class OkxSpotConnector extends BaseConnector {
  readonly exchange = 'okx' as const;
  readonly capabilities = OKX_SPOT_CAPABILITIES;
  protected override readonly instrumentRefreshMs = SPOT_REFRESH_MS;
  readonly #rest: RestClient;
  readonly #wsUrl: string;
  #stream: SubscriptionManager | null = null;

  constructor(ctx: ConnectorContext) {
    super(ctx, 'okx');
    this.#wsUrl = ctx.endpoints?.wsUrl ?? WS_URL;
    this.#rest = this.registerRest(
      createPublicRestClient('okx', this.log, ctx.endpoints?.restUrl, { checkBody: okxBodyError }),
    );
  }

  async loadMarkets(): Promise<MarketsBootstrap> {
    const [info, tickers] = await Promise.all([
      this.#rest.get<OkxResponse<OkxSpotInstrument[]>>('/api/v5/public/instruments', { instType: 'SPOT' }),
      this.#rest.get<OkxResponse<Record<string, unknown>[]>>('/api/v5/market/tickers', { instType: 'SPOT' }),
    ]);
    const instruments = info.data.filter(isOkxSpotPair).map(okxSpotInstrument);
    const listed = new Set(instruments.map((i) => i.symbol));
    const receivedAt = Date.now();
    return {
      instruments,
      updates: tickers.data
        .filter((t) => listed.has(String(t.instId)))
        .map((t) => ({
          symbol: String(t.instId),
          values: parseOkxSpotTicker(t),
          exchangeTs: num(t.ts) ?? null,
          receivedAt,
          connection: null,
        })),
    };
  }

  protected async onStart(): Promise<void> {
    const encode = (op: string) => (topics: readonly string[]) =>
      batchMessages(topics, { maxItems: 50, maxBytes: 3_800 }, (batch) =>
        JSON.stringify({ op, args: batch.map((instId) => ({ channel: 'tickers', instId })) }),
      );
    const stream = new SubscriptionManager({
      name: 'okx/spot',
      url: this.#wsUrl,
      maxTopicsPerConnection: 200,
      maxConnections: 5,
      logger: this.log,
      protocol: { subscribe: encode('subscribe'), unsubscribe: encode('unsubscribe') },
      sendRate: { limit: 3, windowMs: 1_000 },
      socket: { heartbeat: { intervalMs: 20_000, message: () => 'ping' } },
    });
    stream.on('message', (m) => this.#onMessage(m));
    this.#stream = this.registerStream(stream);
    stream.add(this.tracked());
    stream.start();
  }

  protected onTrackedChanged(added: string[], removed: string[]): void {
    this.#stream?.add(added);
    this.#stream?.remove(removed);
  }

  #onMessage(m: WsMessage): void {
    if (m.text === 'pong') return;
    let msg: {
      arg?: { channel?: string };
      data?: Record<string, unknown>[];
      event?: string;
      code?: string;
      msg?: string;
    };
    try {
      msg = JSON.parse(m.text);
    } catch {
      this.log.warn({ connection: m.connection }, 'non-JSON message');
      return;
    }
    if (msg.arg?.channel === 'tickers' && Array.isArray(msg.data))
      for (const t of msg.data)
        this.push({
          symbol: String(t.instId),
          values: parseOkxSpotTicker(t),
          exchangeTs: num(t.ts) ?? null,
          receivedAt: m.receivedAt,
          connection: m.connection,
        });
    else if (msg.event === 'error') {
      this.log.warn({ code: msg.code, reason: msg.msg }, 'subscription rejected');
      this.setDetail(`subscription rejected: ${msg.msg ?? 'unknown reason'}`);
    }
  }
}
