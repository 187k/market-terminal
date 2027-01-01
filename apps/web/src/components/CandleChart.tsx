// Charts: TradingView Lightweight Charts™, Copyright (c) 2026 TradingView, Inc.,
// licensed under the Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0).
// The chart keeps the library's attribution logo, which links to https://www.tradingview.com/.
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  PriceScaleMode,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type LogicalRange,
  type MouseEventParams,
  type SeriesMarker,
  type SeriesType,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { anchoredVwap, cumulativeSum, ema, rsi, sma } from '@mip/analytics';
import {
  CANDLE_INTERVALS,
  CANDLE_INTERVAL_MS,
  EXCHANGE_NAMES,
  type Candle,
  type CandleInterval,
  type ExchangeId,
  type TerminalSignalMarker,
} from '@mip/core/types';
import { api, ApiError } from '../api';
import { useChartContext, type ChartContext, type PanelRow } from '../chartContext';
import {
  describeLiquidations,
  describeSignal,
  SCANNER_SHORT,
  shownSignals,
  signalSide,
} from '../chartMarkers';
import {
  EMA_COLORS,
  PANEL_IDS,
  PANEL_LABELS,
  VOLUME_MA_COLOR,
  VWAP_COLOR,
  type ChartSettings,
  type PanelId,
} from '../chartSettings';
import { formatCompact, formatFixed, formatSize, formatUsdCompact } from '../format';
import { IndicatorMenu, PanelMenu } from './ChartMenus';

/** Bars shown when a chart opens; more load as the user scrolls left. */
const INITIAL_VISIBLE = 140;
/** Load the next older page when fewer than this many bars are left of the visible range. */
const LOAD_MORE_AT = 20;
/** Extra height per pane under the price, px. */
const PANE_HEIGHT = 110;
/** Pages loaded at most to reach a focused time (a signal opened from a notification). */
const FOCUS_MAX_PAGES = 12;
/** The collector polls long/short ratios every 5 minutes. */
const LONG_SHORT_PERIOD_MS = 5 * 60_000;

/**
 * The chart library draws times as UTC. Shifting every timestamp by the browser's UTC offset
 * makes the axis read in local time. The offset is fixed for the page view: a per-bar offset
 * would create duplicate times when daylight saving ends, which the library rejects.
 */
const TZ_SHIFT_S = -new Date().getTimezoneOffset() * 60;
export const toChartTime = (ms: number) => (Math.floor(ms / 1000) + TZ_SHIFT_S) as UTCTimestamp;
const fromChartTime = (t: number) => (t - TZ_SHIFT_S) * 1000;
const UTC_LABEL = (() => {
  const h = TZ_SHIFT_S / 3600;
  return `UTC${h >= 0 ? '+' : '−'}${Math.abs(h)}`;
})();

const INTERVAL_LABELS: Record<CandleInterval, string> = {
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '30m': '30m',
  '1h': '1h',
  '4h': '4h',
  '1d': '1D',
  '1w': '1W',
};

const cssVar = (name: string, fallback: string) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

/** Hex colour with alpha, for volume bars under the candles. */
const alpha = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1]!, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
};

interface Theme {
  pos: string;
  neg: string;
  text: string;
  muted: string;
  border: string;
  info: string;
  warn: string;
}

const candleBar = (c: Candle) => ({
  time: toChartTime(c.openTime),
  open: c.open,
  high: c.high,
  low: c.low,
  close: c.close,
});
const volumeBar = (c: Candle, t: Theme) => ({
  time: toChartTime(c.openTime),
  value: c.volume,
  color: alpha(c.close >= c.open ? t.pos : t.neg, 0.45),
});

/** Merges `incoming` into `bars` by open time (both oldest first); incoming wins on equal times. */
function mergeBars(bars: Candle[], incoming: readonly Candle[]): Candle[] {
  const byTime = new Map(bars.map((c) => [c.openTime, c]));
  for (const c of incoming) byTime.set(c.openTime, c);
  return [...byTime.values()].sort((a, b) => a.openTime - b.openTime);
}

export interface PriceLineSpec {
  key: string;
  label: string;
  price: number | null;
}

/** A pane under the price: RSI or one of the stored-data panels. */
type PaneId = 'rsi' | PanelId;

