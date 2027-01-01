import type { ExchangeId, ProcessName, RestScope, ScannerId, SpotExchangeId } from '@mip/core';

/** Every Redis key and channel the processes share lives here, so they cannot drift apart. */
const PREFIX = 'mip';

export const KEYS = {
  processHeartbeat: (name: ProcessName) => `${PREFIX}:proc:${name}`,
  exchangeHealth: `${PREFIX}:health:exchanges`,
  session: (id: string) => `${PREFIX}:sess:${id}`,
  /** Evaluated live values of one exchange's tracked instruments (ExchangeMarketSnapshot). */
  market: (exchange: ExchangeId) => `${PREFIX}:market:${exchange}`,
  /** Tracked instruments of every exchange, plus their field capabilities. */
  instruments: `${PREFIX}:instruments`,
  /** Current instrument universe (UniverseInfo). */
  universe: `${PREFIX}:universe`,
  /** Time until which an exchange told us to stop sending REST requests (ban / rate limit). */
  restPause: (scope: RestScope) => `${PREFIX}:pause:${scope}`,
  /** Active and recently resolved signals of one scanner (published by the engine). */
  signals: (scanner: ScannerId) => `${PREFIX}:signals:${scanner}`,
  /** Status of every scanner (published by the engine). */
  scannerStatus: `${PREFIX}:scanners`,
  /** Redis Stream of public trade batches (collector → engine). */
  trades: `${PREFIX}:trades`,
  /** CoinGecko spot figures and global market stats for the home page (collector → api). */
  marketOverview: `${PREFIX}:overview`,
  /** USDC price in USDT from a public spot ticker (collector → engine; Stage 7, 2B). */
  quoteRate: `${PREFIX}:fx:usdc-usdt`,
  /** Account fee tiers fetched with read-only keys (collector → engine; Stage 7, 2C). */
  feeTiers: `${PREFIX}:fees`,
  /** The collector's per-instrument trade filter, USD (collector → engine, api; Stage 7, 2D). */
  tradeFilter: `${PREFIX}:trades:filter`,
  /** Fast moves of the last minute and who moved first (collector → engine; Stage 7, 4.4). */
  leadLagMoves: `${PREFIX}:leadlag:moves`,
  /** Live values of one exchange's spot pairs (collector → simulator, api; Stage 8, phase 5). */
  spotMarket: (exchange: SpotExchangeId) => `${PREFIX}:spot:market:${exchange}`,
  /** Spot pairs that are followed, with the perpetual each belongs to. */
  spotInstruments: `${PREFIX}:spot:instruments`,
  /** Value of every open virtual position, once a second (simulator → api; Stage 8, Live tab). */
  simLive: `${PREFIX}:sim:live`,
} as const;

export const CHANNELS = {
  connectionEvents: `${PREFIX}:events:connection`,
  /** Published by the API when scanner settings change; the engine reloads them. */
  settingsChanged: `${PREFIX}:events:settings`,
  /**
   * Published by the collector after it wrote exchange history into the per-minute snapshots
   * (OI backfill); the message is the exchange id. The engine reloads that exchange's history.
   */
  historyBackfilled: `${PREFIX}:events:history`,
  /** Published by the engine after it stored simulator triggers; the message is the newest id (Stage 8). */
  simTriggers: `${PREFIX}:events:sim-triggers`,
  /** Published by the API when the owner starts or stops a strategy variant; the message is its id. */
  simVariants: `${PREFIX}:events:sim-variants`,
} as const;
