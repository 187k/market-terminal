import {
  adaptiveStrength,
  median,
  OI_SCENARIOS,
  oiChange,
  oiScenario,
  pctDiff,
  robustZ,
  sampleAt,
  typicalMove,
  volatilityScaledMove,
  type Baseline,
} from '@mip/analytics';
import {
  OI_WINDOW_MS,
  OI_WINDOWS,
  type OiAggregate,
  type OiCvd,
  type OiLiquidations,
  type OiVolumeRatio,
  type OiWindow,
  type OiWindowResult as WindowResult,
  type OpenInterestData,
  type OpenInterestSettings,
  type ThresholdBasis,
  type TradeEvent,
} from '@mip/core';
import {
  BASIS_TEXT,
  compact,
  duration,
  esc,
  exchangeName,
  footer,
  link,
  pct,
  price,
  rate,
  usd,
} from '../format.js';
import type { HistoryPoint, SnapshotHistory } from '../history.js';
import { val, type MarketView } from '../view.js';
import {
  passesCommonFilters,
  type Candidate,
  type EvaluationResult,
  type ScannerDefinition,
} from './types.js';

export type { OpenInterestData, WindowResult };

/** Tolerance for "a snapshot at t − window": ±90 s for short windows, ±10 % for long ones. */
export const toleranceFor = (windowMs: number) => Math.max(90_000, windowMs * 0.1);

/** 5-minute baseline buckets per hour (minBaselineHours → samples). */
const SAMPLES_PER_HOUR = 12;
const MIN = 60_000;

/** Per-exchange caveats on how OI is obtained. */
const OI_NOTES: Partial<Record<string, string>> = {
  binance: 'OI polled every 15 s (no stream)',
  bingx: 'OI polled every 60 s and converted from USDT notional with the mark price',
};

/** Baselines of OI changes (Phase 2.0). */
export interface OiBaselines {
  oiChange(exchange: string, symbol: string, windowMs: number): Baseline | null;
}

/** σ of 1-minute returns over 24 h (stored candles). */
export interface OiVolatility {
  sigma(exchange: string, symbol: string): { sigmaPct: number } | null;
}

export interface OiDeps {
  history: Pick<SnapshotHistory, 'series' | 'coverageMs'>;
  /** Null until the baseline book has loaded: z-scores are then warming up. */
  baselines?: OiBaselines | null;
  volatility?: OiVolatility | null;
}

/** Per-window z-score inputs. */
interface WindowExtras {
  baseline: (w: OiWindow) => Baseline | null;
  minSamples: number;
  sigma1mPct: number | null;
}

export function windowsFor(
  points: readonly HistoryPoint[],
  current: number,
  mark: number,
  now: number,
  coverageMs: number,
  extras?: WindowExtras,
): Record<OiWindow, WindowResult> {
  const oiSeries = points
    .filter((p) => p.openInterest !== null)
    .map((p) => ({ ts: p.ts, value: p.openInterest! }));
  const out = {} as Record<OiWindow, WindowResult>;
  for (const w of OI_WINDOWS) {
    const ms = OI_WINDOW_MS[w];
    const prev = sampleAt(oiSeries, now - ms, toleranceFor(ms));
    if (!prev) {
      out[w] = { available: false, reason: coverageMs < ms ? 'warming_up' : 'no_snapshot' };
      continue;
    }
    const ch = oiChange(current, prev.value, mark);
    if (!ch) {
      out[w] = { available: false, reason: 'no_snapshot' };
      continue;
    }
    const point = points.find((p) => p.ts === prev.ts);
    const prevPrice = point?.mark ?? point?.last ?? null;
    const priceChangePct = prevPrice === null ? null : pctDiff(mark, prevPrice);
    const baseline = extras ? extras.baseline(w) : null;
    const z = robustZ(ch.changePct, baseline, extras?.minSamples ?? Number.POSITIVE_INFINITY);
    out[w] = {
      available: true,
      changePct: ch.changePct,
      changeBase: ch.changeBase,
      changeUsd: ch.changeUsd,
      previous: ch.previous,
      previousTs: prev.ts,
      priceChangePct,
      scenario: priceChangePct === null ? null : oiScenario(priceChangePct, ch.changePct),
      z: z.available ? z.z : null,
      zNote: z.available ? null : z.reason,
      typicalPct: z.available && baseline ? typicalMove(baseline) : null,
      priceSigma:
        priceChangePct === null || extras?.sigma1mPct == null
          ? null
          : volatilityScaledMove(priceChangePct, extras.sigma1mPct, ms / MIN),
    };
  }
  return out;
}

