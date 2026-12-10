import { bestFundingPair, carryEntry, funding24h, fundingPersistence, intervalChange } from '@mip/analytics';
import {
  DEFAULT_TAKER_FEES,
  type ExchangeId,
  type FundingData,
  type FundingLegData,
  type FundingSettlement as Settlement,
  type FundingSettings,
} from '@mip/core';
import { DEFAULT_FEES_ONLY, type FeeLookup } from '../fees.js';
import type { SettlementBook } from '../settlements.js';
import { duration, esc, exchangeName, footer, link, pct, price, rate, usd } from '../format.js';
import type { HistoryPoint, SnapshotHistory } from '../history.js';
import { val, type MarketView, type ViewRow } from '../view.js';
import {
  passesCommonFilters,
  type Candidate,
  type EvaluationResult,
  type ScannerDefinition,
} from './types.js';

export type { FundingData, FundingLegData, Settlement };

/**
 * The most recent settlement visible in the snapshot history: the point where the published
 * next-funding time moved forward. The rate just before it is the one that was applied,
 * assuming the live field is the estimate for the upcoming settlement (Stage 1, 3.4).
 */
export function lastSettlement(points: readonly HistoryPoint[]): Settlement | null {
  for (let i = points.length - 1; i > 0; i--) {
    const before = points[i - 1]!;
    const after = points[i]!;
    if (
      before.nextFundingTime !== null &&
      after.nextFundingTime !== null &&
      after.nextFundingTime > before.nextFundingTime &&
      before.fundingRate !== null
    ) {
      return { at: before.nextFundingTime, rate: before.fundingRate };
    }
  }
  return null;
}

/** Optional Phase 2C inputs: settled-rate history and account fee tiers. */
export interface FundingExtras {
  settlements?: Pick<SettlementBook, 'settled'> | null;
  fees?: FeeLookup;
}

function legOf(
  row: ViewRow,
  history: Pick<SnapshotHistory, 'series'>,
  s: FundingSettings,
  settlements: FundingExtras['settlements'],
): FundingLegData | null {
  const f = row.fields;
  const r = val(f.fundingRate);
  const interval = val(f.fundingIntervalHours);
  if (r === null || interval === null) return null;
  const r24 = funding24h(r, interval);
  if (r24 === null) return null;
  const m = row.instrument?.multiplier || 1;
  const bid = val(f.bid);
  const ask = val(f.ask);
  const settled = settlements ? settlements.settled(row.exchange, row.symbol) : null;
  const persistence =
    settled && settled.length > 0
      ? fundingPersistence(settled, r24, s.extreme24hPct / 100, s.persistenceSettlements, interval)
      : null;
  return {
    exchange: row.exchange,
    symbol: row.symbol,
    url: row.instrument?.url ?? null,
    quote: row.instrument?.quote ?? 'USDT',
    rate: r,
    intervalHours: interval,
    rate24h: r24,
    nextFundingTime: val(f.nextFundingTime),
    lastSettled: lastSettlement(history.series(row.exchange, row.symbol)),
    mark: val(f.mark),
    turnover24h: val(f.turnover24h),
    bid: bid === null ? null : bid / m,
    ask: ask === null ? null : ask / m,
    persistence,
    persistenceNote: persistence
      ? null
      : !settlements || settled === null
        ? 'settlement history loading'
        : 'no settled rates stored for this contract yet',
  };
}

/** A funding interval change must have held this long before and after to count. */
const INTERVAL_OLD_MS = 30 * 60_000;
const INTERVAL_NEW_MS = 10 * 60_000;

