import {
  adaptiveStrength,
  consensusEdge,
  consensusPrice,
  executablePremium,
  fairPriceMetrics,
  funding24h,
  robustZ,
  typicalMove,
  type Baseline,
  type ConsensusQuote,
  type ZScore,
} from '@mip/analytics';
import {
  QUOTE_RATE_MAX_AGE_MS,
  type BaselineScore,
  type FairPriceConsensus,
  type FairPriceData,
  type FairPriceSettings,
  type QuoteRate,
  type RiskAssessment,
} from '@mip/core';
import { esc, exchangeName, footer, link, pct, price, rate, usd } from '../format.js';
import { val, type MarketView, type ViewRow } from '../view.js';
import {
  passesCommonFilters,
  type Candidate,
  type EvaluationResult,
  type ScannerDefinition,
} from './types.js';

export type { FairPriceData, RiskAssessment };

/**
 * Heuristic risk level from conditions that make a fair-price deviation hard to trade or
 * likely to persist: 0–1 reasons = low, 2 = medium, 3+ = high.
 */
export function assessRisk(x: {
  deviationPct: number;
  spreadPct: number | null;
  topOfBookUsd: number | null;
  fairVsIndexPct: number | null;
  fairIndexWarnPct: number;
  fundingRate: number | null;
  turnover24h: number | null;
}): RiskAssessment {
  const reasons: string[] = [];
  if (x.spreadPct !== null && x.spreadPct > 0.3) reasons.push(`wide spread (${x.spreadPct.toFixed(2)} %)`);
  if (x.topOfBookUsd !== null && x.topOfBookUsd < 5_000) reasons.push('thin book at the best level');
  if (x.fairVsIndexPct !== null && Math.abs(x.fairVsIndexPct) >= x.fairIndexWarnPct)
    reasons.push('fair price far from index');
  if (x.fundingRate !== null && Math.abs(x.fundingRate) >= 0.001) reasons.push('extreme funding');
  if (Math.abs(x.deviationPct) >= 3)
    reasons.push('very large deviation (often an illiquid or halted market)');
  if (x.turnover24h !== null && x.turnover24h < 5_000_000) reasons.push('low 24 h volume');
  return { level: reasons.length >= 3 ? 'high' : reasons.length === 2 ? 'medium' : 'low', reasons };
}

/** 5-minute baseline buckets per hour (minBaselineHours → samples). */
const SAMPLES_PER_HOUR = 12;

/** The instrument's own premium and consensus history (the engine's quote BaselineBook). */
export interface FairPriceBaselines {
  premium(exchange: string, symbol: string, side: 'ask' | 'bid', days: number): Baseline | null;
  consensus(
    legs: readonly { exchange: string; symbol: string; multiplier: number }[],
    target: { exchange: string; symbol: string },
    side: 'long' | 'short',
    days: number,
    minVenues: number,
  ): Baseline | null;
}

export interface FairPriceDeps {
  /** Null while the book is loading: z-scores are then "warming up". */
  baselines: FairPriceBaselines | null;
  /** Latest USDC/USDT rate, for Hyperliquid's USDC prices; null when missing. */
  quoteRate: () => QuoteRate | null;
}

const NO_DEPS: FairPriceDeps = { baselines: null, quoteRate: () => null };

type Direction = 'LONG' | 'SHORT';

/** Score against a baseline: z oriented so that positive = the direction's unusual side. */
function score(
  value: number | null,
  baseline: Baseline | null,
  minSamples: number,
  orient: 1 | -1,
): { z: ZScore; out: BaselineScore } {
  if (value === null)
    return {
      z: { available: false, reason: 'warming_up' },
      out: { z: null, zNote: 'no_book', medianPct: null, typicalPct: null },
    };
  const raw = robustZ(value, baseline, minSamples);
  const z: ZScore = raw.available ? { available: true, z: orient * raw.z } : raw;
  return {
    z,
    out: {
      z: raw.available ? raw.z : null,
      zNote: raw.available ? null : raw.reason,
      medianPct: baseline ? baseline.median : null,
      typicalPct: baseline && baseline.mad > 0 ? typicalMove(baseline) : null,
    },
  };
}

interface VenueQuote extends ConsensusQuote {
  exchange: string;
  converted: boolean;
}

/**
 * Per asset: every venue's best quote per asset unit (price ÷ multiplier). `usdt` converts USDC
 * quotes with the USDC/USDT rate (venues without a rate are left out); `raw` does not convert,
 * matching the stored history the consensus baseline is built from.
 */
