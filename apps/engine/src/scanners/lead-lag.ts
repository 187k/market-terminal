import type {
  ExchangeId,
  LeadLagData,
  LeadLagSettings,
  LeadLagStats,
  LeadLagVenueData,
  StoredLeadLagMoves,
} from '@mip/core';
import { esc, exchangeName, footer, link, pct, usd, utcTime } from '../format.js';
import { val, type MarketView, type ViewRow } from '../view.js';
import type { ExchangeLatency } from './spread.js';
import {
  passesCommonFilters,
  type Candidate,
  type EvaluationResult,
  type ScannerDefinition,
} from './types.js';

export interface LeadLagDeps {
  /** Moves of the last minute from the collector; null when none are published (collector down). */
  moves: () => StoredLeadLagMoves | null;
  stats: () => { stats(assetId: string): LeadLagStats | null } | null;
  latency: () => Partial<Record<ExchangeId, ExchangeLatency>>;
}

/** Published moves older than this are not used (the collector writes every second). */
const MOVES_MAX_AGE_MS = 5_000;

const midOf = (r: ViewRow): number | null => {
  const bid = val(r.fields.bid);
  const ask = val(r.fields.ask);
  return bid !== null && ask !== null && bid > 0 && ask >= bid ? (bid + ask) / 2 : null;
};

export function evaluateLeadLag(
  view: MarketView,
  s: LeadLagSettings,
  deps: LeadLagDeps,
  now: number,
): EvaluationResult {
  const candidates: Candidate[] = [];
  const stored = deps.moves();
  if (!stored || now - stored.ts > MOVES_MAX_AGE_MS)
    return {
      candidates,
      evaluated: 0,
      warnings: ['no lead-lag data from the collector (LEAD_LAG_ENABLED, collector running?)'],
    };
  const rows = new Map(view.rows.map((r) => [`${r.exchange}:${r.symbol}`, r]));
  const stale = new Set(view.staleExchanges);
  const latency = deps.latency();
  const book = deps.stats();
  const warnings: string[] = [];
  let evaluated = 0;
  for (const m of stored.moves) {
    if (!passesCommonFilters(s, null, m.asset)) continue;
    if (s.minMovePct < m.thresholdPct && !warnings.length)
      warnings.push(
        `minMovePct is below the collector's LEAD_LAG_MIN_MOVE_PCT (${m.thresholdPct} %); moves start there`,
      );
    evaluated++;
    const dir = m.direction === 'up' ? 1 : -1;
    const leaderV = m.venues.find((v) => v.exchange === m.leader);
    const leaderRow = leaderV ? rows.get(`${leaderV.exchange}:${leaderV.symbol}`) : undefined;
    const leaderMid = leaderRow ? midOf(leaderRow) : null;
    if (!leaderV || leaderMid === null || stale.has(m.leader)) continue;
    // The leader's move now (it may have reverted): this is the signal's strength.
    const leaderNow = ((leaderMid - leaderV.refMid) / leaderV.refMid) * 100;
    const strength = (leaderNow * dir) / s.minMovePct;
    if (strength < s.resolveRatio) continue;
    const delayOk = (ex: ExchangeId) => {
      const p95 = latency[ex]?.latencyP95Ms ?? null;
      return { p95: latency[ex]?.latencyMs ?? null, ok: p95 !== null && p95 <= s.maxFeedDelayMs };
    };
    const venues: (LeadLagVenueData & { row: ViewRow | undefined })[] = m.venues.map((v) => {
      const row = rows.get(`${v.exchange}:${v.symbol}`);
      const mid = row && !stale.has(v.exchange) ? midOf(row) : null;
      const movePct = mid === null ? null : ((mid - v.refMid) / v.refMid) * 100;
      // Entry side at the lagging venue: buy at the ask for an up move, sell at the bid for a down move.
      const px = row ? val(dir > 0 ? row.fields.ask : row.fields.bid) : null;
      const sz = row ? val(dir > 0 ? row.fields.askSize : row.fields.bidSize) : null;
      const depthUsd = px !== null && sz !== null ? px * sz : null;
      const notMovedAt = v.notMovedAt ?? null;
      return {
        exchange: v.exchange,
        symbol: v.symbol,
        url: row?.instrument?.url ?? null,
        movePct,
        firstMoveAt: v.crossAt,
        notMovedAt,
        delayMs: v.delayMs,
        feedDelayMs: delayOk(v.exchange).p95,
        depthUsd,
        // Lagging only when its own feed showed it unmoved after the leader moved: a feed that sends
        // a snapshot every 500 ms is not behind the market just because its next snapshot is due.
        lagging:
          v.exchange !== m.leader &&
          v.crossAt === null &&
          notMovedAt !== null &&
          notMovedAt >= m.leaderAt &&
          movePct !== null &&
          movePct * dir < s.maxLagShare * leaderNow * dir,
        row,
      };
    });
    if (!delayOk(m.leader).ok) continue;
    const stats = book?.stats(m.assetId) ?? null;
    for (const v of venues) {
      if (!v.lagging || !s.signalLaggards) continue;
      if (s.exchanges.length > 0 && !s.exchanges.includes(v.exchange)) continue;
      if (!delayOk(v.exchange).ok || v.depthUsd === null || v.depthUsd < s.minDepthUsd) continue;
      if (s.minTurnover24hUsd > 0) {
        const t = v.row ? val(v.row.fields.turnover24h) : null;
        if (t === null || t < s.minTurnover24hUsd) continue;
      }
      const data: LeadLagData = {
        asset: m.asset,
        leader: m.leader,
        leaderSymbol: leaderV.symbol,
        exchange: v.exchange,
        symbol: v.symbol,
        url: v.url,
        move: m.direction,
        leaderMovePct: leaderNow,
        laggardMovePct: v.movePct,
        windowSec: m.windowMs / 1000,
        movedAt: m.leaderAt,
        clearLead: m.clearLead ?? false,
        venues: venues.map(({ row: _row, ...x }) => x),
        stats,
      };
      candidates.push({
        key: `${m.assetId}:${v.exchange}:${m.direction}`,
        exchange: v.exchange,
        symbol: v.symbol,
        asset: m.asset,
        direction: dir > 0 ? 'LONG' : 'SHORT',
        value: leaderNow,
        title: `${m.asset}: ${exchangeName(m.leader)} moved ${pct(leaderNow)} in ${m.windowMs / 1000} s, ${exchangeName(v.exchange)} only ${pct(v.movePct)}`,
        data,
        strength,
      });
    }
  }
  return { candidates, evaluated, warnings };
}

