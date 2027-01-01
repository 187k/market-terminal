import { writeRestPause, writeSpotInstruments, writeSpotSnapshots, type Redis } from '@mip/bus';
import {
  ConnectorSupervisor,
  SPOT_CAPABILITIES,
  SPOT_CONNECTOR_FACTORIES,
  type ConnectorFactory,
} from '@mip/connectors';
import {
  isSpotExchange,
  restScope,
  SPOT_FIELDS,
  type ConnectionStateEvent,
  type ExchangeId,
  type Field,
  type InstrumentInfo,
  type Logger,
  type SpotExchangeId,
  type SpotField,
  type SpotInstrument,
  type SpotSnapshot,
  type UniverseInfo,
} from '@mip/core';
import { MarketState } from './market-state.js';

/** The pair list is written at least this often: Redis keeps nothing across a restart. */
const INSTRUMENTS_EVERY_MS = 30_000;

/**
 * The spot pair of each tracked perpetual on the same exchange. An exchange names a coin alike on both
 * markets, so the base code after removing a multiplier prefix decides; of several pairs the one with the
 * perpetual's own multiplier wins. Whether the prices agree is checked where a basis is computed.
 */
export function matchSpot(
  perps: readonly InstrumentInfo[],
  pairs: readonly InstrumentInfo[],
  coinOf: (perpSymbol: string) => { id: string; symbol: string } | null,
): SpotInstrument[] {
  const byAsset = new Map<string, InstrumentInfo[]>();
  for (const p of pairs) byAsset.set(p.asset, [...(byAsset.get(p.asset) ?? []), p]);
  const out = new Map<string, SpotInstrument>();
  for (const perp of perps) {
    const coin = coinOf(perp.symbol);
    const found = (byAsset.get(perp.asset) ?? []).filter((p) => p.quote === perp.quote);
    const pair = found.find((p) => p.multiplier === perp.multiplier) ?? found[0];
    if (!coin || !pair || out.has(pair.symbol)) continue;
    out.set(pair.symbol, { ...pair, assetId: coin.id, assetSymbol: coin.symbol, perp: perp.symbol });
  }
  return [...out.values()];
}

export interface SpotMarketsOptions {
  redis: Redis;
  logger: Logger;
  /** Enabled exchanges of the collector; only those with a spot connector are used. */
  exchanges: readonly ExchangeId[];
  onConnection: (e: ConnectionStateEvent) => void;
  /** Told when the followed pairs changed (candle sync). */
  onPairs?: (pairs: SpotInstrument[]) => void;
  factories?: Readonly<Record<SpotExchangeId, ConnectorFactory>>;
}

/**
 * Live spot prices (Stage 8, phase 5): own connectors, own state and own Redis keys, so that a spot price
 * can never end up among the perpetuals. A failing spot feed leaves the perpetuals untouched.
 */
export class SpotMarkets {
  readonly #state = new MarketState();
  readonly #supervisor: ConnectorSupervisor;
  readonly #log: Logger;
  readonly #exchanges: SpotExchangeId[];
  readonly #listed = new Map<SpotExchangeId, InstrumentInfo[]>();
  readonly #pairs = new Map<SpotExchangeId, SpotInstrument[]>();
  readonly #perps = new Map<ExchangeId, InstrumentInfo[]>();
  #coins = new Map<string, { id: string; symbol: string }>();
  readonly #waiting = new Map<SpotExchangeId, () => void>();
  readonly #pauses = new Map<SpotExchangeId, number>();
  #writtenAt = 0;
  #changed = false;