type Available = Extract<WindowResult, { available: true }>;

/** The asset's change in `w` on every exchange that has it: percentages only (OI units differ). */
export function aggregateOf(
  legs: readonly { exchange: string; windows: Record<OiWindow, WindowResult> }[],
  w: OiWindow,
): OiAggregate | null {
  const changes = legs
    .map((l) => ({ exchange: l.exchange, r: l.windows[w] }))
    .filter((x): x is { exchange: string; r: Available } => x.r.available)
    .map((x) => ({ exchange: x.exchange, changePct: x.r.changePct }));
  if (changes.length < 2) return null;
  return {
    window: w,
    exchanges: changes.length,
    medianPct: median(changes.map((c) => c.changePct))!,
    rising: changes.filter((c) => c.changePct > 0).length,
    falling: changes.filter((c) => c.changePct < 0).length,
    legs: changes.sort((a, b) => b.changePct - a.changePct),
  };
}

interface Choice {
  w: OiWindow;
  ratio: number;
  dir: 'UP' | 'DOWN';
  basis: ThresholdBasis;
}

/** Every window and direction past `resolveRatio`, under the threshold mode. */
export function windowChoices(windows: Record<OiWindow, WindowResult>, s: OpenInterestSettings): Choice[] {
  const out: Choice[] = [];
  const consider = (w: OiWindow, dir: 'UP' | 'DOWN', absRatio: number, r: Available) => {
    const z = r.z ?? null;
    const res = adaptiveStrength({
      mode: s.thresholdMode,
      absRatio,
      // Oriented so that positive means "in the signal's direction".
      z:
        z !== null
          ? { available: true, z: dir === 'UP' ? z : -z }
          : { available: false, reason: r.zNote === 'no_variation' ? 'no_variation' : 'warming_up' },
      zThreshold: s.zThreshold,
      absoluteWhileWarmingUp: s.absoluteWhileWarmingUp,
    });
    // ratio = how far past the open threshold; down to resolveRatio it keeps an open signal alive.
    if (res && res.strength >= s.resolveRatio) out.push({ w, ratio: res.strength, dir, basis: res.basis });
  };
  for (const w of OI_WINDOWS) {
    const r = windows[w];
    if (!r.available) continue;
    const t = s.thresholds[w];
    // A threshold of 0 switches that window and direction off (also in z-score mode).
    if (s.signalOnGrowth && t.growthPct > 0 && r.changePct > 0)
      consider(w, 'UP', r.changePct / t.growthPct, r);
    if (s.signalOnDecline && t.declinePct > 0 && r.changePct < 0)
      consider(w, 'DOWN', -r.changePct / t.declinePct, r);
  }
  return out;
}

/** The strongest of them (the first one on a tie), or null. */
export function chooseWindow(
  windows: Record<OiWindow, WindowResult>,
  s: OpenInterestSettings,
): Choice | null {
  return windowChoices(windows, s).reduce<Choice | null>((b, c) => (!b || c.ratio > b.ratio ? c : b), null);
}