export function evaluateFunding(
  view: MarketView,
  s: FundingSettings,
  history: Pick<SnapshotHistory, 'series'>,
  now: number,
  extras: FundingExtras = {},
): EvaluationResult {
  const candidates: Candidate[] = [];
  const warnings: string[] = [];
  const fees = extras.fees ?? DEFAULT_FEES_ONLY;
  let evaluated = 0;
  for (const [assetId, rows] of view.byAsset) {
    const assetCode = rows[0]?.asset?.symbol ?? assetId;
    if (!passesCommonFilters(s, null, assetCode)) continue;
    const legs = rows
      .filter((r) => s.exchanges.length === 0 || s.exchanges.includes(r.exchange))
      .filter((r) => {
        const t = val(r.fields.turnover24h);
        return s.minTurnover24hUsd <= 0 || (t !== null && t >= s.minTurnover24hUsd);
      })
      .map((r) => legOf(r, history, s, extras.settlements))
      .filter((l): l is FundingLegData => l !== null)
      .sort((a, b) => b.rate24h - a.rate24h);
    if (legs.length === 0) continue;
    evaluated++;

    if (s.signalExtremes) {
      for (const leg of legs) {
        const strength = s.extreme24hPct > 0 ? (Math.abs(leg.rate24h) * 100) / s.extreme24hPct : 1;
        if (strength < s.resolveRatio) continue;
        const sign = leg.rate24h > 0 ? 'POSITIVE' : 'NEGATIVE';
        // Funding is paid at settlement: an extreme rate shortly before it is the actionable moment.
        const toSettlement = leg.nextFundingTime === null ? null : leg.nextFundingTime - now;
        const inWindow =
          s.preSettlementMinutes > 0 &&
          toSettlement !== null &&
          toSettlement >= 0 &&
          toSettlement <= s.preSettlementMinutes * 60_000;
        if (s.extremesOnlyBeforeSettlement && !inWindow) continue;
        // A configured persistence filter needs the history: without it, no signal.
        if (s.minPersistence > 0 && (!leg.persistence || leg.persistence.share < s.minPersistence)) continue;
        const nearSettlement = strength >= 1 && inWindow;
        const p = leg.persistence;
        candidates.push({
          key: `extreme:${leg.exchange}:${leg.symbol}:${sign}`,
          exchange: leg.exchange,
          symbol: leg.symbol,
          asset: assetCode,
          direction: sign,
          value: leg.rate24h * 100,
          title: `Extreme funding ${pct(leg.rate24h * 100, 3)}/24h · ${leg.symbol} on ${exchangeName(leg.exchange)}${p ? ` · ${p.sameSign}/${p.n} settlements same side` : ''}`,
          data: { kind: 'extreme', asset: assetCode, legs, leg } satisfies FundingData,
          strength,
          forceHigh: nearSettlement
            ? `settles in ${duration(toSettlement!)} on ${exchangeName(leg.exchange)}`
            : null,
        });
      }
    }

    if (s.signalIntervalChanges) {
      for (const leg of legs) {
        const points = history
          .series(leg.exchange, leg.symbol)
          .map((pt) => ({ ts: pt.ts, interval: pt.fundingInterval }));
        // The live value is the newest reading; the history may lag by a minute.
        points.push({ ts: now, interval: leg.intervalHours });
        const ch = intervalChange(points, INTERVAL_OLD_MS, INTERVAL_NEW_MS);
        if (!ch || now - ch.at > s.intervalChangeHours * 3_600_000) continue;
        candidates.push({
          key: `interval:${leg.exchange}:${leg.symbol}:${ch.from}:${ch.to}`,
          exchange: leg.exchange,
          symbol: leg.symbol,
          asset: assetCode,
          direction: `${ch.from}h→${ch.to}h`,
          value: leg.rate24h * 100,
          title: `Funding interval changed ${ch.from} h → ${ch.to} h · ${leg.symbol} on ${exchangeName(leg.exchange)} · now ${pct(leg.rate24h * 100, 3)}/24h`,
          data: { kind: 'interval', asset: assetCode, legs, leg, interval: ch } satisfies FundingData,
          strength: 1,
        });
      }
    }

    if (s.signalArbitrage) {
      const pair = bestFundingPair(legs.map((l) => ({ ...l, key: l.exchange })));
      const arbStrength =
        pair && s.minDifference24hPct > 0 ? (pair.difference24h * 100) / s.minDifference24hPct : 1;
      if (pair && arbStrength >= s.resolveRatio) {
        const longFee = fees.taker(pair.long.exchange, DEFAULT_TAKER_FEES[pair.long.exchange]);
        const shortFee = fees.taker(pair.short.exchange, DEFAULT_TAKER_FEES[pair.short.exchange]);
        const entry =
          pair.long.ask != null && pair.short.bid != null
            ? carryEntry({
                longAsk: pair.long.ask,
                shortBid: pair.short.bid,
                longFee: longFee.rate,
                shortFee: shortFee.rate,
                difference24h: pair.difference24h,
                holdingHours: s.holdingHours,
              })
            : null;
        const preliminary: string[] = [];
        if (!entry) preliminary.push('order book missing on a leg: entry spread and net not computed');
        if (longFee.source === 'default' || shortFee.source === 'default')
          preliminary.push('fees are default taker rates, not your account tier');
        if (pair.long.quote !== pair.short.quote)
          preliminary.push('USDT/USDC basis not included in the entry spread');
        if (pair.long.intervalHours !== pair.short.intervalHours)
          preliminary.push('legs settle on different schedules: the 24 h figure averages them');
        candidates.push({
          key: `arb:${assetId}:${pair.long.exchange}:${pair.short.exchange}`,
          exchange: null,
          symbol: null,
          asset: assetCode,
          direction: `LONG ${pair.long.exchange} / SHORT ${pair.short.exchange}`,
          value: pair.difference24h * 100,
          title: `${assetCode}: funding spread ${pct(pair.difference24h * 100, 3)}/24h (long ${exchangeName(pair.long.exchange)}, short ${exchangeName(pair.short.exchange)})${entry ? ` · net ${pct(entry.netPct)} over ${s.holdingHours} h` : ''}`,
          data: {
            kind: 'arbitrage',
            asset: assetCode,
            legs,
            long: pair.long,
            short: pair.short,
            difference24h: pair.difference24h,
            mixedQuotes: pair.long.quote !== pair.short.quote,
            carry: entry
              ? {
                  ...entry,
                  holdingHours: s.holdingHours,
                  notionalUsd: s.notionalUsd,
                  longFee: longFee.rate,
                  shortFee: shortFee.rate,
                  feeSource:
                    longFee.source === 'account' && shortFee.source === 'account' ? 'account' : 'default',
                }
              : null,
            preliminary,
          } satisfies FundingData,
          strength: arbStrength,
        });
      }
    }
  }
  if (s.minPersistence > 0 && (!extras.settlements || extras.settlements.settled('', '') === null))
    warnings.push('settlement history is loading: the persistence filter holds extreme-funding signals back');
  return { candidates, evaluated, warnings };
}

