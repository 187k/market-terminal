import {
  absLagChangePctAt,
  firstAbove,
  flowWindow,
  logBaseline,
  logZ,
  median,
  medianMad,
  robustZ,
  rollingRangePctAt,
  rollingSumAt,
  sameTimeOfDayAt,
  timesNormal,
} from '@mip/analytics';
import {
  type ActivityData,
  type ActivityExchangeData,
  type ActivityMetric,
  type ActivityMetricData,
  type ActivitySettings,
  type ActivityWindow,
} from '@mip/core';
import { BUCKET_MS, type BaselineBook } from '../baselines.js';
import { compact, esc, exchangeName, footer, link, pct, usd, utcTime } from '../format.js';
import type { FlowBook } from '../flow-book.js';
import type { SnapshotHistory } from '../history.js';
import { val, type MarketView, type ViewRow } from '../view.js';
import { changeSince } from './shared.js';
import {
  passesCommonFilters,
  type Candidate,
  type EvaluationResult,
  type ScannerDefinition,
} from './types.js';

const MINUTE = 60_000;
const PER_DAY = 86_400_000 / BUCKET_MS;
const WINDOW_MIN: Record<ActivityWindow, number> = { '5m': 5, '15m': 15 };
const METRICS: readonly ActivityMetric[] = ['volume', 'trades', 'range', 'openInterest'];

export interface ActivityDeps {
  flow: Pick<FlowBook, 'minutes' | 'loaded'>;
  /** 5-minute trade-flow buckets (flowVolume, flowTrades, flowHigh, flowLow), or null while loading. */
  flowBaselines: Pick<BaselineBook, 'series' | 'loadedTo'> | null;
  /** 5-minute OI buckets (the OI scanner's book), or null while loading. */
  oiBaselines: Pick<BaselineBook, 'series' | 'loadedTo'> | null;
  history: Pick<SnapshotHistory, 'series'>;
}

const unavailable = (note: string): ActivityMetricData => ({
  value: null,
  normal: null,
  timesNormal: null,
  z: null,
  note,
  anomalous: false,
});

/** Index in a book's series of the bucket containing `t` (may lie past the series' end). */
const indexOf = (loadedTo: number, length: number, t: number) =>
  length - 1 + (Math.floor(t / BUCKET_MS) * BUCKET_MS - (loadedTo - BUCKET_MS)) / BUCKET_MS;

interface ExchangeResult {
  data: ActivityExchangeData;
  /** Best metric strength (threshold ratio) of this exchange. */
  strength: number;
  warmingUp: boolean;
}

function judge(
  value: number | null,
  sample: number[],
  days: number,
  s: ActivitySettings,
  log: boolean,
): ActivityMetricData & { strength: number } {
  if (value === null) return { ...unavailable('no value for the window'), strength: 0 };
  if (days < s.minBaselineDays)
    return {
      ...unavailable(`warming up: ${days} of ${s.minBaselineDays} days at this time of day`),
      value,
      strength: 0,
    };
  let z: number | null = null;
  let normal: number | null = null;
  let note: string | null = null;
  if (log) {
    const b = logBaseline(sample);
    normal = b.median;
    const zz = logZ(value, b, 1);
    if (zz && zz.available) z = zz.z;
    else if (zz) note = zz.reason === 'no_variation' ? 'no variation at this time of day' : 'warming up';
  } else {
    const b = medianMad(sample);
    normal = b?.median ?? null;
    const zz = robustZ(value, b, 1);
    if (zz.available) z = zz.z;
    else note = zz.reason === 'no_variation' ? 'no variation at this time of day' : 'warming up';
  }
  const tn = timesNormal(value, normal);
  const zr = z !== null && s.zThreshold > 0 ? Math.max(0, z) / s.zThreshold : null;
  const ar = tn !== null && s.minTimesNormal > 0 ? tn / s.minTimesNormal : null;
  const strength =
    s.thresholdMode === 'absolute'
      ? (ar ?? 0)
      : s.thresholdMode === 'zscore'
        ? (zr ?? 0)
        : Math.min(zr ?? 0, ar ?? 0);
  return { value, normal, timesNormal: tn, z, note, anomalous: strength >= 1, strength };
}

