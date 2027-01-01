// Chart: TradingView Lightweight Charts™, Copyright (c) 2026 TradingView, Inc., Apache License 2.0.
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  LineSeries,
  LineStyle,
  type IChartApi,
  type ISeriesApi,
} from 'lightweight-charts';
import type { Candle, CandleInterval, SimLivePosition, TerminalLiveResponse } from '@mip/core/types';
import { api } from '../api';
import { toChartTime } from '../components/CandleChart';
import { formatSignedPct, priceDecimals } from '../format';
import { RealtimeContext, useTopic } from '../hooks';
import { marketName } from '../signalView';
import { candleInterval, gapSeries, isPair } from './position';

type Leg = SimLivePosition['legs'][number];
const LONG = '#a8c7ff';
const SHORT = '#d8a0ff';
const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** The spot chart has no live stream: its newest candles are read again this often. */
const SPOT_REFRESH_MS = 60_000;

/** Candles of one leg per asset unit: the exchange's own history plus its live tail. */
function useLeg(leg: Leg | undefined, interval: CandleInterval) {
  const [history, setHistory] = useState<Candle[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { exchange, symbol, market } = leg ?? {};
  const spot = market === 'spot';
  const rt = useContext(RealtimeContext);
  useEffect(() => {
    if (!exchange || !symbol) return;
    let current = true;
    setHistory(null);
    const read = () =>
      api.candles(exchange, symbol, interval, undefined, market).then(
        (r) => current && (setHistory(r.candles), setError(null)),
        (e: Error) => current && setError(e.message),
      );
    void read();
    const timer = spot ? setInterval(() => void read(), SPOT_REFRESH_MS) : undefined;
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [exchange, symbol, market, spot, interval]);
  const load = useCallback(
    () => (exchange && symbol && !spot ? api.terminal(exchange, symbol, interval) : Promise.resolve(null)),
    [exchange, symbol, spot, interval],
  );
  const topic =
    exchange && symbol && rt && !spot ? (`terminal:${exchange}:${symbol}:${interval}` as const) : null;
  const live = useTopic<TerminalLiveResponse | null>(topic, load, 5_000, () => undefined);
  return { history, tail: live.data?.candles ?? null, error };
}

/**
 * The position on its exchange: candles with the signal, the entry, the stop and the target. A pair
 * shows both prices and, below, the gap between them.
 */
export function PositionChart({ p }: { p: SimLivePosition }) {
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<{
    candles?: ISeriesApi<'Candlestick'>;
    lines?: [ISeriesApi<'Line'>, ISeriesApi<'Line'>, ISeriesApi<'Line'>];
  }>({});
  const pair = isPair(p);
  const interval = candleInterval(p);
  const first = pair ? p.legs.find((l) => l.side === 1)! : p.legs[0]!;
  const second = pair ? p.legs.find((l) => l.side === -1)! : undefined;
  const a = useLeg(first, interval);
  const b = useLeg(second, interval);
  const [gap, setGap] = useState<number | null>(null);
  const { id, entry, stop, target, decidedAt, openedAt } = p;
  const long = p.legs[0]!.side === 1;

  useEffect(() => {
    if (!box.current) return;
    const text = css('--muted');
    const c = createChart(box.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: text, fontSize: 10 },
      grid: {
        vertLines: { visible: false },
        horzLines: { color: 'rgba(150, 180, 230, 0.08)' },
      },
      rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false },
      handleScale: { axisPressedMouseMove: false },
    });
    chart.current = c;
    const decimals = priceDecimals(null, entry);
    const priceFormat = { type: 'price' as const, precision: decimals, minMove: 10 ** -decimals };
    if (pair) {
      const line = (color: string, pane: number, format: object) =>
        c.addSeries(LineSeries, { color, lineWidth: 2, priceLineVisible: false, ...format }, pane);
      series.current = {
        lines: [
          line(LONG, 0, { priceFormat }),
          line(SHORT, 0, { priceFormat }),
          line('#cfd9ea', 1, { priceFormat: { type: 'price', precision: 3, minMove: 0.001 } }),
        ],
      };
      createSeriesMarkers(series.current.lines![0], [
        {
          time: toChartTime(openedAt),
          position: 'aboveBar',
          shape: 'arrowDown',
          color: '#e2ecff',
          text: 'entry',
        },
      ]);
      c.panes()[1]?.setStretchFactor(0.4);
    } else {
      const [up, down] = [css('--pos'), css('--neg')];
      const s = c.addSeries(CandlestickSeries, {
        upColor: up,
        downColor: down,
        wickUpColor: up,
        wickDownColor: down,
        borderVisible: false,
        priceFormat,
        // The levels must be on screen even when the price is far from them.
        autoscaleInfoProvider: (
          original: () => { priceRange: { minValue: number; maxValue: number } } | null,
        ) => {
          const r = original();
          if (!r) return r;
          const levels = [entry, stop, target].filter((v) => v !== null);
          return {
            priceRange: {
              minValue: Math.min(r.priceRange.minValue, ...levels),
              maxValue: Math.max(r.priceRange.maxValue, ...levels),
            },
          };
        },
      });
      series.current = { candles: s };
      const level = (price: number | null, title: string, color: string) =>
        price !== null &&
        s.createPriceLine({
          price,
          title,
          color,
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
        });
      level(entry, 'entry', '#a8b4c8');
      level(stop, 'stop', down);
      level(target, 'target', up);
      createSeriesMarkers(s, [
        {
          time: toChartTime(decidedAt),
          position: 'aboveBar',
          shape: 'circle',
          color: '#a8c7ff',
          text: 'signal',
        },
        {
          time: toChartTime(openedAt),
          position: long ? 'belowBar' : 'aboveBar',
          shape: long ? 'arrowUp' : 'arrowDown',
          color: '#e2ecff',
          text: 'entry',
        },
      ]);
    }
    return () => {
      c.remove();
      chart.current = null;
      series.current = {};
    };
  }, [id, pair, entry, stop, target, decidedAt, openedAt, long]);

  // History once, then only the live tail: both go through the same path, newest values win.
  const fitted = useRef<string | null>(null);
  useEffect(() => {
    const merge = (x: typeof a, leg: Leg) => {
      const byTime = new Map<number, Candle>();
      for (const c of [...(x.history ?? []), ...(x.history ? (x.tail ?? []) : [])]) byTime.set(c.openTime, c);
      const m = leg.multiplier;
      return [...byTime.values()]
        .sort((u, v) => u.openTime - v.openTime)
        .map((c) => ({
          openTime: c.openTime,
          open: c.open / m,
          high: c.high / m,
          low: c.low / m,
          close: c.close / m,
        }));
    };
    if (!chart.current || !a.history || (second && !b.history)) return;
    const bars = merge(a, first);
    if (second && series.current.lines) {
      const others = merge(b, second);
      const line = (xs: typeof bars) => xs.map((c) => ({ time: toChartTime(c.openTime), value: c.close }));
      const gaps = gapSeries(bars, others);
      series.current.lines[0].setData(line(bars));
      series.current.lines[1].setData(line(others));
      series.current.lines[2].setData(gaps.map((g) => ({ time: toChartTime(g.at), value: g.pct })));
      setGap(gaps.at(-1)?.pct ?? null);
    } else series.current.candles?.setData(bars.map((c) => ({ ...c, time: toChartTime(c.openTime) })));
    if (fitted.current !== id && bars.length > 0) {
      fitted.current = id;
      const from = bars.findIndex((c) => c.openTime >= decidedAt);
      const shown = Math.max(60, (from < 0 ? 0 : bars.length - from) + 30);
      chart.current.timeScale().setVisibleLogicalRange({ from: bars.length - shown, to: bars.length + 4 });
    }
  }, [a, b, first, second, id, decidedAt]);

  const error = a.error ?? b.error;
  return (
    <figure className="live-chart">
      <div ref={box} className={pair ? 'is-pair' : ''} />
      {error ? (
        <figcaption className="warn">Candles could not be loaded: {error}</figcaption>
      ) : !a.history || (second && !b.history) ? (
        <figcaption className="live-note">Loading candles…</figcaption>
      ) : second ? (
        <figcaption className="live-note">
          <i style={{ background: LONG }} /> long {marketName(first)} <i style={{ background: SHORT }} />{' '}
          short {marketName(second)} · below: gap{gap === null ? '' : ` ${formatSignedPct(gap, 3)}`},{' '}
          {interval}
          {p.legs.some((l) => l.exchange === 'hyperliquid') && ' · Hyperliquid in USDC'}
        </figcaption>
      ) : (
        <figcaption className="live-note">
          {marketName(first)}, {interval} candles of the last price
        </figcaption>
      )}
    </figure>
  );
}