function persistenceLine(l: FundingLegData): string {
  const p = l.persistence;
  if (p)
    return `Persistence: <b>${p.sameSign} of the last ${p.n}</b> settlements on the same side (${p.extreme} extreme) · median ${pct(p.median24h === null ? null : p.median24h * 100, 3)}/24h`;
  return l.persistenceNote ? `Persistence: ${esc(l.persistenceNote)}` : '';
}

function legLine(l: FundingLegData, now: number): string {
  const next = l.nextFundingTime ? ` · next in ${duration(l.nextFundingTime - now)}` : '';
  const settled = l.lastSettled ? ` · last settled ${rate(l.lastSettled.rate)}` : '';
  return `${link(exchangeName(l.exchange), l.url)}: ${rate(l.rate)} / ${l.intervalHours} h → <b>${pct(l.rate24h * 100, 3)}</b>/24h${next}${settled}`;
}

export function formatFunding(
  signal: { data: Record<string, unknown> },
  status: Parameters<typeof footer>[0],
): string {
  const d = signal.data as FundingData;
  const now = status.updatedAt;
  const lines: string[] = [];
  if (d.kind === 'extreme' && d.leg) {
    const l = d.leg;
    lines.push(
      `🔥 <b>Extreme funding</b> · ${link(l.symbol, l.url)} · ${esc(exchangeName(l.exchange))}`,
      `Current (estimate for the next settlement): ${rate(l.rate)} / ${l.intervalHours} h → <b>${pct(l.rate24h * 100, 3)}</b> per 24 h`,
      `Last settled: ${l.lastSettled ? `${rate(l.lastSettled.rate)} (observed before the settlement at ${new Date(l.lastSettled.at).toISOString().slice(11, 16)} UTC)` : 'not observed yet'}`,
      `Next settlement in ${l.nextFundingTime ? duration(l.nextFundingTime - now) : '—'} · mark ${price(l.mark)} · 24 h turnover ${usd(l.turnover24h)}`,
      persistenceLine(l),
      `${l.rate24h > 0 ? 'Longs pay shorts.' : 'Shorts pay longs.'}`,
    );
  } else if (d.kind === 'interval' && d.leg && d.interval) {
    const l = d.leg;
    const i = d.interval;
    lines.push(
      `⏱ <b>Funding interval changed</b> · ${link(l.symbol, l.url)} · ${esc(exchangeName(l.exchange))}`,
      `Every <b>${i.from} h</b> → every <b>${i.to} h</b> (seen since ${new Date(i.at).toISOString().slice(11, 16)} UTC)`,
      `Current rate ${rate(l.rate)} / ${l.intervalHours} h → <b>${pct(l.rate24h * 100, 3)}</b> per 24 h${i.to < i.from ? ' · payments now come more often' : ''}`,
      `Next settlement in ${l.nextFundingTime ? duration(l.nextFundingTime - now) : '—'}`,
      persistenceLine(l),
      '<i>Exchanges usually shorten the interval when funding hits its cap.</i>',
    );
  } else if (d.long && d.short && d.difference24h !== undefined) {
    lines.push(
      `⚖️ <b>Funding spread</b> · ${esc(d.asset)} · <b>${pct(d.difference24h * 100, 3)}</b> per 24 h`,
      `Long ${esc(exchangeName(d.long.exchange))} (${pct(d.long.rate24h * 100, 3)}/24h) · short ${esc(exchangeName(d.short.exchange))} (${pct(d.short.rate24h * 100, 3)}/24h)`,
      d.carry
        ? [
            `Entry now: buy ${esc(exchangeName(d.long.exchange))} at ask ${price(d.long.ask ?? null)}, sell ${esc(exchangeName(d.short.exchange))} at bid ${price(d.short.bid ?? null)} → entry spread <b>${pct(d.carry.entrySpreadPct)}</b>`,
            `Over ${d.carry.holdingHours} h on ${usd(d.carry.notionalUsd)} per leg: funding ${pct(d.carry.fundingPct)} − round-trip fees ${pct(d.carry.roundTripFeesPct)} (${(d.carry.longFee * 100).toFixed(3)} % + ${(d.carry.shortFee * 100).toFixed(3)} % per side) + entry spread = <b>${pct(d.carry.netPct)}</b> (${d.carry.netPct >= 0 ? '' : '−'}${usd(Math.abs((d.carry.netPct / 100) * d.carry.notionalUsd))})`,
            `Break-even after ${d.carry.breakevenHours === null ? 'never at the current rates' : `${d.carry.breakevenHours.toFixed(1)} h`} · assumes the price gap closes at exit`,
          ].join('\n')
        : `≈ ${usd(d.difference24h * 1_000)} per day on $1,000 notional per leg, before fees and price moves`,
      d.preliminary?.length ? `⚠️ <b>Preliminary</b>: ${esc(d.preliminary.join('; '))}` : '',
      d.long.intervalHours !== d.short.intervalHours
        ? `⚠️ Legs settle on different schedules (every ${d.long.intervalHours} h vs every ${d.short.intervalHours} h).`
        : '',
      d.mixedQuotes ? `⚠️ Different quote currencies (${esc(d.long.quote)} vs ${esc(d.short.quote)}).` : '',
    );
  }
  lines.push('<b>All exchanges</b>', ...d.legs.map((l) => legLine(l, now)));
  lines.push('<i>Current rates are estimates until settlement.</i>', footer(status));
  return lines.filter(Boolean).join('\n');
}

export function createFundingScanner(
  history: SnapshotHistory,
  extras: FundingExtras = {},
): ScannerDefinition<FundingSettings> {
  return {
    id: 'funding',
    intervalMs: 15_000,
    evaluate: (view, settings, now) => evaluateFunding(view, settings, history, now, extras),
    format: formatFunding,
  };
}