  constructor(private readonly o: SpotMarketsOptions) {
    this.#log = o.logger.child({ component: 'spot' });
    this.#exchanges = o.exchanges.filter(isSpotExchange);
    for (const ex of this.#exchanges) this.#state.register(ex, SPOT_CAPABILITIES[ex]);
    this.#supervisor = new ConnectorSupervisor({
      enabled: this.#exchanges,
      factories: o.factories ?? SPOT_CONNECTOR_FACTORIES,
      logger: o.logger.child({ market: 'spot' }),
      sink: {
        market: (exchange, u) => this.#state.apply(exchange, u),
        instruments: (exchange, list) => {
          this.#listed.set(exchange as SpotExchangeId, list);
          this.#match(exchange as SpotExchangeId);
        },
      },
      selectSymbols: async (exchange) => {
        const ex = exchange as SpotExchangeId;
        // The perpetuals come from the universe, which is built while this connector loads.
        if (!this.#perps.has(ex)) await new Promise<void>((resolve) => this.#waiting.set(ex, resolve));
        this.#match(ex);
        return (this.#pairs.get(ex) ?? []).map((p) => p.symbol);
      },
    });
    this.#supervisor.on('connection', (e) => {
      if (e.state !== 'open') this.#state.connectionDown(e.exchange, e.connection, e.at);
      // The supervisor's own events carry no stream name.
      o.onConnection(e.connection === 'connector' ? { ...e, connection: 'spot connector' } : e);
    });
  }

  start(): Promise<void> {
    return this.#supervisor.start();
  }

  stop(): Promise<void> {
    for (const resolve of this.#waiting.values()) resolve();
    return this.#supervisor.stop();
  }

  /** The tracked perpetuals changed: a pair is followed only next to its perpetual. */
  setPerps(tracked: Partial<Record<ExchangeId, InstrumentInfo[]>>, universe: UniverseInfo): void {
    this.#coins = new Map(
      universe.assets.flatMap((a) =>
        a.instruments.map((i) => [`${i.exchange}:${i.symbol}`, { id: a.id, symbol: a.symbol }] as const),
      ),
    );
    for (const ex of this.#exchanges) {
      const list = tracked[ex];
      if (!list || list.length === 0) continue;
      this.#perps.set(ex, list);
      this.#waiting.get(ex)?.();
      this.#waiting.delete(ex);
      this.#match(ex);
    }
  }

  #match(ex: SpotExchangeId): void {
    const perps = this.#perps.get(ex);
    const listed = this.#listed.get(ex);
    if (!perps || !listed) return;
    const pairs = matchSpot(perps, listed, (s) => this.#coins.get(`${ex}:${s}`) ?? null);
    const names = (xs: readonly SpotInstrument[] | undefined) =>
      JSON.stringify(xs?.map((p) => [p.symbol, p.assetId]));
    const same = names(this.#pairs.get(ex)) === names(pairs);
    this.#pairs.set(ex, pairs);
    this.#changed = true;
    if (same) return;
    const symbols = pairs.map((p) => p.symbol);
    this.#state.setTracked(ex, symbols);
    this.#supervisor.setTracked(ex, symbols);
    this.#log.info({ exchange: ex, pairs: pairs.length, perpetuals: perps.length }, 'spot pairs matched');
    this.o.onPairs?.([...this.#pairs.values()].flat());
  }

  /** The same evaluated, freshness-checked values as for perpetuals, reduced to the six spot fields. */
  snapshots(now: number): SpotSnapshot[] {
    return this.#exchanges
      .filter((ex) => this.#state.tracked(ex).length > 0)
      .map((exchange) => ({
        exchange,
        ts: now,
        rows: this.#state.snapshot(exchange, now).rows.map((r) => ({
          symbol: r.symbol,
          fields: Object.fromEntries(SPOT_FIELDS.map((f) => [f, r.fields[f]])) as Record<
            SpotField,
            Field<number>
          >,
        })),
      }));
  }

  /** Called by the collector once a second. */
  async publish(now: number): Promise<void> {
    const { redis } = this.o;
    await writeSpotSnapshots(redis, this.snapshots(now));
    if (this.#pairs.size > 0 && (this.#changed || now - this.#writtenAt >= INSTRUMENTS_EVERY_MS)) {
      this.#changed = false;
      this.#writtenAt = now;
      await writeSpotInstruments(redis, { ts: now, instruments: Object.fromEntries(this.#pairs) });
    }
    // Bans: Bybit and OKX share theirs with the perpetuals, Binance spot has its own.
    for (const h of this.#supervisor.health()) {
      const ex = h.exchange;
      const until = h.rest?.pausedUntil;
      if (!isSpotExchange(ex) || !until || until <= now || until === this.#pauses.get(ex)) continue;
      this.#pauses.set(ex, until);
      await writeRestPause(redis, restScope(ex, 'spot'), until);
    }
  }
}