const VWAP_PERIOD_MS = { day: 86_400_000, week: 7 * 86_400_000, month: 28 * 86_400_000 } as const;
const pct = (v: number, d = 2) => `${v.toFixed(d)}%`;
const signed = (v: number, f: (x: number) => string) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${f(Math.abs(v))}`;

/** Indicator values per candle, computed from the loaded candles. */
interface Computed {
  times: number[];
  ema: (Float64Array | null)[];
  vwap: Float64Array | null;
  rsi: Float64Array | null;
  volumeMa: Float64Array | null;
  /** Running CVD over the loaded candles (starts at the oldest one with stored flow). */
  cvd: Float64Array;
  index: Map<number, number>;
}

/**
 * Candlestick chart of one instrument with volume, indicators, bot-signal and liquidation
 * markers, data panes (RSI, open interest, CVD, funding, long/short), a crosshair legend, a
 * local-time axis and infinite scroll into the past. History comes from the exchange (through
 * the API); the newest candles arrive with the terminal's live payload and are merged in place.
 */
export function CandleChart({
  exchange,
  symbol,
  interval,
  decimals,
  minMove,
  live,
  lines,
  alertLines,
  volumeUnit,
  settings,
  onSettings,
  focus,
  onInterval,
  onUnauthorized,
}: {
  exchange: ExchangeId;
  symbol: string;
  interval: CandleInterval;
  /** Price decimals, and the smallest price step (tick size, or 10^-decimals if unknown). */
  decimals: number;
  minMove: number;
  /** Newest candles from the live payload (already checked to belong to this instrument). */
  live: readonly Candle[];
  /** Horizontal reference lines such as mark and index price (with show / hide chips). */
  lines: PriceLineSpec[];
  /** The user's price alerts on this instrument (always drawn). */
  alertLines: PriceLineSpec[];
  volumeUnit: string;
  settings: ChartSettings;
  onSettings: (s: ChartSettings) => void;
  /** Scroll to this time once (for example a signal opened from a notification). */
  focus: { time: number; signalId: string | null } | null;
  onInterval: (interval: CandleInterval) => void;
  onUnauthorized: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const candles = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volume = useRef<ISeriesApi<'Histogram'> | null>(null);
  const volumeMa = useRef<ISeriesApi<'Line'> | null>(null);
  const emaSeries = useRef<ISeriesApi<'Line'>[]>([]);
  const vwapSeries = useRef<ISeriesApi<'Line'> | null>(null);
  const markers = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const panes = useRef(new Map<PaneId, ISeriesApi<SeriesType>[]>());
  const theme = useRef<Theme | null>(null);
  const priceLines = useRef(new Map<string, IPriceLine>());
  const alertPriceLines = useRef(new Map<string, IPriceLine>());
  const bars = useRef<Candle[]>([]);
  const pendingLive = useRef<readonly Candle[]>([]);
  // Increments on every instrument / interval change so late responses are dropped.
  const generation = useRef(0);
  const older = useRef<{ loading: boolean; exhausted: boolean }>({ loading: false, exhausted: false });
  const loadOlderRef = useRef<() => void>(() => undefined);
  const focusDone = useRef<string | null>(null);
  const focusPages = useRef(0);
  /** Signals behind each signal marker, for the hover description. */
  const signalGroups = useRef(new Map<string, TerminalSignalMarker[]>());

  const [state, setState] = useState<{ status: 'loading' | 'ready' | 'error'; message?: string }>({
    status: 'loading',
  });
  const [barsVersion, setBarsVersion] = useState(0);
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoverMarker, setHoverMarker] = useState<string | null>(null);
  const [visibleLines, setVisibleLines] = useState<Record<string, boolean>>({});
  const [logScale, setLogScale] = useState(false);
  const [olderNote, setOlderNote] = useState<string | null>(null);
  const [paneTops, setPaneTops] = useState<number[]>([]);

  const intervalMs = CANDLE_INTERVAL_MS[interval];
  const paneIds: PaneId[] = useMemo(
    () => [...(settings.rsi.on ? (['rsi'] as const) : []), ...PANEL_IDS.filter((p) => settings.panels[p])],
    [settings.rsi.on, settings.panels],
  );
  const paneKey = paneIds.join(',');
  const needContext =
    settings.signals !== 'off' || settings.liquidations.on || PANEL_IDS.some((p) => settings.panels[p]);
  const range = useMemo(() => {
    const first = bars.current[0];
    const last = bars.current.at(-1);
    return first && last ? { first: first.openTime, last: last.openTime } : null;
    // barsVersion marks every change of the bars ref.
  }, [barsVersion]);
  const ctx = useChartContext(exchange, symbol, interval, settings.scope, range, needContext, onUnauthorized);

  // Create the chart once.
  useEffect(() => {
    if (!box.current) return;
    const t: Theme = {
      pos: cssVar('--pos', '#16c784'),
      neg: cssVar('--neg', '#ea3943'),
      text: cssVar('--text', '#d1d4dc'),
      muted: cssVar('--muted', '#848e9c'),
      border: cssVar('--border', '#232a35'),
      info: cssVar('--info', '#3b82f6'),
      warn: cssVar('--warn', '#f0b90b'),
    };
    theme.current = t;
    const c = createChart(box.current, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: 'transparent' },
        textColor: t.muted,
        fontSize: 11,
        fontFamily: getComputedStyle(document.body).fontFamily,
        // Fixed pane sizes keep the HTML pane legends in place.
        panes: { separatorColor: t.border, separatorHoverColor: alpha(t.muted, 0.3), enableResize: false },
      },
      grid: {
        vertLines: { color: alpha(t.border, 0.6) },
        horzLines: { color: alpha(t.border, 0.6) },
      },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: t.border, scaleMargins: { top: 0.08, bottom: 0.22 } },
      timeScale: { borderColor: t.border, timeVisible: true, secondsVisible: false, rightOffset: 6 },
      localization: { locale: 'en-US' },
    });
    const cs = c.addSeries(CandlestickSeries, {
      upColor: t.pos,
      downColor: t.neg,
      borderUpColor: t.pos,
      borderDownColor: t.neg,
      wickUpColor: t.pos,
      wickDownColor: t.neg,
    });
    const vs = c.addSeries(HistogramSeries, {
      priceScaleId: 'volume',
      priceFormat: { type: 'volume' },
      lastValueVisible: false,
      priceLineVisible: false,
    });
    c.priceScale('volume').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    const overlay = {
      lineWidth: 1 as const,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    };
    const vma = c.addSeries(LineSeries, {
      ...overlay,
      priceScaleId: 'volume',
      color: VOLUME_MA_COLOR,
      visible: false,
    });
    emaSeries.current = EMA_COLORS.map((color) =>
      c.addSeries(LineSeries, { ...overlay, color, visible: false }),
    );
    vwapSeries.current = c.addSeries(LineSeries, {
      ...overlay,
      color: VWAP_COLOR,
      lineStyle: LineStyle.Solid,
      visible: false,
    });
    markers.current = createSeriesMarkers(cs, []);

    const onCrosshair = (p: MouseEventParams) => {
      setHoverMarker(typeof p.hoveredObjectId === 'string' ? p.hoveredObjectId : null);
      setHoverTime(p.time === undefined ? null : fromChartTime(p.time as number));
    };
    const onRange = (r: LogicalRange | null) => {
      if (r && r.from < LOAD_MORE_AT) loadOlderRef.current();
    };
    c.subscribeCrosshairMove(onCrosshair);
    c.timeScale().subscribeVisibleLogicalRangeChange(onRange);
    chart.current = c;
    candles.current = cs;
    volume.current = vs;
    volumeMa.current = vma;
    const lineMap = priceLines.current;
    const alertMap = alertPriceLines.current;
    const paneMap = panes.current;
    return () => {
      c.unsubscribeCrosshairMove(onCrosshair);
      c.timeScale().unsubscribeVisibleLogicalRangeChange(onRange);
      markers.current?.detach();
      c.remove();
      chart.current = null;
      candles.current = null;
      volume.current = null;
      volumeMa.current = null;
      vwapSeries.current = null;
      markers.current = null;
      emaSeries.current = [];
      lineMap.clear();
      alertMap.clear();
      paneMap.clear();
    };
  }, []);

  // Price precision follows the instrument's tick size.
  useEffect(() => {
    const priceFormat = { type: 'price' as const, precision: decimals, minMove };
    candles.current?.applyOptions({ priceFormat });
    for (const s of emaSeries.current) s.applyOptions({ priceFormat });
    vwapSeries.current?.applyOptions({ priceFormat });
  }, [decimals, minMove]);

  useEffect(() => {
    chart.current?.priceScale('right').applyOptions({
      mode: logScale ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal,
    });
  }, [logScale]);

  useEffect(() => {
    volume.current?.applyOptions({ visible: settings.volume.on });
    chart.current?.priceScale('right').applyOptions({
      scaleMargins: { top: 0.08, bottom: settings.volume.on || settings.volume.maOn ? 0.22 : 0.06 },
    });
  }, [settings.volume.on, settings.volume.maOn]);

  const setAll = (data: Candle[]) => {
    const t = theme.current;
    if (!t || !candles.current || !volume.current) return;
    bars.current = data;
    candles.current.setData(data.map(candleBar));
    volume.current.setData(data.map((c) => volumeBar(c, t)));
    setBarsVersion((v) => v + 1);
  };

  /** Applies the newest candles: updates the forming bar, appends new ones, finalises the previous. */
  const applyLive = (incoming: readonly Candle[]) => {
    const t = theme.current;
    if (!t || !candles.current || !volume.current || bars.current.length === 0) return;
    const current = bars.current;
    const firstTime = current[0]!.openTime;
    let changed = false;
    for (const c of incoming) {
      if (c.openTime < firstTime) continue;
      const lastTime = current.at(-1)!.openTime;
      const i = c.openTime > lastTime ? -1 : current.findIndex((b) => b.openTime === c.openTime);
      if (i === -1 && c.openTime < lastTime) continue; // a gap inside history: leave it to a reload
      const prev = i === -1 ? undefined : current[i];
      if (
        prev &&
        prev.open === c.open &&
        prev.high === c.high &&
        prev.low === c.low &&
        prev.close === c.close &&
        prev.volume === c.volume
      )
        continue;
      const historical = i !== -1 && i < current.length - 1;
      candles.current.update(candleBar(c), historical);
      volume.current.update(volumeBar(c, t), historical);
      if (i === -1) current.push(c);
      else current[i] = c;
      changed = true;
    }
    if (changed) setBarsVersion((v) => v + 1);
  };

  // Load history whenever the instrument or interval changes.
  useEffect(() => {
    const gen = ++generation.current;
    older.current = { loading: false, exhausted: false };
    pendingLive.current = [];
    focusPages.current = 0;
    setOlderNote(null);
    setHoverTime(null);
    setState({ status: 'loading' });
    setAll([]);
    api.candles(exchange, symbol, interval).then(
      (res) => {
        if (gen !== generation.current) return;
        const data = mergeBars(res.candles, pendingLive.current);
        setAll(data);
        const n = data.length;
        chart.current
          ?.timeScale()
          .setVisibleLogicalRange({ from: Math.max(0, n - INITIAL_VISIBLE), to: n + 5 });
        if (n === 0) older.current.exhausted = true;
        setState({ status: 'ready' });
      },
      (err: unknown) => {
        if (gen !== generation.current) return;
        if (err instanceof ApiError && err.status === 401) return onUnauthorized();
        setState({ status: 'error', message: err instanceof Error ? err.message : String(err) });
      },
    );
    // onUnauthorized is stable (DashboardPage), so it is not a dependency.
  }, [exchange, symbol, interval]);

  // Older pages on scroll.
  loadOlderRef.current = () => {
    const o = older.current;
    const first = bars.current[0];
    if (o.loading || o.exhausted || !first || state.status !== 'ready') return;
    o.loading = true;
    const gen = generation.current;
    api.candles(exchange, symbol, interval, first.openTime).then(
      (res) => {
        if (gen !== generation.current) return;
        o.loading = false;
        const fresh = res.candles.filter((c) => c.openTime < first.openTime);
        if (fresh.length === 0) {
          o.exhausted = true;
          setOlderNote('Start of the history the exchange provides.');
          return;
        }
        // Keep the view on the same candles while older ones are added on the left.
        const ts = chart.current?.timeScale();
        const visible = ts?.getVisibleLogicalRange();
        setAll(mergeBars(fresh, bars.current));
        if (ts && visible)
          ts.setVisibleLogicalRange({ from: visible.from + fresh.length, to: visible.to + fresh.length });
      },
      (err: unknown) => {
        if (gen !== generation.current) return;
        o.loading = false;
        o.exhausted = true; // do not retry on every scroll event; reopening the chart retries
        setOlderNote(
          `Older candles could not be loaded: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    );
  };

  // Live candles.
  useEffect(() => {
    if (state.status === 'ready') applyLive(live);
    else pendingLive.current = live;
    // applyLive only touches refs.
  }, [live, state.status]);

  // Mark / index lines.
  useEffect(() => {
    const series = candles.current;
    const t = theme.current;
    if (!series || !t) return;
    const map = priceLines.current;
    const colors: Record<string, string> = { mark: t.warn, index: t.info };
    for (const l of lines) {
      const shown = (visibleLines[l.key] ?? true) && l.price !== null;
      const existing = map.get(l.key);
      if (!shown) {
        if (existing) series.removePriceLine(existing);
        map.delete(l.key);
        continue;
      }
      const opts = {
        price: l.price!,
        color: colors[l.key] ?? t.muted,
        lineWidth: 1 as const,
        lineStyle: l.key === 'mark' ? LineStyle.Dashed : LineStyle.Dotted,
        axisLabelVisible: true,
        title: l.label,
      };
      if (existing) existing.applyOptions(opts);
      else map.set(l.key, series.createPriceLine(opts));
    }
  }, [lines, visibleLines]);

  // Price alerts.
  useEffect(() => {
    const series = candles.current;
    if (!series) return;
    const map = alertPriceLines.current;
    const keep = new Set(alertLines.filter((l) => l.price !== null).map((l) => l.key));
    for (const [k, line] of map)
      if (!keep.has(k)) {
        series.removePriceLine(line);
        map.delete(k);
      }
    for (const l of alertLines) {
      if (l.price === null) continue;
      const opts = {
        price: l.price,
        color: '#c084fc',
        lineWidth: 1 as const,
        lineStyle: LineStyle.LargeDashed,
        axisLabelVisible: true,
        title: l.label,
      };
      const existing = map.get(l.key);
      if (existing) existing.applyOptions(opts);
      else map.set(l.key, series.createPriceLine(opts));
    }
  }, [alertLines]);

  // Indicators from the loaded candles.
  const computed: Computed = useMemo(() => {
    const data = bars.current;
    const times = data.map((b) => b.openTime);
    const closes = data.map((b) => b.close);
    const index = new Map(times.map((t, i) => [t, i]));
    const vwapOk = settings.vwap.on && intervalMs < VWAP_PERIOD_MS[settings.vwap.anchor];
    const cvdValues = times.map((t) => ctx.panels.get(t)?.cvdDelta ?? Number.NaN);
    return {
      times,
      index,
      ema: settings.ema.map((e) => (e.on ? ema(closes, e.period) : null)),
      vwap: vwapOk ? anchoredVwap(data, settings.vwap.anchor) : null,
      rsi: settings.rsi.on ? rsi(closes, settings.rsi.period) : null,
      volumeMa: settings.volume.maOn
        ? sma(
            data.map((b) => b.volume),
            settings.volume.maPeriod,
          )
        : null,
      cvd: cumulativeSum(cvdValues),
    };
  }, [barsVersion, settings.ema, settings.vwap, settings.rsi, settings.volume, intervalMs, ctx.version]);

  // Overlay indicators on the price.
  useEffect(() => {
    const line = (values: Float64Array | null) =>
      values
        ? withGaps(
            computed.times.map((t, i) => lineItem(t, values[i]!)),
            intervalMs,
          )
        : [];
    emaSeries.current.forEach((s, i) => {
      const v = computed.ema[i] ?? null;
      s.applyOptions({ visible: v !== null });
      s.setData(line(v));
    });
    vwapSeries.current?.applyOptions({ visible: computed.vwap !== null });
    vwapSeries.current?.setData(line(computed.vwap));
    volumeMa.current?.applyOptions({ visible: computed.volumeMa !== null });
    volumeMa.current?.setData(line(computed.volumeMa));
  }, [computed, intervalMs]);

  // Panes under the price: rebuilt when the set of panes changes.
  useEffect(() => {
    const c = chart.current;
    const t = theme.current;
    if (!c || !t) return;
    for (const list of panes.current.values()) for (const s of list) c.removeSeries(s);
    panes.current.clear();
    const base = { lineWidth: 1 as const, priceLineVisible: false, lastValueVisible: true };
    paneIds.forEach((id, i) => {
      const pane = i + 1;
      const add = <T extends SeriesType>(s: ISeriesApi<T>) => s as unknown as ISeriesApi<SeriesType>;
      let list: ISeriesApi<SeriesType>[];
      if (id === 'rsi') {
        const s = c.addSeries(
          LineSeries,
          { ...base, color: '#b26bff', priceFormat: { type: 'price', precision: 1, minMove: 0.1 } },
          pane,
        );
        for (const level of [70, 30])
          s.createPriceLine({
            price: level,
            color: alpha(t.muted, 0.6),
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: false,
            title: '',
          });
        list = [add(s)];
      } else if (id === 'oi') {
        list = [
          add(c.addSeries(LineSeries, { ...base, color: t.info, priceFormat: { type: 'volume' } }, pane)),
        ];
      } else if (id === 'oiChange') {
        list = [add(c.addSeries(HistogramSeries, { ...base, priceFormat: { type: 'volume' } }, pane))];
      } else if (id === 'cvd') {
        list = [
          add(c.addSeries(LineSeries, { ...base, color: t.warn, priceFormat: { type: 'volume' } }, pane)),
        ];
      } else if (id === 'funding') {
        list = [
          add(
            c.addSeries(
              HistogramSeries,
              {
                ...base,
                priceFormat: { type: 'custom', minMove: 0.0001, formatter: (v: number) => pct(v, 4) },
              },
              pane,
            ),
          ),
        ];
      } else {
        const fmt = { type: 'custom' as const, minMove: 0.1, formatter: (v: number) => pct(v, 1) };
        const accounts = c.addSeries(LineSeries, { ...base, color: t.pos, priceFormat: fmt }, pane);
        accounts.createPriceLine({
          price: 50,
          color: alpha(t.muted, 0.6),
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: false,
          title: '',
        });
        const top = c.addSeries(
          LineSeries,
          { ...base, color: '#3bc9db', lineStyle: LineStyle.Dotted, priceFormat: fmt },
          pane,
        );
        list = [add(accounts), add(top)];
      }
      panes.current.set(id, list);
    });
    const all = c.panes();
    all[0]?.setStretchFactor(Math.max(2.5, paneIds.length * 0.9));
    for (let i = 1; i < all.length; i++) all[i]!.setStretchFactor(1);
  }, [paneKey]);

  // Pane data.
  useEffect(() => {
    const t = theme.current;
    if (!t) return;
    const rows = computed.times.map((time) => [time, ctx.panels.get(time)] as const);
    const partial = ctx.latest?.panels.oiKeys.length ?? 0;
    for (const [id, list] of panes.current) {
      const [s0, s1] = list;
      if (!s0) continue;
      if (id === 'rsi')
        s0.setData(
          computed.rsi
            ? withGaps(
                computed.times.map((time, i) => lineItem(time, computed.rsi![i]!)),
                intervalMs,
              )
            : [],
        );
      else if (id === 'oi')
        s0.setData(
          withGaps<LineItem>(
            rows.map(([time, r]) =>
              r?.openInterest === null || r?.openInterest === undefined
                ? { time: toChartTime(time) }
                : {
                    time: toChartTime(time),
                    value: r.openInterest,
                    ...(settings.scope === 'all' && r.oiCount < partial
                      ? { color: alpha(t.info, 0.35) }
                      : {}),
                  },
            ),
            intervalMs,
          ),
        );
      else if (id === 'oiChange')
        s0.setData(
          rows.map(([time, r]) =>
            r?.oiChange === null || r?.oiChange === undefined
              ? { time: toChartTime(time) }
              : {
                  time: toChartTime(time),
                  value: r.oiChange,
                  color: alpha(r.oiChange >= 0 ? t.pos : t.neg, 0.7),
                },
          ),
        );
      else if (id === 'cvd')
        s0.setData(
          withGaps<LineItem>(
            rows.map(([time, r], i) => {
              const v = computed.cvd[i]!;
              if (!Number.isFinite(v)) return { time: toChartTime(time) };
              return {
                time: toChartTime(time),
                value: v,
                ...((r?.flowCoverage ?? 0) < 0.9 ? { color: alpha(t.warn, 0.35) } : {}),
              };
            }),
            intervalMs,
          ),
        );
      else if (id === 'funding')
        s0.setData(
          rows.map(([time, r]) =>
            r?.funding === null || r?.funding === undefined
              ? { time: toChartTime(time) }
              : {
                  time: toChartTime(time),
                  value: r.funding,
                  color: alpha(r.funding >= 0 ? t.pos : t.neg, 0.7),
                },
          ),
        );
      else if (id === 'longShort') {
        const step = Math.max(intervalMs, LONG_SHORT_PERIOD_MS * 2);
        s0.setData(
          withGaps(
            rows.map(([time, r]) => lineItem(time, r?.longShare ?? Number.NaN)),
            step,
          ),
        );
        s1?.setData(
          withGaps(
            rows.map(([time, r]) => lineItem(time, r?.topLongShare ?? Number.NaN)),
            step,
          ),
        );
      }
    }
  }, [computed, ctx.version, paneKey, settings.scope, intervalMs]);

  // Markers: bot signals and reported liquidations.
  const signals = useMemo(
    () => shownSignals(ctx.signals.values(), settings.signals),
    [ctx.version, settings.signals],
  );
  useEffect(() => {
    const t = theme.current;
    const m = markers.current;
    if (!t || !m) return;
    const out: SeriesMarker<Time>[] = [];
    const first = computed.times[0];
    const last = computed.times.at(-1);
    if (first !== undefined && last !== undefined) {
      const origin = first;
      const bucket = (ms: number) => origin + Math.floor((ms - origin) / intervalMs) * intervalMs;
      // Signals of one scanner and side in the same candle share a marker ("WHALE ×5").
      const groups = new Map<
        string,
        { t: number; side: ReturnType<typeof signalSide>; list: typeof signals }
      >();
      for (const s of signals) {
        const b = bucket(s.firstSeenAt);
        if (!computed.index.has(b)) continue;
        const side = signalSide(s.direction);
        const k = `${b}:${s.scanner}:${side}`;
        const g = groups.get(k);
        if (g) g.list.push(s);
        else groups.set(k, { t: b, side, list: [s] });
      }
      for (const [k, g] of groups) {
        const head = g.list[0]!;
        const focused = g.list.some((s) => s.id === focus?.signalId);
        const high = g.list.some((s) => s.importance === 'high');
        out.push({
          id: `sig:${k}`,
          time: toChartTime(g.t),
          position: g.side === 'down' ? 'aboveBar' : 'belowBar',
          shape: g.side === 'up' ? 'arrowUp' : g.side === 'down' ? 'arrowDown' : 'circle',
          color: g.side === 'up' ? t.pos : g.side === 'down' ? t.neg : t.info,
          text: `${SCANNER_SHORT[head.scanner]}${g.list.length > 1 ? ` ×${g.list.length}` : ''}`,
          size: focused ? 2 : high ? 1.3 : 1,
        });
      }
      signalGroups.current = new Map([...groups].map(([k, g]) => [k, g.list]));
      if (settings.liquidations.on)
        for (const b of ctx.liquidations.values()) {
          if (!computed.index.has(b.t)) continue;
          const sides = [
            { usd: b.longUsd, side: 'long' as const },
            { usd: b.shortUsd, side: 'short' as const },
          ];
          for (const x of sides) {
            if (x.usd <= 0 || x.usd < settings.liquidations.minUsd) continue;
            out.push({
              id: `liq:${b.t}`,
              time: toChartTime(b.t),
              // Liquidated longs are forced sells (below the candle), shorts forced buys (above).
              position: x.side === 'long' ? 'belowBar' : 'aboveBar',
              shape: 'circle',
              color: alpha(x.side === 'long' ? t.neg : t.pos, 0.85),
              text: formatUsdCompact(x.usd),
              size: Math.min(
                2.5,
                0.6 + Math.log10(Math.max(1, x.usd / Math.max(1, settings.liquidations.minUsd))) * 0.8,
              ),
            });
          }
        }
    }
    out.sort((a, b) => (a.time as number) - (b.time as number));
    m.setMarkers(out);
  }, [computed, ctx.version, signals, settings.liquidations, focus, intervalMs]);

  // Scroll to a focused time once its candle is loaded (older pages are loaded to reach it).
  useEffect(() => {
    if (!focus || state.status !== 'ready') return;
    const key = `${exchange}:${symbol}:${interval}:${focus.time}`;
    if (focusDone.current === key) return;
    const first = bars.current[0];
    if (!first) return;
    if (focus.time < first.openTime) {
      if (older.current.exhausted || focusPages.current >= FOCUS_MAX_PAGES) {
        focusDone.current = key;
        setOlderNote('The focused time is older than the candles the exchange provides.');
        return;
      }
      if (!older.current.loading) {
        focusPages.current++;
        loadOlderRef.current();
      }
      return;
    }
    const i = bars.current.findIndex((b) => b.openTime + intervalMs > focus.time);
    if (i === -1) return;
    focusDone.current = key;
    const half = Math.floor(INITIAL_VISIBLE / 2);
    chart.current?.timeScale().setVisibleLogicalRange({ from: i - half, to: i + half });
  }, [focus, state.status, barsVersion, exchange, symbol, interval, intervalMs]);

  // Pane legends sit at the top of each pane.
  useEffect(() => {
    const c = chart.current;
    const el = box.current;
    if (!c || !el) return;
    const measure = () => {
      const top = el.getBoundingClientRect().top;
      setPaneTops(c.panes().map((p) => (p.getHTMLElement()?.getBoundingClientRect().top ?? top) - top));
    };
    const raf = requestAnimationFrame(measure);
    const ro = new ResizeObserver(() => requestAnimationFrame(measure));
    ro.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [paneKey]);

  const lastBar = bars.current.at(-1) ?? null;
  const shownTime = hoverTime ?? lastBar?.openTime ?? null;
  const shown = shownTime === null ? null : (bars.current[computed.index.get(shownTime) ?? -1] ?? null);
  const shownIndex = shownTime === null ? -1 : (computed.index.get(shownTime) ?? -1);
  const p = (v: number) => formatFixed(v, decimals);
  const vwapNote =
    settings.vwap.on && !computed.vwap ? `VWAP needs candles shorter than a ${settings.vwap.anchor}.` : null;
  const hoverDescription = describeHover(hoverMarker, ctx, signalGroups.current, exchange);

  return (
    <div className="chart-wrap">
      <div className="chart-toolbar">
        <div className="tabs" role="tablist" aria-label="Candle interval">
          {CANDLE_INTERVALS.map((iv) => (
            <button
              key={iv}
              type="button"
              role="tab"
              aria-selected={iv === interval}
              className={`tab ${iv === interval ? 'tab-active' : ''}`}
              onClick={() => onInterval(iv)}
            >
              {INTERVAL_LABELS[iv]}
            </button>
          ))}
        </div>
        <div className="chart-toggles">
          <IndicatorMenu settings={settings} onChange={onSettings} />
          <PanelMenu settings={settings} onChange={onSettings} />
          {lines.map((l) => (
            <label key={l.key} className={`chip ${(visibleLines[l.key] ?? true) ? 'chip-on' : ''}`}>
              <input
                type="checkbox"
                checked={visibleLines[l.key] ?? true}
                onChange={(e) => setVisibleLines({ ...visibleLines, [l.key]: e.target.checked })}
              />
              {l.label}
            </label>
          ))}
          <label className={`chip ${logScale ? 'chip-on' : ''}`} title="Logarithmic price scale">
            <input type="checkbox" checked={logScale} onChange={(e) => setLogScale(e.target.checked)} />
            Log
          </label>
          <button
            type="button"
            className="btn btn-ghost small"
            onClick={() => {
              const n = bars.current.length;
              chart.current
                ?.timeScale()
                .setVisibleLogicalRange({ from: Math.max(0, n - INITIAL_VISIBLE), to: n + 5 });
              chart.current?.priceScale('right').applyOptions({ autoScale: true });
            }}
            title="Back to the newest candles"
          >
            Reset view
          </button>
        </div>
      </div>
      <div
        className="chart-box"
        style={{ height: `calc(min(64vh, 680px) + ${paneIds.length * PANE_HEIGHT}px)` }}
      >
        <div className="chart-legend small" aria-live="off">
          {shown ? (
            <>
              <span className="muted">
                {new Date(shown.openTime).toLocaleString([], legendFormat(intervalMs))}
              </span>
              <span>
                <span className="muted">O</span> {p(shown.open)}
              </span>
              <span>
                <span className="muted">H</span> {p(shown.high)}
              </span>
              <span>
                <span className="muted">L</span> {p(shown.low)}
              </span>
              <span className={shown.close >= shown.open ? 'pos' : 'neg'}>
                <span className="muted">C</span> {p(shown.close)}
              </span>
              <span>
                <span className="muted">Vol</span> {formatSize(shown.volume)} {volumeUnit}
              </span>
              {settings.ema.map((e, i) => {
                const v = computed.ema[i]?.[shownIndex];
                return e.on ? (
                  <span key={i} style={{ color: EMA_COLORS[i] }}>
                    EMA{e.period} {v !== undefined && Number.isFinite(v) ? p(v) : '—'}
                  </span>
                ) : null;
              })}
              {computed.vwap && (
                <span style={{ color: VWAP_COLOR }}>
                  VWAP{' '}
                  {Number.isFinite(computed.vwap[shownIndex] ?? Number.NaN)
                    ? p(computed.vwap[shownIndex]!)
                    : '—'}
                </span>
              )}
              {vwapNote && <span className="warn">{vwapNote}</span>}
              {hoverDescription && <span className="chart-hover-note">{hoverDescription}</span>}
            </>
          ) : null}
        </div>
        {paneIds.map((id, i) => (
          <PaneLegend
            key={id}
            id={id}
            top={paneTops[i + 1]}
            row={shownTime === null ? undefined : ctx.panels.get(shownTime)}
            rsi={computed.rsi?.[shownIndex]}
            cvd={computed.cvd[shownIndex]}
            ctx={ctx}
            scope={settings.scope}
            rsiPeriod={settings.rsi.period}
          />
        ))}
        <div ref={box} className="chart-canvas" />
        {state.status !== 'ready' && (
          <div className={`chart-overlay ${state.status === 'error' ? 'neg' : 'muted'}`}>
            {state.status === 'loading' ? 'Loading candles…' : `Candles unavailable: ${state.message}`}
          </div>
        )}
      </div>
      <div className="chart-foot small muted">
        <span>Times in local time ({UTC_LABEL}).</span>
        {needContext && (
          <span>
            Markers and panels:{' '}
            {settings.scope === 'all'
              ? `${ctx.latest?.exchanges.map((e) => EXCHANGE_NAMES[e]).join(', ') ?? 'every exchange'} (asset units)`
              : EXCHANGE_NAMES[exchange]}
            . Arrows: bot signals (▲ long, ▼ short, ● other); circles: reported liquidations (below = longs,
            above = shorts).
          </span>
        )}
        {ctx.latest?.notes.map((n) => (
          <span key={n}>{n}</span>
        ))}
        {ctx.error && <span className="warn">Markers and panels unavailable: {ctx.error}</span>}
        {olderNote && <span>{olderNote}</span>}
      </div>
    </div>
  );
}

