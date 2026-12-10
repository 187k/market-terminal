// Test helper (not a test file): builds a MarketView from plain field values.
import {
  available,
  MARKET_FIELDS,
  unavailable,
  type ExchangeId,
  type ExchangeMarketSnapshot,
  type Field,
  type InstrumentInfo,
  type MarketField,
  type UniverseInfo,
} from '@mip/core';
import type { HistoryPoint } from '../history.js';
import { buildView, type MarketView } from '../view.js';

export interface TestLeg {
  exchange: ExchangeId;
  symbol: string;
  asset?: string;
  quote?: string;
  multiplier?: number;
  contractSize?: number;
  values: Partial<Record<MarketField, number>>;
}

export function fieldsOf(
  values: Partial<Record<MarketField, number>>,
  now: number,
): Record<MarketField, Field<number>> {
  return Object.fromEntries(
    MARKET_FIELDS.map((f) => [
      f,
      values[f] === undefined ? unavailable('not_received') : available(values[f]!, now),
    ]),
  ) as Record<MarketField, Field<number>>;
}

/** One or more assets (by `asset`, default BTC) with one instrument per leg. */
export function makeView(legs: TestLeg[], now: number, stale: ExchangeId[] = []): MarketView {
  const byEx = new Map<ExchangeId, TestLeg[]>();
  for (const l of legs) byEx.set(l.exchange, [...(byEx.get(l.exchange) ?? []), l]);
  const snapshots: ExchangeMarketSnapshot[] = [...byEx].map(([exchange, ls]) => ({
    exchange,
    ts: stale.includes(exchange) ? now - 60_000 : now,
    rows: ls.map((l) => ({ symbol: l.symbol, fields: fieldsOf(l.values, now) })),
  }));
  const assets = [...new Set(legs.map((l) => l.asset ?? 'BTC'))];
  const universe: UniverseInfo = {
    source: 'coingecko',
    builtAt: now,
    size: assets.length,
    problems: [],
    warnings: [],
    assets: assets.map((a, i) => ({
      id: a.toLowerCase(),
      symbol: a,
      name: a,
      rank: i + 1,
      marketCapRank: i + 1,
      marketCapUsd: 1,
      priceUsd: 1,
      instruments: legs
        .filter((l) => (l.asset ?? 'BTC') === a)
        .map((l) => ({ exchange: l.exchange, symbol: l.symbol })),
    })),
  };
  const instruments = {
    ts: now,
    capabilities: {},
    instruments: Object.fromEntries(
      [...byEx].map(([exchange, ls]) => [
        exchange,
        ls.map(
          (l) =>
            ({
              exchange,
              symbol: l.symbol,
              base: l.asset ?? 'BTC',
              asset: l.asset ?? 'BTC',
              quote: l.quote ?? 'USDT',
              multiplier: l.multiplier ?? 1,
              contractSize: l.contractSize ?? 1,
              url: `https://x/${exchange}/${l.symbol}`,
            }) as InstrumentInfo,
        ),
      ]),
    ),
  };
  return buildView(snapshots, instruments, universe, now);
}

/** A snapshot history from per-instrument points. */
export function historyOf(points: Record<string, Partial<HistoryPoint>[]>) {
  return {
    series: (exchange: string, symbol: string): HistoryPoint[] =>
      (points[`${exchange}:${symbol}`] ?? []).map((p) => ({
        ts: 0,
        mark: null,
        last: null,
        openInterest: null,
        fundingRate: null,
        fundingInterval: null,
        nextFundingTime: null,
        ...p,
      })),
  };
}
