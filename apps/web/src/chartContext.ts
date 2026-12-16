import { useEffect, useRef, useState } from 'react';
import {
  CANDLE_INTERVAL_MS,
  TERMINAL_CONTEXT_MAX_BUCKETS,
  type CandleInterval,
  type ExchangeId,
  type TerminalContextResponse,
  type TerminalLiquidationBucket,
  type TerminalScope,
  type TerminalSignalMarker,
} from '@mip/core/types';
import { api, ApiError } from './api';

/** One candle's stored values (see `TerminalPanels`). */
export interface PanelRow {
  openInterest: number | null;
  oiCount: number;
  oiChange: number | null;
  cvdDelta: number | null;
  flowCoverage: number;
  funding: number | null;
  fundingIntervalHours: number | null;
  longShare: number | null;
  topLongShare: number | null;
}

export interface ChartContext {
  /** Bumps whenever the data below changes. */
  version: number;
  panels: Map<number, PanelRow>;
  liquidations: Map<number, TerminalLiquidationBucket>;
  signals: Map<string, TerminalSignalMarker>;
  /** From the newest response. */
  latest:
    | (Pick<
        TerminalContextResponse,
        'sizeUnit' | 'notes' | 'exchanges' | 'liquidationExchanges' | 'scope'
      > & {
        panels: Pick<
          TerminalContextResponse['panels'],
          'oiKeys' | 'oiExcludedKeys' | 'flowKeys' | 'fundingKeys' | 'longShortKeys'
        >;
      })
    | null;
  error: string | null;
}

/** Stored values change once a minute; signals and liquidations within seconds. */
const TAIL_REFRESH_MS = 30_000;
const TAIL_BUCKETS = 60;

const empty = (): ChartContext => ({
  version: 0,
  panels: new Map(),
  liquidations: new Map(),
  signals: new Map(),
  latest: null,
  error: null,
});

/**
 * Loads the chart's markers and data panels for the candles on screen: everything between the
 * oldest loaded candle and the forming one, in requests of at most the server's limit, plus a
 * refresh of the newest candles every 30 s. Only runs while `enabled`.
 */
export function useChartContext(
  exchange: ExchangeId,
  symbol: string,
  interval: CandleInterval,
  scope: TerminalScope,
  /** Open times of the oldest and newest loaded candle; null before the chart has candles. */
  range: { first: number; last: number } | null,
  enabled: boolean,
  onUnauthorized: () => void,
): ChartContext {
  const [ctx, setCtx] = useState<ChartContext>(empty);
  const store = useRef<ChartContext>(empty());
  const covered = useRef<{ from: number; to: number } | null>(null);
  const generation = useRef(0);
  const key = `${exchange}:${symbol}:${interval}:${scope}`;
  const intervalMs = CANDLE_INTERVAL_MS[interval];

  useEffect(() => {
    generation.current++;
    store.current = empty();
    covered.current = null;
    setCtx(store.current);
  }, [key]);

  const merge = (res: TerminalContextResponse, gen: number) => {
    if (gen !== generation.current) return;
    const s = store.current;
    const p = res.panels;
    p.times.forEach((t, i) =>
      s.panels.set(t, {
        openInterest: p.openInterest[i] ?? null,
        oiCount: p.oiCount[i] ?? 0,
        oiChange: p.oiChange[i] ?? null,
        cvdDelta: p.cvdDelta[i] ?? null,
        flowCoverage: p.flowCoverage[i] ?? 0,
        funding: p.funding[i] ?? null,
        fundingIntervalHours: p.fundingIntervalHours[i] ?? null,
        longShare: p.longShare[i] ?? null,
        topLongShare: p.topLongShare[i] ?? null,
      }),
    );
    // A refreshed range replaces its buckets, so the newest totals win.
    for (const t of [...s.liquidations.keys()]) if (t >= res.from && t < res.to) s.liquidations.delete(t);
    for (const b of res.liquidations) s.liquidations.set(b.t, b);
    for (const sig of res.signals) s.signals.set(sig.id, sig);
    store.current = {
      ...s,
      version: s.version + 1,
      latest: {
        sizeUnit: res.sizeUnit,
        notes: res.notes,
        exchanges: res.exchanges,
        liquidationExchanges: res.liquidationExchanges,
        scope: res.scope,
        panels: {
          oiKeys: p.oiKeys,
          oiExcludedKeys: p.oiExcludedKeys,
          flowKeys: p.flowKeys,
          fundingKeys: p.fundingKeys,
          longShortKeys: p.longShortKeys,
        },
      },
      error: null,
    };
    setCtx(store.current);
  };

  const fail = (err: unknown, gen: number) => {
    if (gen !== generation.current) return;
    if (err instanceof ApiError && err.status === 401) return onUnauthorized();
    store.current = { ...store.current, error: err instanceof Error ? err.message : String(err) };
    setCtx(store.current);
  };

  const fetchRange = (from: number, to: number, origin: number, gen: number) => {
    const chunk = TERMINAL_CONTEXT_MAX_BUCKETS * intervalMs;
    const jobs: Promise<void>[] = [];
    for (let a = from; a < to; a += chunk) {
      const b = Math.min(to, a + chunk);
      jobs.push(
        api.terminalContext(exchange, symbol, interval, scope, a, b, origin).then(
          (res) => merge(res, gen),
          (err: unknown) => fail(err, gen),
        ),
      );
    }
    return Promise.all(jobs);
  };

  // Load what the loaded candles cover and is not loaded yet.
  const first = range?.first ?? null;
  const last = range?.last ?? null;
  useEffect(() => {
    if (!enabled || first === null || last === null) return;
    const gen = generation.current;
    const to = last + intervalMs;
    const c = covered.current;
    if (!c) {
      covered.current = { from: first, to };
      void fetchRange(first, to, first, gen);
      return;
    }
    if (first < c.from) {
      void fetchRange(first, c.from, first, gen);
      c.from = first;
    }
    if (to > c.to) {
      void fetchRange(c.to, to, first, gen);
      c.to = to;
    }
    // fetchRange only reads refs and props captured for this key.
  }, [enabled, key, first, last]);

  // Refresh the newest candles: open interest and flow are written once a minute.
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => {
      const c = covered.current;
      if (!c || document.hidden) return;
      const from = Math.max(c.from, c.to - TAIL_BUCKETS * intervalMs);
      void fetchRange(from, c.to, c.from, generation.current);
    }, TAIL_REFRESH_MS);
    return () => clearInterval(timer);
  }, [enabled, key]);

  return ctx;
}
