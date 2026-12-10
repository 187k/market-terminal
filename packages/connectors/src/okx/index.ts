import type {
  ExchangeCapabilities,
  InstrumentInfo,
  LiquidationFeedInfo,
  MarketsBootstrap,
  MarketUpdate,
} from '@mip/core';
import { BaseConnector, type ConnectorContext } from '../base/connector.js';
import { sharedRateLimiter } from '../base/rate-limiter.js';
import { RestClient } from '../base/rest-client.js';
import { batchMessages, SubscriptionManager, type SubscriptionProtocol } from '../base/subscriptions.js';
import type { WsMessage } from '../base/ws-client.js';
import {
  indexIdOf,
  isCryptoUsdtPerp,
  parseFunding,
  parseIndex,
  parseLiquidations,
  parseMark,
  parseOpenInterest,
  parseTicker,
  parseTrades,
  toInstrument,
  type OkxInstrument,
} from './parse.js';

const REST_URL = 'https://www.okx.com';
/** Port 443: OKX announced on the socket that port 8443 is being retired (notice 64010, 2026-12-10). */
const WS_URL = 'wss://ws.okx.com/ws/v5/public';

/** Per-instrument channels; `index-tickers` is per index (BTC-USDT) and `liquidation-orders` per market. */
const INSTRUMENT_CHANNELS = ['tickers', 'mark-price', 'funding-rate', 'open-interest', 'trades'] as const;
const LIQUIDATION_TOPIC = 'liquidation-orders|SWAP';

const WS_CHANGE = { source: 'ws', refresh: 'change', maxAgeMs: 300_000 } as const;

export const OKX_CAPABILITIES: ExchangeCapabilities = {
  last: WS_CHANGE,
  mark: WS_CHANGE,
  index: { ...WS_CHANGE, note: 'index-tickers of the instrument family (e.g. BTC-USDT)' },
  bid: WS_CHANGE,
  ask: WS_CHANGE,
  bidSize: { ...WS_CHANGE, note: 'contracts × ctVal' },
  askSize: { ...WS_CHANGE, note: 'contracts × ctVal' },
  openInterest: { ...WS_CHANGE, note: 'oiCcy (base units); one side or both not documented [?]' },
  // The funding channel pushes every 30–90 s (OKX docs).
  fundingRate: { source: 'ws', refresh: 'interval', maxAgeMs: 300_000 },
  fundingIntervalHours: {
    source: 'ws',
    refresh: 'interval',
    maxAgeMs: 300_000,
    note: 'fundingTime − prevFundingTime',
  },
  nextFundingTime: { source: 'ws', refresh: 'interval', maxAgeMs: 300_000, note: 'fundingTime' },
  turnover24h: {
    source: 'derived',
    refresh: 'change',
    maxAgeMs: 300_000,
    note: 'volCcy24h (base units) × last; OKX publishes no quote turnover for swaps',
  },
};

/** OKX docs (liquidation-orders): at most one liquidation order per contract per second is pushed. */
export const OKX_LIQUIDATIONS: LiquidationFeedInfo = {
  exchange: 'okx',
  coverage: 'sampled',
  price: 'bankruptcy price',
  note: 'liquidation-orders (instType SWAP): at most one liquidation per contract per second [D]. posSide is the liquidated position [D]. Replays of old liquidations on subscribe are dropped [O].',
};

interface OkxResponse<T> {
  code: string;
  msg: string;
  data: T;
}

/**
 * OKX API v5, USDT-margined perpetual swaps. Public REST: 20 requests / 2 s per endpoint and IP
 * (instruments, tickers, open interest). WS: text "ping" every 20 s (the server closes silent
 * connections after 30 s); one subscribe request must stay under 4,096 bytes; at most 3 new
 * connections a second per IP.
 */
export class OkxConnector extends BaseConnector {
  readonly exchange = 'okx' as const;
  readonly capabilities = OKX_CAPABILITIES;
  readonly #rest: RestClient;
  readonly #wsUrl: string;
  #stream: SubscriptionManager | null = null;
  /** Base units per contract per instId. */
  #sizes = new Map<string, number>();

