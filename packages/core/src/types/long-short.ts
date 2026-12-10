import type { ExchangeId } from './exchanges.js';

/**
 * Long/short ratios the exchanges publish (Stage 7, Phase 3, task 3.5). `accounts`: share of all
 * accounts holding a net long; `top_accounts` / `top_positions`: the exchange's top traders by
 * account count or by position size.
 */
export const LONG_SHORT_KINDS = ['accounts', 'top_accounts', 'top_positions'] as const;
export type LongShortKind = (typeof LONG_SHORT_KINDS)[number];

export const LONG_SHORT_KIND_NAMES: Readonly<Record<LongShortKind, string>> = {
  accounts: 'all accounts',
  top_accounts: 'top traders (accounts)',
  top_positions: 'top traders (positions)',
};

/**
 * Which ratios each exchange publishes over documented public REST [D]. Bitget is left out: its
 * documentation could not be read when this was built, so what its two ratio endpoints measure is
 * unverified [?]. MEXC, BingX and Hyperliquid publish none.
 */
export const LONG_SHORT_SOURCES: Readonly<Partial<Record<ExchangeId, readonly LongShortKind[]>>> = {
  binance: ['accounts', 'top_accounts', 'top_positions'],
  bybit: ['accounts'],
  gate: ['accounts', 'top_accounts', 'top_positions'],
  okx: ['accounts', 'top_accounts', 'top_positions'],
};
