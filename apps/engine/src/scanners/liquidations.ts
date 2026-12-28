import {
  adaptiveStrength,
  cascadeExhausted,
  funding24h,
  liqScale,
  liquidationTotals,
  median,
  perMinute,
  pushesPrice,
  robustZ,
  typicalMove,
  type LiqSide,
} from '@mip/analytics';
import {
  type ExchangeId,
  type LiquidationFeedInfo,
  type LiquidationsData,
  type LiquidationsExchangeData,
  type LiquidationsSettings,
} from '@mip/core';
import { BASIS_TEXT, esc, exchangeName, footer, link, pct, price, usd } from '../format.js';
import type { FlowBook } from '../flow-book.js';
import type { SnapshotHistory } from '../history.js';
import type { LiquidationBook } from '../liquidation-book.js';
import { val, type MarketView, type ViewRow } from '../view.js';
import { changeSince, cvdUsd, medianChange } from './shared.js';
import {
  passesCommonFilters,
  type Candidate,
  type EvaluationResult,
  type ScannerDefinition,
} from './types.js';

const MINUTE = 60_000;
/** 5-minute baseline buckets per hour. */
const BUCKETS_PER_HOUR = 12;

export interface LiquidationsDeps {
  book: Pick<LiquidationBook, 'loaded' | 'events' | 'coveredMinutes' | 'baseline' | 'baselineAt'>;
  history: Pick<SnapshotHistory, 'series'>;
  flow: Pick<FlowBook, 'minutes'> | null;
  feeds: Readonly<Record<ExchangeId, LiquidationFeedInfo>>;
}

/** A cascade seen recently, remembered for its exhaustion. */
interface CascadeMemory {
  peakPerMinute: number;
  /** Start of the window in which the cascade first reached its threshold (Stage 8). */
  startedAt: number;
  lastAt: number;
}

const SIDES: readonly LiqSide[] = ['long', 'short'];
const sideName = (s: LiqSide) => (s === 'long' ? 'longs' : 'shorts');