  constructor(ctx: ConnectorContext, endpoints: { restUrl?: string; wsUrl?: string } = {}) {
    super(ctx, 'okx');
    this.#wsUrl = endpoints.wsUrl ?? WS_URL;
    this.#rest = this.registerRest(
      new RestClient({
        exchange: 'okx',
        baseUrl: endpoints.restUrl ?? REST_URL,
        limiter: sharedRateLimiter({ name: 'okx/rest', windows: [{ limit: 20, windowMs: 2_000 }] }),
        logger: this.log,
        checkBody: (body) => {
          const b = body as Partial<OkxResponse<unknown>> | null;
          if (!b || typeof b.code !== 'string' || b.code === '0') return null;
          // 50011: rate limit reached; 50061: too many requests for this sub-account / IP
          const limited = b.code === '50011' || b.code === '50061';
          return { code: Number(b.code), message: b.msg ?? '', ...(limited ? { kind: 'rate_limited' } : {}) };
        },
      }),
    );
  }

  async loadMarkets(): Promise<MarketsBootstrap> {
    const [inst, tickers, marks, oi] = await Promise.all([
      this.#rest.get<OkxResponse<OkxInstrument[]>>('/api/v5/public/instruments', { instType: 'SWAP' }),
      this.#rest.get<OkxResponse<Record<string, unknown>[]>>('/api/v5/market/tickers', { instType: 'SWAP' }),
      this.#rest.get<OkxResponse<Record<string, unknown>[]>>('/api/v5/public/mark-price', {
        instType: 'SWAP',
      }),
      this.#rest.get<OkxResponse<Record<string, unknown>[]>>('/api/v5/public/open-interest', {
        instType: 'SWAP',
      }),
    ]);
    const instruments = inst.data
      .filter(isCryptoUsdtPerp)
      .map(toInstrument)
      .filter((i): i is InstrumentInfo => i !== null);
    this.#sizes = new Map(instruments.map((i) => [i.symbol, i.contractSize]));
    const receivedAt = Date.now();
    const updates: MarketUpdate[] = [];
    const add = (
      rows: Record<string, unknown>[],
      parse: (r: Record<string, unknown>, size: number) => MarketUpdate['values'],
    ) => {
      for (const r of rows) {
        const symbol = String(r.instId);
        const size = this.#sizes.get(symbol);
        if (size === undefined) continue;
        updates.push({
          symbol,
          values: parse(r, size),
          exchangeTs: num(r.ts) ?? null,
          receivedAt,
          connection: null,
        });
      }
    };
    add(tickers.data, parseTicker);
    add(marks.data, parseMark);
    add(oi.data, parseOpenInterest);
    // Funding and index arrive with the first WS push of their channels (funding needs one request
    // per instrument over REST).
    return { instruments, updates };
  }

  protected async onStart(): Promise<void> {
    const stream = new SubscriptionManager({
      name: 'okx/public',
      url: this.#wsUrl,
      maxTopicsPerConnection: 200,
      maxConnections: 10,
      logger: this.log,
      protocol: this.#protocol(),
      sendRate: { limit: 3, windowMs: 1_000 },
      socket: { heartbeat: { intervalMs: 20_000, message: () => 'ping' } },
    });
    stream.on('message', (m) => this.#onMessage(m));
    this.#stream = this.registerStream(stream);
    stream.add(this.#topics(this.tracked()));
    if (this.wantsLiquidations) stream.add([LIQUIDATION_TOPIC]);
    stream.start();
  }

  protected onTrackedChanged(added: string[], removed: string[]): void {
    this.#stream?.add(this.#topics(added));
    // An index is shared only by the swap of its family, so it can go with the swap.
    this.#stream?.remove(this.#topics(removed));
  }

  #topics(symbols: string[]): string[] {
    const channels = INSTRUMENT_CHANNELS.filter((c) => c !== 'trades' || this.wantsTrades);
    return symbols.flatMap((s) => [...channels.map((c) => `${c}|${s}`), `index-tickers|${indexIdOf(s)}`]);
  }

  #protocol(): SubscriptionProtocol {
    const arg = (topic: string) => {
      const [channel, id] = topic.split('|') as [string, string];
      return channel === 'liquidation-orders' ? { channel, instType: id } : { channel, instId: id };
    };
    const encode = (op: 'subscribe' | 'unsubscribe') => (topics: readonly string[]) =>
      batchMessages(topics, { maxItems: 100, maxBytes: 3_800 }, (batch) =>
        JSON.stringify({ op, args: batch.map(arg) }),
      );
    return { subscribe: encode('subscribe'), unsubscribe: encode('unsubscribe') };
  }

  #onMessage(m: WsMessage): void {
    if (m.text === 'pong') return;
    let msg: {
      arg?: { channel?: string; instId?: string };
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
    const channel = msg.arg?.channel;
    if (channel && Array.isArray(msg.data)) {
      if (channel === 'trades') {
        for (const t of parseTrades(msg.data, (s) => this.#sizes.get(s))) this.pushTrade(t);
        return;
      }
      if (channel === 'liquidation-orders') {
        for (const l of parseLiquidations(msg.data, (s) => this.#sizes.get(s), m.receivedAt))
          this.pushLiquidation(l);
        return;
      }
      for (const r of msg.data) {
        if (channel === 'index-tickers') {
          const symbol = `${String(r.instId)}-SWAP`;
          if (!this.#sizes.has(symbol)) continue;
          this.#emit(symbol, parseIndex(r), r, m);
          continue;
        }
        const symbol = String(r.instId);
        const size = this.#sizes.get(symbol);
        if (size === undefined) continue;
        if (channel === 'tickers') this.#emit(symbol, parseTicker(r, size), r, m);
        else if (channel === 'mark-price') this.#emit(symbol, parseMark(r), r, m);
        else if (channel === 'open-interest') this.#emit(symbol, parseOpenInterest(r), r, m);
        else if (channel === 'funding-rate') this.#emit(symbol, parseFunding(r), r, m);
      }
      return;
    }
    if (msg.event === 'error') {
      this.log.warn({ code: msg.code, reason: msg.msg }, 'subscription rejected');
      this.setDetail(`subscription rejected: ${msg.msg ?? 'unknown reason'}`);
    }
  }

  #emit(symbol: string, values: MarketUpdate['values'], r: Record<string, unknown>, m: WsMessage): void {
    this.push({
      symbol,
      values,
      exchangeTs: num(r.ts) ?? null,
      receivedAt: m.receivedAt,
      connection: m.connection,
    });
  }
}

function num(v: unknown): number | undefined {
  const n = typeof v === 'string' && v !== '' ? Number(v) : typeof v === 'number' ? v : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}
