import type { ExchangeCapabilities, ExchangeId, LiquidationFeedInfo, SpotExchangeId } from '@mip/core';
import type { ConnectorFactory } from './base/connector.js';
import { BINANCE_CAPABILITIES, BINANCE_LIQUIDATIONS, BinanceConnector } from './binance/index.js';
import { BINANCE_SPOT_CAPABILITIES, BinanceSpotConnector } from './binance/spot.js';
import { BINGX_CAPABILITIES, BINGX_LIQUIDATIONS, BingxConnector } from './bingx/index.js';
import { BITGET_CAPABILITIES, BITGET_LIQUIDATIONS, BitgetConnector } from './bitget/index.js';
import { BYBIT_CAPABILITIES, BYBIT_LIQUIDATIONS, BybitConnector } from './bybit/index.js';
import { BYBIT_SPOT_CAPABILITIES, BybitSpotConnector } from './bybit/spot.js';
import { GATE_CAPABILITIES, GATE_LIQUIDATIONS, GateConnector } from './gate/index.js';
import {
  HYPERLIQUID_CAPABILITIES,
  HYPERLIQUID_LIQUIDATIONS,
  HyperliquidConnector,
} from './hyperliquid/index.js';
import { MEXC_CAPABILITIES, MEXC_LIQUIDATIONS, MexcConnector } from './mexc/index.js';
import { OKX_CAPABILITIES, OKX_LIQUIDATIONS, OkxConnector } from './okx/index.js';
import { OKX_SPOT_CAPABILITIES, OkxSpotConnector } from './okx/spot.js';

/** Concrete connectors. Adding an exchange = one folder + one entry in each map. */
export const CONNECTOR_FACTORIES: Partial<Record<ExchangeId, ConnectorFactory>> = {
  bybit: (ctx) => new BybitConnector(ctx),
  binance: (ctx) => new BinanceConnector(ctx),
  mexc: (ctx) => new MexcConnector(ctx, ctx.endpoints),
  hyperliquid: (ctx) => new HyperliquidConnector(ctx),
  bitget: (ctx) => new BitgetConnector(ctx),
  bingx: (ctx) => new BingxConnector(ctx),
  gate: (ctx) => new GateConnector(ctx),
  okx: (ctx) => new OkxConnector(ctx),
};

/** Which fields each exchange provides and how (static per connector). */
export const CONNECTOR_CAPABILITIES: Partial<Record<ExchangeId, ExchangeCapabilities>> = {
  bybit: BYBIT_CAPABILITIES,
  binance: BINANCE_CAPABILITIES,
  mexc: MEXC_CAPABILITIES,
  hyperliquid: HYPERLIQUID_CAPABILITIES,
  bitget: BITGET_CAPABILITIES,
  bingx: BINGX_CAPABILITIES,
  gate: GATE_CAPABILITIES,
  okx: OKX_CAPABILITIES,
};

/** Whether and how each exchange publishes liquidations (shown on the Liquidations page). */
export const LIQUIDATION_FEEDS: Readonly<Record<ExchangeId, LiquidationFeedInfo>> = {
  bybit: BYBIT_LIQUIDATIONS,
  binance: BINANCE_LIQUIDATIONS,
  mexc: MEXC_LIQUIDATIONS,
  hyperliquid: HYPERLIQUID_LIQUIDATIONS,
  bitget: BITGET_LIQUIDATIONS,
  bingx: BINGX_LIQUIDATIONS,
  gate: GATE_LIQUIDATIONS,
  okx: OKX_LIQUIDATIONS,
};

/** Spot pairs (Stage 8, phase 5): separate connectors, never mixed with the perpetuals above. */
export const SPOT_CONNECTOR_FACTORIES: Readonly<Record<SpotExchangeId, ConnectorFactory>> = {
  bybit: (ctx) => new BybitSpotConnector(ctx),
  binance: (ctx) => new BinanceSpotConnector(ctx),
  okx: (ctx) => new OkxSpotConnector(ctx),
};

export const SPOT_CAPABILITIES: Readonly<Record<SpotExchangeId, ExchangeCapabilities>> = {
  bybit: BYBIT_SPOT_CAPABILITIES,
  binance: BINANCE_SPOT_CAPABILITIES,
  okx: OKX_SPOT_CAPABILITIES,
};