function evaluateExchange(
  row: ViewRow,
  w: ActivityWindow,
  s: ActivitySettings,
  deps: ActivityDeps,
  now: number,
): ExchangeResult | null {
  const len = WINDOW_MIN[w];
  const end = Math.floor(now / MINUTE) * MINUTE;
  const from = end - len * MINUTE;
  const minutes = deps.flow.minutes(row.exchange, row.symbol);
  const fw = flowWindow(minutes, from, end);
  const last = val(row.fields.last);
  const n = len / 5;
  const half = Math.round(s.timeOfDayMinutes / 5);
  const metrics = {} as Record<ActivityMetric, ActivityMetricData>;
  const strengths: number[] = [];
  let flowStrength = 0;
  let warmingUp = false;
  let volumeNormal: number | null = null;
  const fb = deps.flowBaselines;
  const flowSeries = (field: 'flowVolume' | 'flowTrades' | 'flowHigh' | 'flowLow') =>
    fb ? fb.series(field, row.exchange, row.symbol, s.baselineDays + 1) : null;
  for (const m of METRICS) {
    if (!s.metrics[m]) {
      metrics[m] = unavailable('switched off');
      continue;
    }
    let value: number | null = null;
    // The metric's 5-minute series, read point by point (length = buckets in the book).
    let series: { length: number; at: (j: number) => number } | null = null;
    let book: Pick<BaselineBook, 'loadedTo'> | null = null;
    if (m === 'openInterest') {
      value = changeSince(deps.history, row, 'openInterest', len * MINUTE, now)?.pct ?? null;
      value = value === null ? null : Math.abs(value);
      const oi = deps.oiBaselines
        ? deps.oiBaselines.series('openInterest', row.exchange, row.symbol, s.baselineDays + 1)
        : null;
      series = oi ? { length: oi.length, at: (j) => absLagChangePctAt(oi, j, n) } : null;
      book = deps.oiBaselines;
    } else {
      if (!fw.complete) {
        metrics[m] = unavailable('trade flow not recorded for the whole window');
        continue;
      }
      value = m === 'volume' ? fw.volume : m === 'trades' ? fw.trades : fw.rangePct;
      if (m === 'range') {
        const h = flowSeries('flowHigh');
        const l = flowSeries('flowLow');
        series = h && l ? { length: h.length, at: (j) => rollingRangePctAt(h, l, j, n) } : null;
      } else {
        const v = flowSeries(m === 'volume' ? 'flowVolume' : 'flowTrades');
        series = v ? { length: v.length, at: (j) => rollingSumAt(v, j, n) } : null;
      }
      book = fb;
    }
    if (!series || !book || book.loadedTo === 0) {
      metrics[m] = unavailable('baseline loading');
      warmingUp = true;
      continue;
    }
    const idx = indexOf(book.loadedTo, series.length, end - 1);
    const { sample, days } = sameTimeOfDayAt(series.length, idx, PER_DAY, half, s.baselineDays, series.at);
    const r = judge(value, sample, days, s, m !== 'openInterest');
    if (r.note?.startsWith('warming up')) warmingUp = true;
    if (m === 'volume') volumeNormal = r.normal;
    const { strength: st, ...data } = r;
    metrics[m] = data;
    strengths.push(st);
    if (m !== 'openInterest') flowStrength = Math.max(flowStrength, st);
  }
  const volumeUsd = fw.complete && last !== null ? fw.volume * last : null;
  const bigEnough = volumeUsd !== null && volumeUsd >= s.minWindowVolumeUsd;
  // The exchange is as strong as its minMetrics-th strongest metric (and, when required, its
  // strongest trade-flow metric); too little traded counts nothing.
  const nth = [...strengths].sort((a, b) => b - a)[s.minMetrics - 1] ?? 0;
  const strength = bigEnough ? (s.requireFlowMetric ? Math.min(nth, flowStrength) : nth) : 0;
  const firstAt = firstAbove(
    minutes
      .filter((x) => x.openTime >= from && x.openTime < end)
      .map((x) => ({ openTime: x.openTime, value: x.volume })),
    volumeNormal === null ? null : volumeNormal / len,
    s.firstMoverFactor,
  );
  return {
    data: {
      exchange: row.exchange,
      symbol: row.symbol,
      url: row.instrument?.url ?? null,
      volumeUsd,
      metrics,
      anomalous: strength >= 1,
      firstAt,
      cvdUsd: fw.complete && last !== null ? fw.cvd * last : null,
      priceChangePct: changeSince(deps.history, row, 'last', len * MINUTE, now)?.pct ?? null,
    },
    strength,
    warmingUp,
  };
}