export function evaluateOpenInterest(
  view: MarketView,
  s: OpenInterestSettings,
  deps: OiDeps,
  now: number,
): EvaluationResult {
  const { history } = deps;
  const candidates: Candidate[] = [];
  let evaluated = 0;
  // Per exchange: Bybit, Binance and Gate are backfilled from exchange history at start, the
  // others warm up from own snapshots.
  const coverage = new Map<string, number>();
  const coverageOf = (ex: string) => {
    let c = coverage.get(ex);
    if (c === undefined) coverage.set(ex, (c = history.coverageMs(now, ex)));
    return c;
  };
  const minSamples = s.minBaselineHours * SAMPLES_PER_HOUR;
  // First pass: windows of every instrument (they also feed the per-asset aggregate).
  const evaluatedRows: {
    row: MarketView['rows'][number];
    assetCode: string;
    oi: number;
    mark: number;
    sigma: number | null;
    windows: Record<OiWindow, WindowResult>;
  }[] = [];
  const byAsset = new Map<string, { exchange: string; windows: Record<OiWindow, WindowResult> }[]>();
  for (const row of view.rows) {
    const assetCode = row.asset?.symbol ?? row.instrument?.asset ?? row.symbol;
    if (!passesCommonFilters(s, row.exchange, assetCode)) continue;
    const oi = val(row.fields.openInterest);
    const mark = val(row.fields.mark) ?? val(row.fields.last);
    if (oi === null || mark === null) continue;
    evaluated++;
    const sigma = deps.volatility?.sigma(row.exchange, row.symbol)?.sigmaPct ?? null;
    const baselines = deps.baselines;
    const windows = windowsFor(
      history.series(row.exchange, row.symbol),
      oi,
      mark,
      now,
      coverageOf(row.exchange),
      {
        baseline: (w) => baselines?.oiChange(row.exchange, row.symbol, OI_WINDOW_MS[w]) ?? null,
        minSamples,
        sigma1mPct: sigma,
      },
    );
    evaluatedRows.push({ row, assetCode, oi, mark, sigma, windows });
    if (row.asset) {
      const list = byAsset.get(row.asset.id) ?? [];
      list.push({ exchange: row.exchange, windows });
      byAsset.set(row.asset.id, list);
    }
  }

  for (const { row, assetCode, oi, mark, sigma, windows } of evaluatedRows) {
    const f = row.fields;
    const oiUsd = oi * mark;
    if (oiUsd < s.minOiUsd) continue;
    const turnover = val(f.turnover24h);
    if (s.minTurnover24hUsd > 0 && (turnover === null || turnover < s.minTurnover24hUsd)) continue;
    if (s.minTopOfBookUsd > 0) {
      const bidUsd = (val(f.bid) ?? 0) * (val(f.bidSize) ?? 0);
      const askUsd = (val(f.ask) ?? 0) * (val(f.askSize) ?? 0);
      if (Math.min(bidUsd, askUsd) < s.minTopOfBookUsd) continue;
    }
    const best = chooseWindow(windows, s);
    if (!best) continue;
    const primary = windows[best.w] as Available;
    const data: OpenInterestData = {
      exchange: row.exchange,
      symbol: row.symbol,
      asset: assetCode,
      url: row.instrument?.url ?? null,
      direction: best.dir,
      primaryWindow: best.w,
      windows,
      openInterest: oi,
      openInterestUsd: oiUsd,
      price: mark,
      fundingRate: val(f.fundingRate),
      fundingIntervalHours: val(f.fundingIntervalHours),
      turnover24h: turnover,
      longShortRatio: null,
      oiNote: OI_NOTES[row.exchange] ?? null,
      thresholdBasis: best.basis,
      zThreshold: s.zThreshold,
      volatility1mPct: sigma,
      aggregate: row.asset ? aggregateOf(byAsset.get(row.asset.id) ?? [], best.w) : null,
    };
    const zText = primary.z != null ? ` (z ${primary.z.toFixed(1)})` : '';
    candidates.push({
      key: `${row.exchange}:${row.symbol}:OI_${best.dir}`,
      exchange: row.exchange,
      symbol: row.symbol,
      asset: assetCode,
      direction: best.dir === 'UP' ? 'OI_UP' : 'OI_DOWN',
      value: primary.changePct,
      title: `OI ${pct(primary.changePct, 1)}${zText} in ${best.w} · ${row.symbol} on ${exchangeName(row.exchange)} (price ${pct(primary.priceChangePct, 1)})`,
      data,
      strength: best.ratio,
    });
  }
  const warnings: string[] = [];
  const short = [...coverage].filter(([, c]) => c < OI_WINDOW_MS['4h']);
  if (short.length > 0)
    warnings.push(
      `OI history shorter than 4h on ${short.map(([ex, c]) => `${exchangeName(ex)} (${duration(c)})`).join(', ')}; longer windows there are warming up (exchange history is loaded at start for Bybit, Binance and Gate only)`,
    );
  if (s.thresholdMode !== 'absolute' && !deps.baselines)
    warnings.push('OI baselines are still loading: z-scores are warming up');
  if (view.staleExchanges.length > 0)
    warnings.push(`no fresh data from: ${view.staleExchanges.map(exchangeName).join(', ')}`);
  return { candidates, evaluated, warnings };
}