export function evaluateLiquidations(
  view: MarketView,
  s: LiquidationsSettings,
  deps: LiquidationsDeps,
  memory: Map<string, CascadeMemory>,
  now: number,
): EvaluationResult {
  const candidates: Candidate[] = [];
  const warnings: string[] = [];
  if (!deps.book.loaded) return { candidates, evaluated: 0, warnings: ['liquidations loading'] };
  if (deps.book.baselineAt === 0) warnings.push('liquidation baselines loading: fixed threshold only');
  const W = s.windowMinutes * MINUTE;
  const from = now - W;
  const minSamples = s.minBaselineHours * BUCKETS_PER_HOUR;
  const stale = new Set<string>(view.staleExchanges);
  let evaluated = 0;
  for (const [assetId, all] of view.byAsset) {
    const asset = all[0]?.asset?.symbol ?? assetId;
    if (!passesCommonFilters(s, null, asset)) continue;
    const rows = all.filter((r) => s.exchanges.length === 0 || s.exchanges.includes(r.exchange));
    const turnover = Math.max(0, ...rows.map((r) => val(r.fields.turnover24h) ?? 0));
    if (rows.length === 0 || (s.minTurnover24hUsd > 0 && turnover < s.minTurnover24hUsd)) continue;
    evaluated++;
    const listed = new Set(rows.map((r) => r.exchange));
    const events = deps.book.events(asset, from, now).filter((e) => listed.has(e.exchange as ExchangeId));
    const totals = liquidationTotals(events, from, now);
    const completed = Math.floor(now / MINUTE) - Math.ceil(from / MINUTE);
    const byExchange: LiquidationsExchangeData[] = [];
    const missing: LiquidationsData['missing'] = [];
    for (const r of rows) {
      const feed = deps.feeds[r.exchange];
      if (!feed || feed.coverage === 'none') {
        missing.push({ exchange: r.exchange, reason: 'publishes no liquidations' });
        continue;
      }
      const covered = deps.book.coveredMinutes(r.exchange, from, now);
      // Liquidation events come from their own feed, so they still count when the exchange's market
      // data is stale; the note only says the price and OI context lacks that exchange.
      if (stale.has(r.exchange))
        missing.push({
          exchange: r.exchange,
          reason: 'market data stale: liquidations counted, price and OI not',
        });
      if (covered < completed)
        missing.push({
          exchange: r.exchange,
          reason: `feed connected ${covered} of ${completed} minutes: its total is a lower bound`,
        });
      const t = totals.byExchange.get(r.exchange) ?? { long: 0, short: 0, count: 0 };
      byExchange.push({
        exchange: r.exchange,
        longUsd: t.long,
        shortUsd: t.short,
        count: t.count,
        coverage: feed.coverage,
        coveredMinutes: covered,
        windowMinutes: s.windowMinutes,
      });
    }
    if (byExchange.length === 0) continue;
    byExchange.sort((a, b) => b.longUsd + b.shortUsd - (a.longUsd + a.shortUsd));

    const price = medianChange(deps.history, rows, 'last', W, now);
    const oi = medianChange(deps.history, rows, 'openInterest', W, now);
    const funding = median(
      rows
        .map((r) => {
          const rt = val(r.fields.fundingRate);
          const iv = val(r.fields.fundingIntervalHours);
          return rt === null || iv === null ? null : funding24h(rt, iv);
        })
        .filter((v): v is number => v !== null),
    );

    for (const side of SIDES) {
      const sideUsd = totals[side];
      const memKey = `${assetId}|${side}`;
      const perMin = perMinute(events, side, now - Math.ceil(W / MINUTE) * MINUTE, now);
      const base = deps.book.baseline(asset, side);
      // Baselines are 5-minute totals: a window of W minutes is scaled to 5 minutes for the z-score.
      const z = robustZ(liqScale((sideUsd * 5) / s.windowMinutes), base, minSamples);
      const absRatio = s.minLiquidationUsd > 0 ? sideUsd / s.minLiquidationUsd : sideUsd > 0 ? 1 : 0;
      const st =
        sideUsd > 0
          ? adaptiveStrength({
              mode: s.thresholdMode,
              absRatio,
              z,
              zThreshold: s.zThreshold,
              absoluteWhileWarmingUp: s.absoluteWhileWarmingUp,
            })
          : null;
      const moved = price.pct !== null && price.pct * pushesPrice(side) >= s.minPriceMovePct;
      const oiFell = oi.pct !== null && oi.pct < 0;
      const confirmed = (!s.requirePriceMove || moved) && (!s.requireOiDecline || oiFell);
      const ref = refInstrument(rows, byExchange, side);
      const flow = cvdUsd(deps.flow, rows, s.windowMinutes, now);
      const base0 = {
        asset,
        side,
        windowMinutes: s.windowMinutes,
        exchange: ref.exchange,
        symbol: ref.symbol,
        url: ref.instrument?.url ?? null,
        longUsd: totals.long,
        shortUsd: totals.short,
        sideUsd,
        byExchange,
        missing,
        score: {
          z: z.available ? z.z : null,
          zNote: z.available ? null : z.reason,
          medianPct: null,
          typicalPct: base && base.mad > 0 ? typicalMove(base) : null,
          medianUsd: base ? 10 ** base.median - 1 : null,
        },
        thresholdBasis: st?.basis ?? (s.thresholdMode === 'absolute' ? 'absolute' : 'absolute_warming_up'),
        priceChangePct: price.pct,
        priceBefore: changeSince(deps.history, ref, 'last', W, now)?.before ?? null,
        priceNow: val(ref.fields.last),
        oiChangePct: oi.pct,
        oiExchanges: oi.n,
        funding24hPct: funding === null ? null : funding * 100,
        cvdUsd: flow.usd,
        cvdNote: flow.note,
        turnover24h: val(ref.fields.turnover24h),
      } satisfies Omit<LiquidationsData, 'kind' | 'peakPerMinuteUsd' | 'recentPerMinuteUsd'>;

      if (st && confirmed && st.strength >= s.resolveRatio) {
        if (st.strength >= 1) {
          const m = memory.get(memKey);
          memory.set(memKey, {
            peakPerMinute: Math.max(m?.peakPerMinute ?? 0, ...perMin),
            startedAt: m?.startedAt ?? from,
            lastAt: now,
          });
        }
        candidates.push({
          key: `cascade:${assetId}:${side}`,
          exchange: null,
          symbol: null,
          asset,
          direction: side === 'long' ? 'DOWN' : 'UP',
          value: sideUsd,
          title: `${asset}: ${usd(sideUsd)} of ${sideName(side)} liquidated in ${s.windowMinutes} min · price ${pct(price.pct)} · OI ${pct(oi.pct)}`,
          data: {
            ...base0,
            kind: 'cascade',
            startedAt: memory.get(memKey)?.startedAt ?? from,
            peakPerMinuteUsd: Math.max(0, ...perMin),
            recentPerMinuteUsd: null,
          } satisfies LiquidationsData,
          strength: st.strength,
        });
        continue;
      }

      // Exhaustion: a recent cascade whose liquidations faded while the price steadied.
      const mem = memory.get(memKey);
      if (mem && now - mem.lastAt > s.exhaustionLookbackMinutes * MINUTE) memory.delete(memKey);
      if (!s.signalExhaustion || !mem || now - mem.lastAt > s.exhaustionLookbackMinutes * MINUTE) continue;
      const q = s.exhaustionQuietMinutes * MINUTE;
      if (now - mem.lastAt < q) continue;
      const recent = perMinute(events, side, now - q, now);
      const recentMove = medianChange(deps.history, rows, 'last', q, now).pct;
      if (
        !cascadeExhausted({
          peakPerMinute: mem.peakPerMinute,
          recentPerMinute: recent,
          ratio: s.exhaustionRatio,
          recentMovePct: recentMove,
          stableMovePct: s.exhaustionStableMovePct,
        })
      )
        continue;
      candidates.push({
        key: `exhausting:${assetId}:${side}`,
        exchange: null,
        symbol: null,
        asset,
        direction: side === 'long' ? 'UP' : 'DOWN',
        value: mem.peakPerMinute,
        title: `${asset}: ${sideName(side)} liquidations faded (peak ${usd(mem.peakPerMinute)}/min) · price steady ${pct(recentMove)} over ${s.exhaustionQuietMinutes} min`,
        data: {
          ...base0,
          kind: 'exhausting',
          startedAt: mem.startedAt,
          peakPerMinuteUsd: mem.peakPerMinute,
          recentPerMinuteUsd: recent,
        } satisfies LiquidationsData,
        strength: 1,
      });
    }
  }
  return { candidates, evaluated, warnings };
}

