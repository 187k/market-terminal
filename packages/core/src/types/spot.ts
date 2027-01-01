import type { Field } from './availability.js';
import { EXCHANGE_IDS, type ExchangeId } from './exchanges.js';
import type { InstrumentInfo, MarketField } from './market.js';

/**
 * Stage 8, phase 5: spot markets. They are kept apart from the perpetuals everywhere (own Redis keys, own
 * candle table, own state in the collector) and meet them only where a basis is computed.
 */
export const SPOT_EXCHANGE_IDS = ['bybit', 'binance', 'okx'] as const satisfies readonly ExchangeId[];
export type SpotExchangeId = (typeof SPOT_EXCHANGE_IDS)[number];

export const isSpotExchange = (ex: string): ex is SpotExchangeId =>
  (SPOT_EXCHANGE_IDS as readonly string[]).includes(ex);

/** Which market of an exchange an instrument belongs to. Bybit and Binance use one symbol for both. */
export type MarketKind = 'perp' | 'spot';

/**
 * Whose REST budget and bans a request counts against. Bybit and OKX serve both markets from one host;
 * Binance's spot API is another host with its own weight limit.
 */
export type RestScope = ExchangeId | 'binance-spot';
export const REST_SCOPES: readonly RestScope[] = [...EXCHANGE_IDS, 'binance-spot'];
export const restScope = (exchange: ExchangeId, market: MarketKind = 'perp'): RestScope =>
  market === 'spot' && exchange === 'binance' ? 'binance-spot' : exchange;

/** Live fields a spot pair has. Units as in MARKET_FIELDS: quote per base unit, sizes in base units. */
export const SPOT_FIELDS = [
  'last',
  'bid',
  'ask',
  'bidSize',
  'askSize',
  'turnover24h',
] as const satisfies readonly MarketField[];
export type SpotField = (typeof SPOT_FIELDS)[number];

/** A spot pair of a coin whose perpetual is tracked on the same exchange. */
export interface SpotInstrument extends InstrumentInfo {
  /** Universe id and ticker of the coin, taken from the perpetual. */
  assetId: string;
  assetSymbol: string;
  /** Symbol of the perpetual on the same exchange. */
  perp: string;
}

export interface SpotRow {
  symbol: string;
  fields: Record<SpotField, Field<number>>;
}

/** What the collector publishes for one exchange's spot pairs, once a second. */
export interface SpotSnapshot {
  exchange: SpotExchangeId;
  ts: number;
  rows: SpotRow[];
}

export interface StoredSpotInstruments {
  ts: number;
  instruments: Partial<Record<SpotExchangeId, SpotInstrument[]>>;
}

/** Base taker rates for spot, regular user without discounts (fee pages of 2027-01-01). */
export const DEFAULT_SPOT_TAKER_FEES: Readonly<Record<SpotExchangeId, number>> = {
  bybit: 0.001,
  binance: 0.001,
  /** Regular tier; OKX charges EEA accounts without a derivatives account 0.35 %. */
  okx: 0.001,
};