// --- Context for the message (Phase 2A): volume ratio, CVD, liquidations -----------------------

/** Data sources for the context lines; the engine passes PostgreSQL- and trade-stream-backed ones. */
export interface OiContextSource {
  /** Summed 1-minute candle volume (base units) with openTime in [from, to); volume null if unknown. */
  candleVolume(
    exchange: string,
    symbol: string,
    from: number,
    to: number,
  ): Promise<{ volume: number | null; minutes: number; lastOpenTime: number | null }>;
  /** Liquidations of the instrument in [from, to) and for how many minutes the feed was connected. */
  liquidations(
    exchange: string,
    symbol: string,
    from: number,
    to: number,
  ): Promise<
    | { feed: 'none' }
    | { feed: 'all' | 'sampled'; longUsd: number; shortUsd: number; count: number; coveredMinutes: number }
  >;
  /** Recent trades of the instrument (the engine's trade buffer), oldest first. */
  trades(exchange: string, symbol: string): readonly TradeEvent[];
  /** How far back the trade buffer reaches now (the TWAP scanner sets its window). */
  tradeWindowMs(): number;
  /** The collector's trade filter of the instrument (smaller trades are not in the stream). */
  minTradeUsd(exchange: string, symbol: string): number;
}

/** ΔOI ÷ volume over the part of the window the stored candles cover. */
export async function volumeRatio(
  source: Pick<OiContextSource, 'candleVolume'>,
  history: readonly HistoryPoint[],
  exchange: string,
  symbol: string,
  w: OiWindow,
  now: number,
): Promise<OiVolumeRatio> {
  const ms = OI_WINDOW_MS[w];
  if (exchange === 'bingx')
    return { available: false, reason: 'BingX does not document its candle volume unit' };
  const from = Math.floor((now - ms) / MIN) * MIN;
  const c = await source.candleVolume(exchange, symbol, from, now);
  if (c.lastOpenTime === null || c.volume === null)
    return { available: false, reason: 'no stored candles for this window yet' };
  const end = c.lastOpenTime + MIN;
  const spanMinutes = Math.round((end - from) / MIN);
  // Candles are synced every few minutes: require most of the window, and nearly every minute in it.
  if (end - from < ms / 2)
    return { available: false, reason: 'candles for this window not stored yet (synced every 5 min)' };
  if (c.minutes < spanMinutes * 0.9) return { available: false, reason: 'candles missing in this window' };
  if (!(c.volume > 0)) return { available: false, reason: 'no traded volume in the candles' };
  const series = history
    .filter((p) => p.openInterest !== null)
    .map((p) => ({ ts: p.ts, value: p.openInterest! }));
  const a = sampleAt(series, from, 90_000);
  const b = sampleAt(series, end, 90_000);
  if (!a || !b) return { available: false, reason: 'no OI snapshot at the ends of the candle span' };
  const oiChangeBase = b.value - a.value;
  return {
    available: true,
    window: w,
    ratio: Math.abs(oiChangeBase) / c.volume,
    oiChangeBase,
    volumeBase: c.volume,
    spanMinutes,
  };
}

/** Aggressive buys minus sells in the window, from the trades the stream carries. */
export function cvdOf(
  trades: readonly TradeEvent[],
  windowMs: number,
  label: string,
  now: number,
  minTradeUsd: number,
): OiCvd {
  let buyUsd = 0;
  let sellUsd = 0;
  let n = 0;
  for (const t of trades) {
    if (t.ts < now - windowMs || t.ts > now) continue;
    // price × size: the multiplier cancels (price per base unit, size in base units).
    const v = t.price * t.size;
    if (!Number.isFinite(v)) continue;
    if (t.side === 'buy') buyUsd += v;
    else sellUsd += v;
    n++;
  }
  if (n === 0) return { available: false, reason: 'no trades received in the window' };
  return {
    available: true,
    window: label,
    buyUsd,
    sellUsd,
    netUsd: buyUsd - sellUsd,
    trades: n,
    minTradeUsd,
  };
}

