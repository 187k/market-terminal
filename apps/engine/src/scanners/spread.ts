import {
  adaptiveStrength,
  funding24h,
  grossSpreadPct,
  mean,
  profit,
  robustZ,
  typicalMove,
  vwap,
  type Baseline,
  type ZScore,
} from '@mip/analytics';
import {
  QUOTE_RATE_MAX_AGE_MS,
  type ExchangeId,
  type Field,
  type QuoteRate,
  type SpreadData,
  type SpreadExecution,
  type SpreadLeg,
  type SpreadSettings,
  type LeadLagStats,
} from '@mip/core';
import { DEFAULT_FEES_ONLY, type FeeLookup } from '../fees.js';
import { laggingLegNote } from '../lead-lag-book.js';
import { esc, exchangeName, footer, link, pct, price, rate, usd } from '../format.js';
import { val, type MarketView, type ViewRow } from '../view.js';
import {
  passesCommonFilters,
  type Candidate,
  type EvaluationResult,
  type ScannerDefinition,
} from './types.js';

export type { SpreadData, SpreadExecution, SpreadLeg };

/** Order-book access for VWAP; the engine passes a rate-limited, cached REST fetcher. */
export interface DepthSource {
  fetch(
    exchange: ExchangeId,
    symbol: string,
    contractSize: number,
  ): Promise<{ bids: [number, number][]; asks: [number, number][] }>;
}

const fieldTs = (f: Field<number>) => (f.available ? f.ts : 0);

/** Feed delay of an exchange (median and p95 over the last minute), from the collector's health. */
export interface ExchangeLatency {
  latencyMs: number | null;
  latencyP95Ms: number | null;
}

/** The venue pair's own gap history (the engine's quote BaselineBook). */
export interface SpreadBaselines {
  pairGap(
    buy: { exchange: string; symbol: string; multiplier: number },
    sell: { exchange: string; symbol: string; multiplier: number },
    days: number,
  ): Baseline | null;
}

/** Optional Phase 2C inputs; without them the scanner behaves as before 2C. */
export interface SpreadExtras {
  baselines?: () => SpreadBaselines | null;
  quoteRate?: () => QuoteRate | null;
  latency?: () => Partial<Record<ExchangeId, ExchangeLatency>>;
  fees?: FeeLookup;
  /** Stage 7, 4.4: per-coin lead-lag statistics; a leg that usually trails is named in the risk notes. */
  leadLag?: () => { stats(assetId: string): LeadLagStats | null } | null;
}

/** 5-minute baseline buckets per hour (minBaselineHours → samples). */
const SAMPLES_PER_HOUR = 12;

/**
 * One exchange's quote per asset unit. `fx` (USDT per USDC) converts a USDC-quoted contract so it
 * compares with USDT contracts; without it the prices stay as quoted.
 */
export function legOf(row: ViewRow, fx: number | null = null): SpreadLeg | null {
  const f = row.fields;
  const rb = val(f.bid);
  const ra = val(f.ask);
  if (rb === null || ra === null || rb <= 0 || ra <= 0 || rb >= ra) return null;
  const usdc = row.instrument?.quote === 'USDC';
  const k = usdc && fx !== null ? fx : 1;
  const bid = rb * k;
  const ask = ra * k;
  const m = row.instrument?.multiplier ?? 1;
  const rateV = val(f.fundingRate);
  const interval = val(f.fundingIntervalHours);
  const bs = val(f.bidSize);
  const as = val(f.askSize);
  return {
    exchange: row.exchange,
    symbol: row.symbol,
    url: row.instrument?.url ?? null,
    quote: row.instrument?.quote ?? 'USDT',
    multiplier: m,
    contractSize: row.instrument?.contractSize ?? 1,
    bid: bid / m,
    ask: ask / m,
    rawBid: rb,
    rawAsk: ra,
    bidSizeAsset: bs === null ? null : bs * m,
    askSizeAsset: as === null ? null : as * m,
    mark: val(f.mark),
    index: val(f.index),
    indexKind: row.instrument?.indexKind ?? 'index',
    fundingRate: rateV,
    fundingIntervalHours: interval,
    funding24h: rateV !== null && interval !== null ? funding24h(rateV, interval) : null,
    turnover24h: val(f.turnover24h),
    quoteTs: Math.min(fieldTs(f.bid), fieldTs(f.ask)),
    fx: usdc && fx !== null ? fx : null,
  };
}