export function evaluateActivity(
  view: MarketView,
  s: ActivitySettings,
  deps: ActivityDeps,
  now: number,
): EvaluationResult {
  const candidates: Candidate[] = [];
  const warnings: string[] = [];
  if (!deps.flow.loaded) return { candidates, evaluated: 0, warnings: ['trade flow loading'] };
  if (!deps.flowBaselines) warnings.push('activity baselines loading');
  let evaluated = 0;
  let warming = 0;
  for (const [assetId, all] of view.byAsset) {
    const asset = all[0]?.asset?.symbol ?? assetId;
    if (!passesCommonFilters(s, null, asset)) continue;
    const rows = all
      .filter((r) => s.exchanges.length === 0 || s.exchanges.includes(r.exchange))
      .filter((r) => {
        const t = val(r.fields.turnover24h);
        return s.minTurnover24hUsd <= 0 || (t !== null && t >= s.minTurnover24hUsd);
      });
    if (rows.length < s.minExchanges) continue;
    evaluated++;
    let best: { w: ActivityWindow; results: ExchangeResult[]; strength: number } | null = null;
    let anyWarming = false;
    for (const w of s.windows) {
      const results = rows
        .map((r) => evaluateExchange(r, w, s, deps, now))
        .filter((x): x is ExchangeResult => x !== null);
      anyWarming ||= results.some((r) => r.warmingUp);
      const sorted = results.map((r) => r.strength).sort((a, b) => b - a);
      const strength = sorted[s.minExchanges - 1] ?? 0;
      if (!best || strength > best.strength) best = { w, results, strength };
    }
    if (anyWarming) warming++;
    if (!best || best.strength < s.resolveRatio) continue;
    const ex = [...best.results].sort((a, b) => b.strength - a.strength).map((r) => r.data);
    const anomalous = ex.filter((e) => e.anomalous);
    const movers = anomalous.filter((e) => e.firstAt !== null).sort((a, b) => a.firstAt! - b.firstAt!);
    const firstMover = movers[0] ? { exchange: movers[0].exchange, at: movers[0].firstAt! } : null;
    const ref = firstMover ? ex.find((e) => e.exchange === firstMover.exchange)! : ex[0]!;
    const counted = anomalous.length ? anomalous : ex.slice(0, s.minExchanges);
    const cvds = counted.map((e) => e.cvdUsd).filter((v): v is number => v !== null);
    const price = median(counted.map((e) => e.priceChangePct).filter((v): v is number => v !== null));
    const refRow = rows.find((r) => r.exchange === ref.exchange);
    const data: ActivityData = {
      asset,
      window: best.w,
      exchange: ref.exchange,
      symbol: ref.symbol,
      exchanges: ex,
      anomalousCount: anomalous.length,
      firstMover,
      cvdUsd: cvds.length ? cvds.reduce((a, b) => a + b, 0) : null,
      priceChangePct: price,
      turnover24h: refRow ? val(refRow.fields.turnover24h) : null,
    };
    const lead = METRICS.filter((m) => ref.metrics[m].anomalous)
      .map((m) => `${LABEL[m]} ${ref.metrics[m].timesNormal?.toFixed(1) ?? '?'}×`)
      .join(', ');
    candidates.push({
      key: `activity:${assetId}`,
      exchange: null,
      symbol: null,
      asset,
      direction: price === null || price === 0 ? null : price > 0 ? 'UP' : 'DOWN',
      value: Math.max(...ex.map((e) => e.metrics.volume.timesNormal ?? 0)),
      title: `${asset}: unusual activity on ${anomalous.length} exchange${anomalous.length === 1 ? '' : 's'} (${best.w}) · ${lead || 'below the open threshold now'} · price ${pct(price)}`,
      data,
      strength: best.strength,
    });
  }
  if (warming > 0) warnings.push(`${warming} coins have metrics still warming up (same-time-of-day history)`);
  return { candidates, evaluated, warnings };
}

const LABEL: Record<ActivityMetric, string> = {
  volume: 'volume',
  trades: 'trades',
  range: 'range',
  openInterest: 'OI change',
};

function metricText(m: ActivityMetric, d: ActivityMetricData): string {
  if (d.value === null || d.note) return `${LABEL[m]} ${d.note ?? '—'}`;
  const v = m === 'range' || m === 'openInterest' ? `${d.value.toFixed(2)} %` : compact(d.value);
  return `${d.anomalous ? '<b>' : ''}${LABEL[m]} ${v} = ${d.timesNormal?.toFixed(1) ?? '?'}× normal${d.z !== null ? `, z ${d.z.toFixed(1)}` : ''}${d.anomalous ? '</b>' : ''}`;
}

export function formatActivity(
  signal: { data: Record<string, unknown> },
  status: Parameters<typeof footer>[0],
): string {
  const d = signal.data as ActivityData;
  const lines = [
    `📈 <b>Activity anomaly</b> · ${esc(d.asset)} · ${d.window} · ${d.anomalousCount} exchange${d.anomalousCount === 1 ? '' : 's'} anomalous now`,
    `Price ${pct(d.priceChangePct)} over the window · CVD ${d.cvdUsd === null ? '—' : `${d.cvdUsd >= 0 ? '+' : '−'}${usd(Math.abs(d.cvdUsd))}`} (taker buys − sells, all trades)`,
    d.firstMover
      ? `Moved first: <b>${esc(exchangeName(d.firstMover.exchange))}</b> at ${utcTime(d.firstMover.at)}`
      : '',
    ...d.exchanges
      .filter((e) => e.anomalous)
      .map(
        (e) =>
          `${link(exchangeName(e.exchange), e.url)} (${usd(e.volumeUsd)} traded): ${METRICS.filter(
            (m) => e.metrics[m].note !== 'switched off',
          )
            .map((m) => metricText(m, e.metrics[m]))
            .join(' · ')}`,
      ),
    '<i>Compared with the same time of day on earlier days (volume, trades and range from every received trade).</i>',
    footer(status),
  ];
  return lines.filter(Boolean).join('\n');
}

export function createActivityScanner(deps: () => ActivityDeps): ScannerDefinition<ActivitySettings> {
  return {
    id: 'activity',
    intervalMs: 30_000,
    evaluate: (view, settings, now) => evaluateActivity(view, settings, deps(), now),
    format: formatActivity,
  };
}