/** Context window for CVD: the primary window, capped at the trade buffer's reach. */
function cvdWindow(w: OiWindow, bufferMs: number): { ms: number; label: string } {
  const ms = OI_WINDOW_MS[w];
  return ms <= bufferMs ? { ms, label: w } : { ms: bufferMs, label: `last ${duration(bufferMs)}` };
}

/** Adds the context lines to the candidates' data (in place). A failure leaves a reason, never a guess. */
export async function enrichOpenInterest(
  candidates: Candidate[],
  source: OiContextSource,
  history: Pick<SnapshotHistory, 'series'>,
  now: number,
): Promise<void> {
  await Promise.all(
    candidates.map(async (c) => {
      const d = c.data as OpenInterestData;
      const w = d.primaryWindow;
      const ms = OI_WINDOW_MS[w];
      const [vol, liq] = await Promise.all([
        volumeRatio(source, history.series(d.exchange, d.symbol), d.exchange, d.symbol, w, now).catch(
          (err: Error): OiVolumeRatio => ({
            available: false,
            reason: `candle query failed: ${err.message}`,
          }),
        ),
        source
          .liquidations(d.exchange, d.symbol, now - ms, now)
          .then((l): OiLiquidations => {
            if (l.feed === 'none')
              return { available: false, reason: 'no public liquidation feed on this exchange' };
            return {
              available: true,
              window: w,
              longUsd: l.longUsd,
              shortUsd: l.shortUsd,
              count: l.count,
              coveragePct: Math.min(100, (l.coveredMinutes / (ms / MIN)) * 100),
              feed: l.feed,
            };
          })
          .catch((err: Error): OiLiquidations => ({
            available: false,
            reason: `query failed: ${err.message}`,
          })),
      ]);
      const cw = cvdWindow(w, source.tradeWindowMs());
      d.oiVolume = vol;
      d.liquidations = liq;
      d.cvd = cvdOf(
        source.trades(d.exchange, d.symbol),
        cw.ms,
        cw.label,
        now,
        source.minTradeUsd(d.exchange, d.symbol),
      );
    }),
  );
}

// --- Message ------------------------------------------------------------------------------------