/** Best ordered pair (buy at the lowest ask, sell at the highest bid) on two different exchanges. */
export function bestPair(
  legs: SpreadLeg[],
  allowMixedQuotes: boolean,
): { buy: SpreadLeg; sell: SpreadLeg; grossPct: number } | null {
  let best: { buy: SpreadLeg; sell: SpreadLeg; grossPct: number } | null = null;
  for (const buy of legs)
    for (const sell of legs) {
      if (buy.exchange === sell.exchange) continue;
      if (!allowMixedQuotes && buy.quote !== sell.quote) continue;
      const g = grossSpreadPct(buy.ask, sell.bid);
      if (g !== null && (!best || g > best.grossPct)) best = { buy, sell, grossPct: g };
    }
  return best;
}

async function execute(
  depth: DepthSource,
  buy: SpreadLeg,
  sell: SpreadLeg,
  qty: number,
): Promise<SpreadExecution> {
  try {
    const [bb, sb] = await Promise.all([
      depth.fetch(buy.exchange, buy.symbol, buy.contractSize),
      depth.fetch(sell.exchange, sell.symbol, sell.contractSize),
    ]);
    // Books are per base unit of each contract: convert the asset quantity, then back to asset prices.
    const b = vwap(bb.asks, qty / buy.multiplier);
    const s = vwap(sb.bids, qty / sell.multiplier);
    // Same units as the legs: per asset unit, USDC converted where the leg was (fx).
    const buyVwap = b ? (b.vwap / buy.multiplier) * (buy.fx ?? 1) : null;
    const sellVwap = s ? (s.vwap / sell.multiplier) * (sell.fx ?? 1) : null;
    return {
      buyVwap,
      sellVwap,
      buyComplete: b?.complete ?? false,
      sellComplete: s?.complete ?? false,
      buySlippagePct: buyVwap === null ? null : ((buyVwap - buy.ask) / buy.ask) * 100,
      sellSlippagePct: sellVwap === null ? null : ((sell.bid - sellVwap) / sell.bid) * 100,
      error: null,
    };
  } catch (err) {
    return {
      buyVwap: null,
      sellVwap: null,
      buyComplete: false,
      sellComplete: false,
      buySlippagePct: null,
      sellSlippagePct: null,
      error: (err as Error).message,
    };
  }
}

/**
 * How far a spread is past its open thresholds: the weaker of gross ÷ `minGrossSpreadPct` and,
 * for a positive `minNetSpreadPct`, net ÷ it (a non-positive net threshold is a pass/fail check).
 */
export function spreadStrength(
  grossPct: number,
  netPct: number,
  s: Pick<SpreadSettings, 'minGrossSpreadPct' | 'minNetSpreadPct'>,
): number {
  const gross = s.minGrossSpreadPct > 0 ? grossPct / s.minGrossSpreadPct : 1;
  const net = s.minNetSpreadPct > 0 ? netPct / s.minNetSpreadPct : netPct >= s.minNetSpreadPct ? Infinity : 0;
  return Math.min(gross, net);
}