function assetQuotes(
  rows: readonly ViewRow[],
  rate: QuoteRate | null,
): { usdt: VenueQuote[]; raw: VenueQuote[] } {
  const usdt: VenueQuote[] = [];
  const raw: VenueQuote[] = [];
  for (const r of rows) {
    const bid = val(r.fields.bid);
    const ask = val(r.fields.ask);
    const bidSize = val(r.fields.bidSize);
    const askSize = val(r.fields.askSize);
    if (bid === null || ask === null || bidSize === null || askSize === null || !(bid > 0) || ask < bid)
      continue;
    const m = r.instrument?.multiplier || 1;
    const depthUsd = (bid * bidSize + ask * askSize) / 2;
    const key = `${r.exchange}:${r.symbol}`;
    raw.push({ key, exchange: r.exchange, bid: bid / m, ask: ask / m, depthUsd, converted: false });
    const usdc = r.instrument?.quote === 'USDC';
    if (usdc && !rate) continue;
    const fx = usdc ? rate!.rate : 1;
    usdt.push({
      key,
      exchange: r.exchange,
      bid: (bid / m) * fx,
      ask: (ask / m) * fx,
      depthUsd: depthUsd * fx,
      converted: usdc,
    });
  }
  return { usdt, raw };
}

export function evaluateFairPrice(
  view: MarketView,
  s: FairPriceSettings,
  deps: FairPriceDeps = NO_DEPS,
  now: number = view.ts,
): EvaluationResult {
  const candidates: Candidate[] = [];
  const warnings: string[] = [];
  let evaluated = 0;
  let missing = 0;
  const minSamples = s.minBaselineHours * SAMPLES_PER_HOUR;
  let rate = deps.quoteRate();
  if (rate && now - rate.ts > QUOTE_RATE_MAX_AGE_MS) rate = null;
  let usdcSkipped = false;
  // Consensus inputs once per asset.
  const quotesByAsset = new Map<string, { usdt: VenueQuote[]; raw: VenueQuote[] }>();
  if (s.minConsensusEdgePct > 0 || s.hyperliquid.minConsensusEdgePct > 0)
    for (const [id, rows] of view.byAsset)
      if (rows.length > 1) quotesByAsset.set(id, assetQuotes(rows, rate));

  for (const row of view.rows) {
    const assetCode = row.asset?.symbol ?? row.instrument?.asset ?? row.symbol;
    if (!passesCommonFilters(s, row.exchange, assetCode)) continue;
    evaluated++;
    const f = row.fields;
    const last = val(f.last);
    const mark = val(f.mark);
    // Stale or missing data never produces a signal.
    if (last === null || mark === null) {
      missing++;
      continue;
    }
    const bid = val(f.bid);
    const ask = val(f.ask);
    const m = fairPriceMetrics({
      last,
      mark,
      index: val(f.index),
      bid,
      ask,
      bidSize: val(f.bidSize),
      askSize: val(f.askSize),
    });
    if (!m) continue;
    const t = row.exchange === 'hyperliquid' ? s.hyperliquid : s;
    const thresholds = {
      minDeviationPct: t.minDeviationPct,
      minExecutableEdgePct: t.minExecutableEdgePct,
      minConsensusEdgePct: t.minConsensusEdgePct,
    };

    // 1. Deviation from its own mark (the specified metric), floors as before; Phase 2B adds the
    // z-score of the executable premium against the instrument's own premium.
    const devStrength = t.minDeviationPct > 0 ? Math.abs(m.deviationPct) / t.minDeviationPct : Infinity;
    const edgeStrength = !s.requireExecutable
      ? Infinity
      : m.executableEdgePct === null
        ? 0
        : t.minExecutableEdgePct > 0
          ? m.executableEdgePct / t.minExecutableEdgePct
          : m.executableEdgePct >= 0
            ? Infinity
            : 0;
    const rawAbs = Math.min(devStrength, edgeStrength);
    // Both thresholds switched off (0): every instrument qualifies at strength 1, never "high".
    const markAbs = Number.isFinite(rawAbs) ? rawAbs : 1;
    const prem = executablePremium(mark, bid, ask);
    const premSide = m.direction === 'LONG' ? 'ask' : 'bid';
    const premPct = premSide === 'ask' ? prem.askPct : prem.bidPct;
    const premBaseline =
      deps.baselines && premPct !== null
        ? deps.baselines.premium(row.exchange, row.symbol, premSide, s.baselineDays)
        : null;
    // A LONG premium is unusual when the ask is far BELOW its normal level (negative z).
    const premScore = score(premPct, premBaseline, minSamples, m.direction === 'LONG' ? -1 : 1);
    const markAdaptive = adaptiveStrength({
      mode: s.thresholdMode,
      absRatio: markAbs,
      z: premScore.z,
      zThreshold: s.zThreshold,
      absoluteWhileWarmingUp: s.absoluteWhileWarmingUp,
    });

    // 2. Executable price vs the other venues' consensus (leave-one-out).
    const key = `${row.exchange}:${row.symbol}`;
    const aq = row.asset ? quotesByAsset.get(row.asset.id) : undefined;
    const own = aq?.usdt.find((q) => q.key === key);
    const ownRaw = aq?.raw.find((q) => q.key === key);
    if (aq && !own && ownRaw && row.instrument?.quote === 'USDC') usdcSkipped = true;
    const cons =
      own && t.minConsensusEdgePct > 0 ? consensusPrice(aq!.usdt, s.minConsensusVenues, key) : null;
    const consRaw = cons && ownRaw ? consensusPrice(aq!.raw, s.minConsensusVenues, key) : null;
    const edges = cons ? consensusEdge(own!.bid, own!.ask, cons.price) : null;
    const edgesRaw = consRaw ? consensusEdge(ownRaw!.bid, ownRaw!.ask, consRaw.price) : null;
    const legsOf = () =>
      (view.byAsset.get(row.asset!.id) ?? []).map((r) => ({
        exchange: r.exchange,
        symbol: r.symbol,
        multiplier: r.instrument?.multiplier || 1,
      }));
    const consensusFor = (dir: Direction) => {
      if (!cons || !edges) return null;
      const side = dir === 'LONG' ? 'long' : 'short';
      const edgePct = dir === 'LONG' ? edges.longPct : edges.shortPct;
      const rawEdge = edgesRaw ? (dir === 'LONG' ? edgesRaw.longPct : edgesRaw.shortPct) : null;
      const baseline =
        deps.baselines && rawEdge !== null
          ? deps.baselines.consensus(
              legsOf(),
              { exchange: row.exchange, symbol: row.symbol },
              side,
              s.baselineDays,
              s.minConsensusVenues,
            )
          : null;
      // The z-score compares like with like: the unconverted edge against the unconverted history.
      const sc = score(rawEdge, baseline, minSamples, 1);
      const adaptive = adaptiveStrength({
        mode: s.thresholdMode,
        absRatio: edgePct / t.minConsensusEdgePct,
        z: sc.z,
        zThreshold: s.zThreshold,
        absoluteWhileWarmingUp: s.absoluteWhileWarmingUp,
      });
      const data: FairPriceConsensus = {
        ...sc.out,
        price: cons.price,
        venues: cons.venues,
        edgePct,
        bid: own!.bid,
        ask: own!.ask,
        legs: aq!.usdt
          .filter((q) => q.key !== key)
          .map((q) => ({
            exchange: q.exchange,
            mid: (q.bid + q.ask) / 2,
            depthUsd: q.depthUsd,
            converted: q.converted,
          })),
        conversion:
          rate && aq!.usdt.some((q) => q.converted)
            ? `1 USDC = ${rate.rate.toFixed(5)} USDT (${rate.source})`
            : null,
      };
      return { adaptive, data };
    };

    const fundingRate = val(f.fundingRate);
    const interval = val(f.fundingIntervalHours);
    const f24 = fundingRate !== null && interval !== null ? funding24h(fundingRate, interval) : null;
    const funding24hPct = f24 === null ? null : f24 * 100;
    const turnover = val(f.turnover24h);
    if (s.minTurnover24hUsd > 0 && (turnover === null || turnover < s.minTurnover24hUsd)) continue;
    if (m.spreadPct !== null && m.spreadPct > s.maxSpreadPct) continue;

    for (const dir of ['LONG', 'SHORT'] as const) {
      const markStrength = dir === m.direction ? (markAdaptive?.strength ?? 0) : 0;
      const c = consensusFor(dir);
      const consStrength = c?.adaptive?.strength ?? 0;
      const strength = Math.max(markStrength, consStrength);
      if (strength < s.resolveRatio) continue;
      const topOfBookUsd =
        dir === 'LONG'
          ? ask !== null && val(f.askSize) !== null
            ? ask * val(f.askSize)!
            : null
          : bid !== null && val(f.bidSize) !== null
            ? bid * val(f.bidSize)!
            : null;
      if (s.minTopOfBookUsd > 0 && (topOfBookUsd === null || topOfBookUsd < s.minTopOfBookUsd)) continue;
      const basis: FairPriceData['basis'] =
        markStrength >= 1 && consStrength >= 1 ? 'both' : markStrength >= consStrength ? 'mark' : 'consensus';
      const thresholdBasis = (basis === 'consensus' ? c?.adaptive?.basis : markAdaptive?.basis) ?? null;
      const fundingAligned =
        s.fundingAlignment &&
        funding24hPct !== null &&
        (dir === 'LONG'
          ? funding24hPct <= -s.fundingAlignMin24hPct
          : funding24hPct >= s.fundingAlignMin24hPct);
      const premiumDir = dir === m.direction ? premScore.out : score(null, null, 0, 1).out;
      const lev = row.instrument?.maxLeverage;
      const data: FairPriceData = {
        exchange: row.exchange,
        symbol: row.symbol,
        asset: assetCode,
        url: row.instrument?.url ?? null,
        last,
        mark,
        index: val(f.index),
        indexKind: row.instrument?.indexKind ?? 'index',
        bid,
        ask,
        deviationPct: m.deviationPct,
        executableEdgePct:
          dir === m.direction
            ? m.executableEdgePct
            : dir === 'LONG'
              ? ask === null
                ? null
                : ((mark - ask) / mark) * 100
              : bid === null
                ? null
                : ((bid - mark) / mark) * 100,
        fairVsIndexPct: m.fairVsIndexPct,
        fairIndexWarning: m.fairVsIndexPct !== null && Math.abs(m.fairVsIndexPct) >= s.fairIndexWarnPct,
        spreadPct: m.spreadPct,
        topOfBookUsd,
        turnover24h: turnover,
        fundingRate,
        fundingIntervalHours: interval,
        nextFundingTime: val(f.nextFundingTime),
        maxLeverage: lev?.available ? lev.value : null,
        maxLeverageNote:
          lev && !lev.available
            ? lev.reason === 'requires_api_key'
              ? 'needs an API key'
              : 'not published'
            : null,
        quote: row.instrument?.quote ?? 'USDT',
        risk: assessRisk({
          deviationPct: m.deviationPct,
          spreadPct: m.spreadPct,
          topOfBookUsd,
          fairVsIndexPct: m.fairVsIndexPct,
          fairIndexWarnPct: s.fairIndexWarnPct,
          fundingRate,
          turnover24h: turnover,
        }),
        basis,
        direction: dir,
        thresholdBasis,
        zThreshold: s.zThreshold,
        premium: {
          ...premiumDir,
          side: dir === 'LONG' ? 'ask' : 'bid',
          pct: dir === 'LONG' ? prem.askPct : prem.bidPct,
        },
        consensus: c?.data ?? null,
        funding24hPct,
        fundingAligned,
        thresholds,
      };
      const zText = (z: number | null) => (z === null ? '' : ` (z ${z >= 0 ? '+' : ''}${z.toFixed(1)})`);
      const what =
        basis === 'consensus'
          ? `${dir === 'LONG' ? 'ask' : 'bid'} ${pct(dir === 'LONG' ? -c!.data.edgePct : c!.data.edgePct)} vs ${c!.data.venues}-venue consensus${zText(c!.data.z)}`
          : `market ${pct(m.deviationPct)} vs fair${zText(premiumDir.z)}${basis === 'both' ? ' and vs consensus' : ''}`;
      candidates.push({
        key: `${row.exchange}:${row.symbol}:${dir}`,
        exchange: row.exchange,
        symbol: row.symbol,
        asset: assetCode,
        direction: dir,
        // Always the specified deviation (the dashboard's column); the consensus gap is in the data.
        value: m.deviationPct,
        title: `${dir} ${row.symbol} on ${exchangeName(row.exchange)}: ${what}${fundingAligned ? ' · in line with funding' : ''}`,
        data,
        strength,
        normalOnly: fundingAligned
          ? `in line with funding (${funding24hPct! >= 0 ? '+' : ''}${funding24hPct!.toFixed(3)} % per 24 h)`
          : null,
      });
    }
  }
  if (view.staleExchanges.length > 0)
    warnings.push(`no fresh data from: ${view.staleExchanges.map(exchangeName).join(', ')}`);
  if (evaluated > 0 && missing / evaluated > 0.2)
    warnings.push(`${missing} of ${evaluated} instruments lack a fresh last or mark price`);
  if (!deps.baselines && s.thresholdMode !== 'absolute')
    warnings.push('Fair Price baselines are still loading: z-scores are warming up');
  if (usdcSkipped)
    warnings.push('USDC/USDT rate unavailable: Hyperliquid (USDC) left out of the cross-exchange consensus');
  return { candidates, evaluated, warnings };
}