const signed = (v: number, digits: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(digits)}`;

function windowLine(w: OiWindow, r: WindowResult): string {
  if (!r.available) return `${w}: ${r.reason === 'warming_up' ? 'warming up' : 'no data'}`;
  const z =
    r.z != null
      ? ` · z <b>${signed(r.z, 1)}</b>${r.typicalPct != null ? ` (typical ±${r.typicalPct.toFixed(2)} %)` : ''}`
      : r.zNote === 'no_variation'
        ? ' · z: no variation in history'
        : r.zNote === 'warming_up'
          ? ' · z warming up'
          : '';
  const sigma = r.priceSigma != null ? ` (${signed(r.priceSigma, 1)}σ)` : '';
  return `${w}: OI <b>${pct(r.changePct, 1)}</b> (${r.changeBase >= 0 ? '+' : '−'}${compact(Math.abs(r.changeBase))} coins, ${r.changeUsd >= 0 ? '+' : '−'}${usd(r.changeUsd)})${z} · price ${pct(r.priceChangePct, 1)}${sigma}`;
}

function contextLines(d: OpenInterestData): string[] {
  const lines: string[] = [];
  const v = d.oiVolume;
  if (v)
    lines.push(
      v.available
        ? `ΔOI ÷ volume: <b>${(v.ratio * 100).toFixed(1)} %</b> over ${v.spanMinutes} min (OI ${v.oiChangeBase >= 0 ? '+' : '−'}${compact(Math.abs(v.oiChangeBase))} vs ${compact(v.volumeBase)} coins traded; high = positions built, low = churn)`
        : `ΔOI ÷ volume: ${esc(v.reason)}`,
    );
  const c = d.cvd;
  if (c)
    lines.push(
      c.available
        ? `CVD ${esc(c.window)}: <b>${c.netUsd >= 0 ? '+' : '−'}${usd(c.netUsd)}</b> (buys ${usd(c.buyUsd)}, sells ${usd(c.sellUsd)}; ${c.trades} trades of ${usd(c.minTradeUsd)} or more only)`
        : `CVD: ${esc(c.reason)}`,
    );
  const l = d.liquidations;
  if (l)
    lines.push(
      l.available
        ? `Liquidations ${esc(l.window)}: longs ${usd(l.longUsd)}, shorts ${usd(l.shortUsd)} (${l.count}; feed connected ${l.coveragePct.toFixed(0)} % of the time${l.feed === 'sampled' ? '; the exchange sends a sample, so this undercounts' : ''})`
        : `Liquidations: ${esc(l.reason)}`,
    );
  const a = d.aggregate;
  if (a)
    lines.push(
      `All exchanges ${a.window}: median OI <b>${pct(a.medianPct, 1)}</b> · ${a.rising} rising, ${a.falling} falling of ${a.exchanges} (${a.legs.map((x) => `${esc(exchangeName(x.exchange))} ${pct(x.changePct, 1)}`).join(', ')})`,
    );
  return lines;
}

export function formatOpenInterest(
  signal: { data: Record<string, unknown> },
  status: Parameters<typeof footer>[0],
): string {
  const d = signal.data as OpenInterestData;
  const primary = d.windows[d.primaryWindow] as Available;
  const head = `${d.direction === 'UP' ? '📈 <b>OI rising</b>' : '📉 <b>OI falling</b>'} · ${link(d.symbol, d.url)} · ${esc(exchangeName(d.exchange))}`;
  const scenario = primary.scenario ? OI_SCENARIOS[primary.scenario] : null;
  const basis = d.thresholdBasis
    ? `Signal on: ${BASIS_TEXT[d.thresholdBasis]}${d.thresholdBasis === 'both' || d.thresholdBasis === 'zscore' ? ` (z ≥ ${d.zThreshold})` : ''}${d.volatility1mPct != null ? ` · volatility ${d.volatility1mPct.toFixed(3)} %/min (24 h)` : ''}`
    : '';
  return [
    head,
    ...OI_WINDOWS.map((w) => windowLine(w, d.windows[w])),
    basis,
    `OI now ${compact(d.openInterest)} coins (${usd(d.openInterestUsd)}) · was ${compact(primary.previous)} ${d.primaryWindow} ago`,
    `Price ${price(d.price)} · funding ${rate(d.fundingRate)} / ${d.fundingIntervalHours ?? '—'} h · 24 h turnover ${usd(d.turnover24h)}`,
    ...contextLines(d),
    `Long/short ratio: not collected in this version`,
    scenario ? `Scenario ${primary.scenario}: <b>${esc(scenario.label)}</b>. ${esc(scenario.reading)}` : '',
    `<i>Every open contract has a long and a short side; OI growth alone does not mean new longs.</i>`,
    d.oiNote ? `<i>Note: ${esc(d.oiNote)}.</i>` : '',
    footer(status),
  ]
    .filter(Boolean)
    .join('\n');
}

export function createOpenInterestScanner(
  deps: OiDeps,
  context: OiContextSource | null = null,
): ScannerDefinition<OpenInterestSettings> {
  return {
    id: 'open-interest',
    intervalMs: 30_000,
    async evaluate(view, settings, now) {
      const result = evaluateOpenInterest(view, settings, deps, now);
      if (context) await enrichOpenInterest(result.candidates, context, deps.history, now);
      return result;
    },
    format: formatOpenInterest,
    // The signal shows one window; the strategies need each one (B3: 30 m and 1 h).
    triggerParts(c, settings) {
      const d = c.data as OpenInterestData;
      return windowChoices(d.windows, settings).map((x) => ({
        key: `${d.exchange}:${d.symbol}:OI_${x.dir}:${x.w}`,
        strength: x.ratio,
        direction: x.dir === 'UP' ? 'OI_UP' : 'OI_DOWN',
        value: (d.windows[x.w] as Available).changePct,
      }));
    },
    significantChange(prev, next, settings) {
      const a = prev.data as OpenInterestData;
      const b = next.data as OpenInterestData;
      if (a.primaryWindow !== b.primaryWindow) return true;
      return (
        Math.abs(next.value - prev.value) / Math.max(Math.abs(prev.value), 1e-9) >=
        settings.significantChangePct / 100
      );
    },
  };
}