/** A line point, or whitespace where the value is not defined. */
function lineItem(time: number, v: number) {
  return Number.isFinite(v) ? { time: toChartTime(time), value: v } : { time: toChartTime(time) };
}

type LineItem = { time: UTCTimestamp; value?: number; color?: string };

/**
 * The library joins a line across whitespace, which would draw values that were never stored.
 * A segment takes the colour of the point it starts at, so the last point before a gap is made
 * transparent: missing data stays visibly missing. Steps up to `maxStepMs` apart are not gaps
 * (long/short ratios are published every 5 minutes, so a 1-minute chart has a point every 5th candle).
 */
function withGaps<T extends LineItem>(items: T[], maxStepMs: number): T[] {
  const out = items.slice();
  let prev = -1;
  for (let i = 0; i < out.length; i++) {
    const it = out[i]!;
    if (it.value === undefined) continue;
    if (prev !== -1 && (it.time - out[prev]!.time) * 1000 > maxStepMs)
      out[prev] = { ...out[prev]!, color: 'transparent' };
    prev = i;
  }
  return out;
}

function describeHover(
  id: string | null,
  ctx: ChartContext,
  groups: Map<string, TerminalSignalMarker[]>,
  exchange: ExchangeId,
): string | null {
  if (!id) return null;
  if (id.startsWith('sig:')) {
    const list = groups.get(id.slice(4)) ?? [];
    const head = list[0];
    if (!head) return null;
    return list.length > 1
      ? `${describeSignal(head)} (and ${list.length - 1} more in this candle)`
      : describeSignal(head);
  }
  if (id.startsWith('liq:')) {
    const b = ctx.liquidations.get(Number(id.slice(4)));
    const sources = (ctx.latest?.liquidationExchanges ?? [exchange]).map((e) => EXCHANGE_NAMES[e]).join(', ');
    return b ? describeLiquidations(b, sources) : null;
  }
  return null;
}