export async function evaluateSpread(
  view: MarketView,
  s: SpreadSettings,
  depth: DepthSource,
  extras: SpreadExtras = {},
  now: number = view.ts,
): Promise<EvaluationResult> {
  const candidates: Candidate[] = [];
  const warnings: string[] = [];
  let evaluated = 0;
  let rate = extras.quoteRate?.() ?? null;
  if (rate && now - rate.ts > QUOTE_RATE_MAX_AGE_MS) rate = null;
  const latency = extras.latency?.() ?? {};
  const fees = extras.fees ?? DEFAULT_FEES_ONLY;
  const baselines = extras.baselines?.() ?? null;
  const minSamples = s.minBaselineHours * SAMPLES_PER_HOUR;
  const withLatency = (l: SpreadLeg): SpreadLeg => {
    const lat = latency[l.exchange];
    const latencyMs = lat?.latencyMs ?? null;
    const latencyP95Ms = lat?.latencyP95Ms ?? null;
    return {
      ...l,
      latencyMs,
      latencyP95Ms,
      lowReliability: latencyP95Ms === null || latencyP95Ms > s.lowReliabilityLatencyMs,
    };
  };
  for (const [assetId, rows] of view.byAsset) {
    const assetCode = rows[0]?.asset?.symbol ?? assetId;
    if (!passesCommonFilters(s, null, assetCode)) continue;
    const legs = rows
      .filter((r) => s.exchanges.length === 0 || s.exchanges.includes(r.exchange))
      .map((r) => legOf(r, rate?.rate ?? null))
      .filter((l): l is SpreadLeg => l !== null)
      .map(withLatency)
      .filter(
        (l) => s.minTurnover24hUsd <= 0 || (l.turnover24h !== null && l.turnover24h >= s.minTurnover24hUsd),
      );
    if (legs.length < 2) continue;
    evaluated++;
    const pair = bestPair(legs, s.allowMixedQuotes);
    // Down to resolveRatio × the threshold, a pair can keep an open signal alive (hysteresis).
    if (!pair || pair.grossPct < s.minGrossSpreadPct * s.resolveRatio) continue;
    const { buy, sell, grossPct } = pair;
    if (grossPct > s.maxPlausibleSpreadPct) {
      warnings.push(
        `${assetCode}: ${grossPct.toFixed(2)} % gap between ${exchangeName(buy.exchange)} and ${exchangeName(sell.exchange)} quarantined as a probable mapping problem`,
      );
      continue;
    }
    // Quote times are receive times: remove each feed's measured delay to compare event times.
    const correctedSkewMs = Math.abs(
      buy.quoteTs - (buy.latencyMs ?? 0) - (sell.quoteTs - (sell.latencyMs ?? 0)),
    );
    if (correctedSkewMs > s.maxQuoteSkewMs) continue;

    const qty = s.positionUsd / buy.ask;
    const execution = await execute(depth, buy, sell, qty);
    const preliminary: string[] = [];
    if (execution.error)
      preliminary.push(`order book unavailable (${execution.error}); top-of-book prices used`);
    else if (!execution.buyComplete || !execution.sellComplete)
      preliminary.push('visible order book thinner than the position; VWAP covers part of it');
    const buyPrice = execution.buyVwap ?? buy.ask;
    const sellPrice = execution.sellVwap ?? sell.bid;
    const buyFee = fees.taker(buy.exchange, s.takerFees[buy.exchange]);
    const sellFee = fees.taker(sell.exchange, s.takerFees[sell.exchange]);
    const buyFeeRate = buyFee.rate;
    const sellFeeRate = sellFee.rate;
    if (buyFee.source === 'default' || sellFee.source === 'default')
      preliminary.push(
        `fees are default taker rates (configurable), not your account tier: ${[buyFee.source === 'default' ? exchangeName(buy.exchange) : null, sellFee.source === 'default' ? exchangeName(sell.exchange) : null].filter(Boolean).join(', ')}`,
      );
    let fundingCost = 0;
    if (s.holdingHours > 0) {
      if (buy.funding24h === null || sell.funding24h === null)
        preliminary.push('funding not included (rate unavailable)');
      else fundingCost = s.positionUsd * (buy.funding24h - sell.funding24h) * (s.holdingHours / 24);
    }
    const breakdown = profit({ qty, buyPrice, sellPrice, buyFeeRate, sellFeeRate, fundingCost });
    // Phase 2C: the gross gap against this venue pair's own history, compared like with like
    // (unconverted prices, as stored); the fixed gross and net thresholds are the floors.
    const absStrength = spreadStrength(grossPct, breakdown.netPct, s);
    const rawGap = grossSpreadPct(buy.rawAsk / buy.multiplier, sell.rawBid / sell.multiplier);
    const pb = baselines && rawGap !== null ? baselines.pairGap(buy, sell, s.baselineDays) : null;
    const rawZ = rawGap === null ? null : robustZ(rawGap, pb, minSamples);
    const z: ZScore = rawZ ?? { available: false, reason: 'warming_up' };
    const adaptive = adaptiveStrength({
      mode: s.thresholdMode,
      absRatio: absStrength,
      z,
      zThreshold: s.zThreshold,
      absoluteWhileWarmingUp: s.absoluteWhileWarmingUp,
    });
    const strength = adaptive?.strength ?? 0;
    if (strength < s.resolveRatio) continue;

    const mids = legs.map((l) => (l.bid + l.ask) / 2);
    const averagePrice = mean(mids)!;
    const compatibility = [
      'both perpetual contracts (linear)',
      buy.multiplier !== sell.multiplier
        ? `contract units differ (${buy.multiplier}× vs ${sell.multiplier}×); prices normalised per asset unit`
        : 'same contract unit',
      buy.quote === sell.quote
        ? `same quote currency (${buy.quote})`
        : buy.fx || sell.fx
          ? `different quote currencies (${buy.quote} vs ${sell.quote}); USDC converted at ${(buy.fx ?? sell.fx)!.toFixed(5)} USDT`
          : `different quote currencies (${buy.quote} vs ${sell.quote}); not converted`,
      `price check passed (gap below ${s.maxPlausibleSpreadPct} %)`,
    ];
    const reasons: string[] = [];
    if (preliminary.some((p) => p.startsWith('order book') || p.startsWith('visible')))
      reasons.push('depth incomplete');
    if (buy.quote !== sell.quote && !buy.fx && !sell.fx) reasons.push('USDT/USDC basis not included');
    for (const l of [buy, sell])
      if (l.lowReliability)
        reasons.push(
          `low reliability: ${exchangeName(l.exchange)} feed delay ${l.latencyP95Ms === null || l.latencyP95Ms === undefined ? 'unknown' : `p95 ${Math.round(l.latencyP95Ms)} ms`}`,
        );
    const lag = laggingLegNote(extras.leadLag?.()?.stats(assetId) ?? null, buy.exchange, sell.exchange);
    const leadLagNote = lag
      ? `${exchangeName(lag.slow)} usually moves later than the first venue on this coin (at least ${Math.round(lag.delayMs)} ms, median; ${lag.behind} of ${lag.moves} moves) and ${exchangeName(lag.fast)} is first more often: the gap may be the delay`
      : null;
    if (leadLagNote) reasons.push(leadLagNote);
    if (grossPct > 2) reasons.push('unusually large gap: check both markets before acting');
    if ((buy.turnover24h ?? 0) < 5e6 || (sell.turnover24h ?? 0) < 5e6) reasons.push('low volume on one leg');
    if (fundingCost > 0) reasons.push('funding works against the position');
    const data: SpreadData = {
      asset: assetCode,
      buy,
      sell,
      legs,
      grossPct,
      netPct: breakdown.netPct,
      positionUsd: s.positionUsd,
      qty,
      breakdown,
      buyFeeRate,
      sellFeeRate,
      holdingHours: s.holdingHours,
      execution,
      averagePrice,
      deviations: legs.map((l, i) => ({
        exchange: l.exchange,
        pct: ((mids[i]! - averagePrice) / averagePrice) * 100,
      })),
      preliminary,
      compatibility,
      risk: { level: reasons.length >= 3 ? 'high' : reasons.length === 2 ? 'medium' : 'low', reasons },
      correctedSkewMs,
      leadLagNote,
      thresholdBasis: adaptive?.basis ?? null,
      zThreshold: s.zThreshold,
      pairBaseline:
        rawGap === null
          ? null
          : {
              gapPct: rawGap,
              z: rawZ?.available ? rawZ.z : null,
              zNote: rawZ?.available ? null : (rawZ?.reason ?? 'warming_up'),
              medianPct: pb ? pb.median : null,
              typicalPct: pb && pb.mad > 0 ? typicalMove(pb) : null,
            },
      feeSources: { buy: buyFee.source, sell: sellFee.source },
      conversion:
        rate && (buy.fx || sell.fx) ? `1 USDC = ${rate.rate.toFixed(5)} USDT (${rate.source})` : null,
    };
    candidates.push({
      key: `${assetId}:${buy.exchange}:${sell.exchange}`,
      exchange: null,
      symbol: null,
      asset: assetCode,
      direction: `BUY ${buy.exchange} / SELL ${sell.exchange}`,
      value: breakdown.netPct,
      title: `${assetCode}: buy ${exchangeName(buy.exchange)}, sell ${exchangeName(sell.exchange)} · gross ${pct(grossPct)} · net ${pct(breakdown.netPct)}${rawZ?.available ? ` · z ${rawZ.z.toFixed(1)}` : ''}`,
      data,
      strength,
    });
  }
  if (!baselines && s.thresholdMode !== 'absolute')
    warnings.push('Spread pair baselines are still loading: z-scores are warming up');
  return { candidates, evaluated, warnings };
}