const delayText = (ms: number | null) =>
  ms === null ? 'not yet' : ms === 0 ? 'first' : `seen +${Math.round(ms)} ms`;

export function formatLeadLag(
  signal: { data: Record<string, unknown> },
  status: Parameters<typeof footer>[0],
): string {
  const d = signal.data as LeadLagData;
  const lines = [
    `⏱ <b>Lagging venue</b> · ${esc(d.asset)} · ${link(`${d.symbol} on ${exchangeName(d.exchange)}`, d.url)}`,
    `${exchangeName(d.leader)} moved <b>${pct(d.leaderMovePct)}</b> (${d.move}) from ${utcTime(d.movedAt)} in ≤ ${d.windowSec} s; ${exchangeName(d.exchange)} has moved ${pct(d.laggardMovePct)}.`,
    ...d.venues.map(
      (v) =>
        `${v.lagging ? '• ' : '  '}${link(exchangeName(v.exchange), v.url)}: ${pct(v.movePct)} · ${delayText(v.delayMs)} · feed delay ${v.feedDelayMs === null ? '—' : `${Math.round(v.feedDelayMs)} ms`} · depth ${usd(v.depthUsd)}`,
    ),
    d.clearLead
      ? ''
      : `Which venue moved first is not provable: the first moves fall within the feeds' update intervals.`,
    d.stats
      ? `Last ${d.stats.hours} h (${d.stats.moves} moves, ${d.stats.clear} with a provable first venue): ${d.stats.venues
          .slice(0, 4)
          .map(
            (v) =>
              `${exchangeName(v.exchange)} first ${v.led}/${v.moves}${v.medianDelayMs !== null ? `, later by ≥ ${Math.round(v.medianDelayMs)} ms (median of ${v.behind})` : ''}`,
          )
          .join(' · ')}`
      : '',
    '<i>Times are exchange event times (or receive time minus the measured feed delay). A venue whose feed updates less often shows a move later than it happened, so only a venue seen unmoved after the leader moved counts as lagging. Usually too fast to act on by hand.</i>',
    footer(status),
  ];
  return lines.filter(Boolean).join('\n');
}

export function createLeadLagScanner(deps: LeadLagDeps): ScannerDefinition<LeadLagSettings> {
  return {
    id: 'lead-lag',
    intervalMs: 1_000,
    evaluate: (view, settings, now) => evaluateLeadLag(view, settings, deps, now),
    format: formatLeadLag,
  };
}