/** The exchange with the most liquidations of the side, else the most turnover. */
function refInstrument(
  rows: readonly ViewRow[],
  byExchange: readonly LiquidationsExchangeData[],
  side: LiqSide,
): ViewRow {
  const best = [...byExchange].sort((a, b) =>
    side === 'long' ? b.longUsd - a.longUsd : b.shortUsd - a.shortUsd,
  )[0];
  const top =
    best && (side === 'long' ? best.longUsd : best.shortUsd) > 0
      ? rows.find((r) => r.exchange === best.exchange)
      : undefined;
  return (
    top ?? [...rows].sort((a, b) => (val(b.fields.turnover24h) ?? 0) - (val(a.fields.turnover24h) ?? 0))[0]!
  );
}

export function formatLiquidations(
  signal: { data: Record<string, unknown> },
  status: Parameters<typeof footer>[0],
): string {
  const d = signal.data as LiquidationsData;
  const sideTxt = d.side === 'long' ? 'Longs' : 'Shorts';
  const lines: string[] = [];
  if (d.kind === 'cascade') {
    lines.push(
      `💥 <b>Liquidation cascade</b> · ${link(d.asset, d.url)} · <b>${sideTxt} liquidated</b>`,
      `${usd(d.sideUsd)} of ${sideTxt.toLowerCase()} in ${d.windowMinutes} min (other side ${usd(d.side === 'long' ? d.shortUsd : d.longUsd)})`,
      `Signal on: ${BASIS_TEXT[d.thresholdBasis]}${d.score.z !== null ? ` · z ${d.score.z.toFixed(1)} vs a usual ${usd(d.score.medianUsd)} per 5 min` : d.score.zNote ? ` · z-score ${d.score.zNote === 'warming_up' ? 'warming up' : 'no variation in history'}` : ''}`,
    );
  } else {
    lines.push(
      `🧯 <b>Cascade exhausting</b> · ${link(d.asset, d.url)} · ${sideTxt.toLowerCase()} liquidations faded`,
      `Peak ${usd(d.peakPerMinuteUsd)}/min; last minutes ${(d.recentPerMinuteUsd ?? []).map((v) => usd(v)).join(', ')}`,
      '<i>Liquidations stopping while the price steadies is a common reversal point.</i>',
    );
  }
  lines.push(
    `Price ${pct(d.priceChangePct)} over ${d.windowMinutes} min (median of the coin's exchanges) · now ${price(d.priceNow)} on ${esc(exchangeName(d.exchange))}`,
    `Open interest ${pct(d.oiChangePct)} (median of ${d.oiExchanges} exchanges) · funding ${pct(d.funding24hPct, 3)}/24h`,
    `CVD ${d.cvdUsd === null ? '—' : `${d.cvdUsd >= 0 ? '+' : '−'}${usd(Math.abs(d.cvdUsd))}`}${d.cvdNote ? ` (${esc(d.cvdNote)})` : ''}`,
    '<b>By exchange</b> (longs / shorts)',
    ...d.byExchange.map(
      (e) =>
        `${esc(exchangeName(e.exchange))}: ${usd(e.longUsd)} / ${usd(e.shortUsd)}${e.coverage === 'sampled' ? ' · <i>lower bound (sampled feed)</i>' : ''}`,
    ),
  );
  if (d.missing.length)
    lines.push(
      `Coverage: ${esc(d.missing.map((m) => `${exchangeName(m.exchange)} (${m.reason})`).join('; '))}`,
    );
  lines.push(footer(status));
  return lines.filter(Boolean).join('\n');
}

/** Cascade and exhausting, longs and shorts: four separate signals per coin. */
export function liquidationsScopeGroup(c: { data: Record<string, unknown> }): string | null {
  const { kind, side } = c.data as Partial<LiquidationsData>;
  return kind && side ? `${kind}:${side}` : null;
}

export function createLiquidationsScanner(
  deps: () => LiquidationsDeps,
): ScannerDefinition<LiquidationsSettings> {
  const memory = new Map<string, CascadeMemory>();
  return {
    id: 'liquidations',
    intervalMs: 5_000,
    evaluate: (view, settings, now) => evaluateLiquidations(view, settings, deps(), memory, now),
    format: formatLiquidations,
    scopeGroup: liquidationsScopeGroup,
  };
}
