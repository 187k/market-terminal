/** The exchanges the platform integrates with. Order is the display order. */
export const EXCHANGE_IDS = [
  'bybit',
  'binance',
  'mexc',
  'hyperliquid',
  'bitget',
  'bingx',
  'gate',
  'okx',
] as const;

export type ExchangeId = (typeof EXCHANGE_IDS)[number];

export const EXCHANGE_NAMES: Readonly<Record<ExchangeId, string>> = {
  bybit: 'Bybit',
  binance: 'Binance',
  mexc: 'MEXC',
  hyperliquid: 'Hyperliquid',
  bitget: 'Bitget',
  bingx: 'BingX',
  gate: 'Gate',
  okx: 'OKX',
};

export function isExchangeId(value: string): value is ExchangeId {
  return (EXCHANGE_IDS as readonly string[]).includes(value);
}

/**
 * Exchanges whose open interest is not yet confirmed to count one side (Stage 7, task 0.5,
 * docs/stage-7-improvements.md). Their absolute OI is shown per exchange but never added to
 * other exchanges' OI; percentage changes of their own OI are unaffected.
 * BingX: unit confirmed as USDT notional [L], one side vs both sides unknown [?].
 * OKX: `oiCcy` is base units [D]; one side vs both sides not documented [?] (Stage 7, Phase 3).
 */
export const OI_SIDES_UNCONFIRMED: readonly ExchangeId[] = ['bingx', 'okx'];