const BASIS_TEXT: Record<string, string> = {
  absolute: 'fixed threshold',
  zscore: 'z-score',
  both: 'z-score and fixed floor',
  absolute_warming_up: 'fixed threshold (baseline warming up)',
};

const zLine = (x: BaselineScore, zThreshold: number | undefined): string =>
  x.z !== null
    ? `z ${x.z >= 0 ? '+' : ''}${x.z.toFixed(1)}${zThreshold ? ` (threshold ${zThreshold})` : ''}, normal ${pct(x.medianPct, 3)} ± ${pct(x.typicalPct, 3)}`
    : x.zNote === 'no_variation'
      ? 'z-score: no variation in its history'
      : x.zNote === 'no_book'
        ? 'z-score: no quote'
        : 'z-score: baseline warming up';

export function formatFairPrice(
  signal: { data: Record<string, unknown> },
  status: Parameters<typeof footer>[0],
): string {
  const d = signal.data as FairPriceData;
  const long = (d.direction ?? (d.deviationPct < 0 ? 'LONG' : 'SHORT')) === 'LONG';
  const head = `${long ? '🟢 <b>LONG</b>' : '🔴 <b>SHORT</b>'} · ${link(d.symbol, d.url)} · ${esc(exchangeName(d.exchange))}`;
  const indexLabel = d.indexKind === 'oracle' ? 'Oracle' : 'Index';
  const c = d.consensus;
  const lines = [
    head,
    d.basis
      ? `Fired on: <b>${d.basis === 'both' ? 'its own fair price and the other exchanges' : d.basis === 'mark' ? 'its own fair price' : 'the other exchanges (consensus)'}</b>${d.thresholdBasis ? ` · ${BASIS_TEXT[d.thresholdBasis] ?? d.thresholdBasis}` : ''}`
      : '',
    `Market <b>${price(d.last)}</b> vs fair <b>${price(d.mark)}</b> → <b>${pct(d.deviationPct)}</b>`,
    `Fair vs ${indexLabel.toLowerCase()} (${price(d.index)}): ${pct(d.fairVsIndexPct)}${d.fairIndexWarning ? ' ⚠️ fair price far from index' : ''}`,
    `Executable now: ${long ? `ask ${price(d.ask)}` : `bid ${price(d.bid)}`} (${pct(d.executableEdgePct)} edge vs fair)`,
    d.premium
      ? `Premium (${d.premium.side} vs mark) ${pct(d.premium.pct, 3)} · ${zLine(d.premium, d.zThreshold)}`
      : '',
    c
      ? `Consensus of ${c.venues} other exchange${c.venues === 1 ? '' : 's'} (depth-weighted median mid): <b>${price(c.price)}</b> · ${long ? 'ask' : 'bid'} ${long ? 'below' : 'above'} it by <b>${pct(c.edgePct)}</b> · ${zLine(c, d.zThreshold)}`
      : d.basis
        ? 'Consensus: not available (too few other exchanges with a fresh book)'
        : '',
    c?.conversion ? `<i>${esc(c.conversion)}</i>` : '',
    d.quote === 'USDC' ? '<i>Prices on this market are in USDC.</i>' : '',
    `Best-level liquidity ${usd(d.topOfBookUsd)} · spread ${pct(d.spreadPct)} · 24 h turnover ${usd(d.turnover24h)}`,
    `Funding ${rate(d.fundingRate)} / ${d.fundingIntervalHours ?? '—'} h${
      d.funding24hPct !== undefined && d.funding24hPct !== null ? ` (${pct(d.funding24hPct, 3)}/24 h)` : ''
    }${
      d.nextFundingTime
        ? ` · next in ${Math.max(0, Math.round((d.nextFundingTime - status.updatedAt) / 60_000))} min`
        : ''
    }`,
    d.fundingAligned
      ? 'ℹ️ <b>In line with funding</b>: the funding rate already prices this discount/premium, so it is kept at normal importance.'
      : '',
    `Max leverage: ${d.maxLeverage !== null ? `${d.maxLeverage}×` : (d.maxLeverageNote ?? '—')}`,
    `Risk: <b>${d.risk.level}</b>${d.risk.reasons.length ? ` (${esc(d.risk.reasons.join('; '))})` : ''}`,
    footer(status),
  ];
  return lines.filter(Boolean).join('\n');
}

export function createFairPriceScanner(deps: FairPriceDeps): ScannerDefinition<FairPriceSettings> {
  return {
    id: 'fair-price',
    intervalMs: 1_000,
    evaluate: (view, settings, now) => evaluateFairPrice(view, settings, deps, now),
    format: formatFairPrice,
  };
}

/** Without baselines or a quote rate (tests, tools). */
export const fairPriceScanner = createFairPriceScanner(NO_DEPS);