function PaneLegend({
  id,
  top,
  row,
  rsi: rsiValue,
  cvd,
  ctx,
  scope,
  rsiPeriod,
}: {
  id: PaneId;
  top: number | undefined;
  row: PanelRow | undefined;
  rsi: number | undefined;
  cvd: number | undefined;
  ctx: ChartContext;
  scope: ChartSettings['scope'];
  rsiPeriod: number;
}) {
  if (top === undefined) return null;
  const unit = ctx.latest?.sizeUnit ?? '';
  const keys = ctx.latest?.panels;
  const num = (v: number | null | undefined, f: (x: number) => string) =>
    v === null || v === undefined || !Number.isFinite(v) ? '—' : f(v);
  let title: string;
  let value: string;
  let note = '';
  if (id === 'rsi') {
    title = `RSI ${rsiPeriod}`;
    value = num(rsiValue, (v) => v.toFixed(1));
  } else if (id === 'oi') {
    title = `${PANEL_LABELS.oi} (${unit}${scope === 'all' ? ', one side, summed' : ', one side'})`;
    value = num(row?.openInterest, formatCompact);
    if (scope === 'all' && row && keys && row.openInterest !== null && row.oiCount < keys.oiKeys.length)
      note = `partial: ${row.oiCount} of ${keys.oiKeys.length} exchanges`;
  } else if (id === 'oiChange') {
    title = `${PANEL_LABELS.oiChange} per candle (${unit})`;
    value = num(row?.oiChange, (v) => signed(v, formatCompact));
  } else if (id === 'cvd') {
    title = `CVD (${unit}, taker buys − sells, running total over the loaded candles)`;
    value = num(cvd, (v) => signed(v, formatCompact));
    if (row && row.cvdDelta !== null) value += ` · this candle ${signed(row.cvdDelta, formatCompact)}`;
    if (row && row.cvdDelta !== null && row.flowCoverage < 0.9)
      note = `${Math.round(row.flowCoverage * 100)} % of minutes recorded`;
  } else if (id === 'funding') {
    title = scope === 'all' ? 'Funding, median over exchanges (per 24 h)' : 'Funding (per interval)';
    value = num(row?.funding, (v) => `${v.toFixed(4)}%`);
    if (scope === 'exchange' && row?.fundingIntervalHours) value += ` / ${row.fundingIntervalHours}h`;
  } else {
    title = scope === 'all' ? 'Long share, median over exchanges' : 'Long share';
    value = `accounts ${num(row?.longShare, (v) => pct(v, 1))} · top traders ${num(row?.topLongShare, (v) => pct(v, 1))}`;
  }
  const empty =
    id !== 'rsi' &&
    keys &&
    ((id === 'cvd' && keys.flowKeys.length === 0) ||
      ((id === 'oi' || id === 'oiChange') && keys.oiKeys.length === 0) ||
      (id === 'funding' && keys.fundingKeys.length === 0) ||
      (id === 'longShort' && keys.longShortKeys.length === 0));
  return (
    <div className="pane-legend small" style={{ top: top + 4 }} aria-live="off">
      <span className="muted">{title}</span> <span>{value}</span>
      {note && <span className="warn"> {note}</span>}
      {empty && <span className="muted"> · nothing stored for these candles</span>}
    </div>
  );
}

function legendFormat(intervalMs: number): Intl.DateTimeFormatOptions {
  if (intervalMs >= 86_400_000) return { year: 'numeric', month: 'short', day: 'numeric' };
  return { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false };
}