export function formatSpread(
  signal: { data: Record<string, unknown> },
  status: Parameters<typeof footer>[0],
): string {
  const d = signal.data as SpreadData;
  const b = d.breakdown;
  const leg = (l: SpreadLeg) =>
    `${link(exchangeName(l.exchange), l.url)} ${esc(l.symbol)}: bid ${price(l.bid)} / ask ${price(l.ask)} · mark ${price(l.mark)} · ${l.indexKind} ${price(l.index)} · funding ${rate(l.fundingRate)}/${l.fundingIntervalHours ?? '—'}h (${pct(l.funding24h === null ? null : l.funding24h * 100, 3)}/24h) · 24h ${usd(l.turnover24h)}`;
  return [
    `↔️ <b>${esc(d.asset)}</b> · net <b>${pct(d.netPct)}</b> (gross ${pct(d.grossPct)})`,
    `🟢 BUY / LONG on <b>${esc(exchangeName(d.buy.exchange))}</b> at ${price(d.execution.buyVwap ?? d.buy.ask)}${d.execution.buyVwap !== null ? ' (VWAP)' : ''}`,
    `🔴 SELL / SHORT on <b>${esc(exchangeName(d.sell.exchange))}</b> at ${price(d.execution.sellVwap ?? d.sell.bid)}${d.execution.sellVwap !== null ? ' (VWAP)' : ''}`,
    `Position ${usd(d.positionUsd)} (${d.qty.toPrecision(4)} ${esc(d.asset)}): cost ${usd(b.purchaseCost)}, proceeds ${usd(b.saleProceeds)}, gross ${usd(b.grossProfit)}`,
    `− fees ${usd(b.fees)} (${(d.buyFeeRate * 100).toFixed(3)} % + ${(d.sellFeeRate * 100).toFixed(3)} %) − funding over ${d.holdingHours} h ${b.fundingCost >= 0 ? usd(b.fundingCost) : `−${usd(b.fundingCost)} (credit)`} = <b>${b.netProfit >= 0 ? '' : '−'}${usd(b.netProfit)}</b>`,
    `Slippage: buy ${pct(d.execution.buySlippagePct)}, sell ${pct(d.execution.sellSlippagePct)} · average price ${price(d.averagePrice)}`,
    d.pairBaseline
      ? `This pair's gap: ${
          d.pairBaseline.z !== null
            ? `z ${d.pairBaseline.z >= 0 ? '+' : ''}${d.pairBaseline.z.toFixed(1)} (threshold ${d.zThreshold}), normal ${pct(d.pairBaseline.medianPct, 3)} ± ${pct(d.pairBaseline.typicalPct, 3)}`
            : d.pairBaseline.zNote === 'no_variation'
              ? 'no variation in its history'
              : 'baseline warming up'
        }${d.thresholdBasis === 'absolute_warming_up' ? ' · fired on the fixed thresholds' : ''}`
      : '',
    d.correctedSkewMs !== undefined
      ? `Quotes ${Math.round(d.correctedSkewMs)} ms apart after removing feed delays${d.buy.lowReliability || d.sell.lowReliability ? ' · ⚠️ low reliability on a leg' : ''}`
      : '',
    d.conversion ? `<i>${esc(d.conversion)}</i>` : '',
    '<b>Legs</b>',
    leg(d.buy),
    leg(d.sell),
    `Deviation from average: ${d.deviations.map((x) => `${esc(exchangeName(x.exchange))} ${pct(x.pct, 3)}`).join(', ')}`,
    `Compatibility: ${esc(d.compatibility.join('; '))}`,
    'Deposit / withdrawal: not needed for a perp–perp position (margin on both exchanges).',
    d.preliminary.length ? `⚠️ <b>Preliminary</b>: ${esc(d.preliminary.join('; '))}` : '',
    `Risk: <b>${d.risk.level}</b>${d.risk.reasons.length ? ` (${esc(d.risk.reasons.join('; '))})` : ''}`,
    '<i>A perp–perp spread is a basis position, not a risk-free transfer.</i>',
    footer(status),
  ]
    .filter(Boolean)
    .join('\n');
}

export function createSpreadScanner(
  depth: DepthSource,
  extras: SpreadExtras = {},
): ScannerDefinition<SpreadSettings> {
  return {
    id: 'spread',
    // Every 2 s; order books come from a 5 s cache, so an open signal's VWAP is at most 5 s old.
    intervalMs: 2_000,
    evaluate: (view, settings, now) => evaluateSpread(view, settings, depth, extras, now),
    format: formatSpread,
  };
}
