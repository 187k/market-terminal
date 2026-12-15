import { funding24h, median, pctDiff } from '@mip/analytics';
import {
  tierOf,
  type ListingsData,
  type ListingsSettings,
  type ListingVenueData,
  type UniverseAsset,
} from '@mip/core';
import { compact, duration, esc, exchangeName, footer, link, pct, price, usd, utcTime } from '../format.js';
import type { SnapshotHistory } from '../history.js';
import type { ListingBook, ListingRow } from '../listing-book.js';
import { val, type MarketView, type ViewRow } from '../view.js';
import {
  passesCommonFilters,
  type Candidate,
  type EvaluationResult,
  type ScannerDefinition,
} from './types.js';

export interface ListingsDeps {
  book: Pick<ListingBook, 'rows' | 'loadedAt'>;
  history: Pick<SnapshotHistory, 'series'>;
}

/** Mid per asset unit (multiplier applied); null without a fresh two-sided book. */
function midOf(row: ViewRow): number | null {
  const bid = val(row.fields.bid);
  const ask = val(row.fields.ask);
  if (bid === null || ask === null || !(bid > 0) || ask < bid) return null;
  return (bid + ask) / 2 / (row.instrument?.multiplier ?? 1);
}

function venue(row: ViewRow): ListingVenueData {
  const r = val(row.fields.fundingRate);
  const iv = val(row.fields.fundingIntervalHours);
  const f = r === null || iv === null ? null : funding24h(r, iv);
  return {
    exchange: row.exchange,
    symbol: row.symbol,
    url: row.instrument?.url ?? null,
    mid: midOf(row),
    funding24hPct: f === null ? null : f * 100,
    turnover24h: val(row.fields.turnover24h),
  };
}

/** The universe asset of the listing: its own instrument, else the same asset code listed elsewhere. */
function assetOf(view: MarketView, l: ListingRow): { asset: UniverseAsset | null; own: boolean } {
  const assets = view.universe?.assets ?? [];
  const own = assets.find((a) =>
    a.instruments.some((i) => i.exchange === l.exchange && i.symbol === l.symbol),
  );
  if (own) return { asset: own, own: true };
  const code = l.asset.toUpperCase();
  return { asset: assets.find((a) => a.symbol.toUpperCase() === code) ?? null, own: false };
}

/** Open interest now and its change since the first stored snapshot after the listing. */
function oiOf(
  row: ViewRow,
  l: ListingRow,
  history: ListingsDeps['history'],
  mid: number | null,
): ListingsData['oi'] {
  const oi = val(row.fields.openInterest);
  if (oi === null) return null;
  const m = row.instrument?.multiplier ?? 1;
  const first = history
    .series(row.exchange, row.symbol)
    .find((p) => p.ts >= l.firstSeenAt && p.openInterest !== null && p.openInterest > 0);
  return {
    value: oi * m,
    usd: mid === null ? null : oi * m * mid,
    changeSinceFirstPct: first ? pctDiff(oi, first.openInterest!) : null,
    firstAt: first?.ts ?? null,
  };
}

export function evaluateListings(
  view: MarketView,
  s: ListingsSettings,
  deps: ListingsDeps,
  now: number,
): EvaluationResult {
  const candidates: Candidate[] = [];
  if (deps.book.loadedAt === 0) return { candidates, evaluated: 0, warnings: ['listings loading'] };
  const rowsBy = new Map(view.rows.map((r) => [`${r.exchange}:${r.symbol}`, r]));
  let evaluated = 0;
  for (const l of deps.book.rows()) {
    const delisting = l.delistedAt !== null;
    if (delisting) {
      if (!s.signalDelistings || now - l.delistedAt! > s.delistingHours * 3_600_000) continue;
      if (s.delistingsUniverseOnly && !l.delistedTracked) continue;
    } else if (now - l.firstSeenAt > s.trackHours * 3_600_000) continue;
    if (!passesCommonFilters(s, l.exchange, l.asset)) continue;
    evaluated++;
    const { asset, own } = assetOf(view, l);
    const tier = own && asset ? tierOf(asset) : null;
    if (tier && !s.tiers.includes(tier)) continue;
    const row = rowsBy.get(`${l.exchange}:${l.symbol}`) ?? null;
    if (!delisting && s.minTurnover24hUsd > 0) {
      const t = row ? val(row.fields.turnover24h) : null;
      if (t === null || t < s.minTurnover24hUsd) continue;
    }
    const others = (asset ? (view.byAsset.get(asset.id) ?? []) : [])
      .filter((r) => r.exchange !== l.exchange)
      .map(venue);
    const mid = row ? midOf(row) : null;
    const otherMid = median(others.map((o) => o.mid).filter((v): v is number => v !== null));
    const r = row ? val(row.fields.fundingRate) : null;
    const iv = row ? val(row.fields.fundingIntervalHours) : null;
    const f24 = r === null || iv === null ? null : funding24h(r, iv);
    const bid = row ? val(row.fields.bid) : null;
    const ask = row ? val(row.fields.ask) : null;
    const lastRaw = row ? val(row.fields.last) : null;
    const m = row?.instrument?.multiplier ?? l.multiplier;
    const data: ListingsData = {
      kind: delisting ? 'delisting' : 'listing',
      asset: asset?.symbol ?? l.asset,
      exchange: l.exchange,
      symbol: l.symbol,
      url: row?.instrument?.url ?? null,
      firstSeenAt: l.firstSeenAt,
      launchTime: l.launchTime,
      delistedAt: l.delistedAt,
      tier,
      notMonitoredReason: own
        ? row
          ? null
          : 'in the universe, no live values yet'
        : 'not in the monitored universe (no price match with the other venues yet, or no price)',
      mid,
      last: lastRaw === null ? null : lastRaw / m,
      spreadPct: bid !== null && ask !== null && bid > 0 ? ((ask - bid) / ((ask + bid) / 2)) * 100 : null,
      funding:
        r !== null && iv !== null && f24 !== null
          ? {
              rate: r,
              intervalHours: iv,
              rate24hPct: f24 * 100,
              nextFundingTime: row ? val(row.fields.nextFundingTime) : null,
            }
          : null,
      oi: row ? oiOf(row, l, deps.history, mid) : null,
      turnover24h: row ? val(row.fields.turnover24h) : null,
      others,
      premiumPct: mid !== null && otherMid !== null ? pctDiff(mid, otherMid) : null,
      match: null,
    };
    data.match =
      others.length === 0
        ? null
        : own
          ? 'universe'
          : data.premiumPct === null
            ? 'unverified'
            : Math.abs(data.premiumPct) <= s.maxPriceMatchPct
              ? 'price'
              : 'mismatch';
    const sameCoin = data.match === 'universe' || data.match === 'price';
    const names = others.map((o) => exchangeName(o.exchange)).join(', ');
    const where =
      data.match === null
        ? 'not on any other monitored exchange'
        : data.match === 'mismatch'
          ? `same ticker on ${names}, but the price is far from theirs: probably a different coin`
          : data.match === 'unverified'
            ? `same ticker on ${names} (no price yet to confirm it is the same coin)`
            : `also on ${names}`;
    candidates.push({
      key: `${data.kind}:${l.exchange}:${l.symbol}`,
      exchange: l.exchange,
      symbol: l.symbol,
      asset: data.asset,
      direction: delisting ? 'DELISTED' : 'LISTED',
      value: data.premiumPct ?? 0,
      title: delisting
        ? `${data.asset}: ${l.symbol} left ${exchangeName(l.exchange)}'s tradable list (delisted, settling or close-only)`
        : `${data.asset}: new perpetual ${l.symbol} on ${exchangeName(l.exchange)} · ${where}${data.premiumPct !== null && sameCoin ? ` · ${pct(data.premiumPct)} vs the others` : ''}`,
      data,
      strength: 1,
      forceHigh:
        !delisting && s.highWhenTradedElsewhere && sameCoin
          ? `already trades on ${others.length} other monitored exchange${others.length > 1 ? 's' : ''}`
          : null,
    });
  }
  return { candidates, evaluated, warnings: [] };
}

export function listingsSignificantChange(previous: Candidate, next: Candidate): boolean {
  const a = previous.data as ListingsData;
  const b = next.data as ListingsData;
  // New information (first live values, funding, OI, another venue) or a premium change of 0.5 pp.
  if ((a.mid === null) !== (b.mid === null) || (a.funding === null) !== (b.funding === null)) return true;
  if ((a.oi === null) !== (b.oi === null) || a.others.length !== b.others.length) return true;
  if (a.match !== b.match) return true;
  return Math.abs(next.value - previous.value) >= 0.5;
}

export function formatListings(
  signal: { data: Record<string, unknown> },
  status: Parameters<typeof footer>[0],
): string {
  const d = signal.data as ListingsData;
  const name = link(`${d.symbol} on ${exchangeName(d.exchange)}`, d.url);
  if (d.kind === 'delisting')
    return [
      `🚪 <b>Delisting</b> · ${esc(d.asset)} · ${name}`,
      `Left the exchange's tradable list at ${utcTime(d.delistedAt ?? status.firstSeenAt)} (delisted, settling or close-only; the instrument list does not say which).`,
      d.others.length > 0
        ? `Still on: ${d.others.map((o) => link(exchangeName(o.exchange), o.url)).join(', ')}`
        : 'Not on any other monitored exchange.',
      footer(status),
    ].join('\n');
  const lines = [
    `🆕 <b>New listing</b> · ${esc(d.asset)} · ${name}${d.tier ? ` · tier ${d.tier}` : ''}`,
    `First seen ${utcTime(d.firstSeenAt)}${d.launchTime ? ` · exchange listing time ${utcTime(d.launchTime)}` : ''} · ${duration(status.updatedAt - d.firstSeenAt)} ago`,
    d.notMonitoredReason ? `<i>${esc(d.notMonitoredReason)}</i>` : '',
    `Mid ${price(d.mid)} · book spread ${pct(d.spreadPct, 3)} · funding ${d.funding ? `${pct(d.funding.rate * 100, 4)} per ${d.funding.intervalHours} h (${pct(d.funding.rate24hPct, 3)}/24h)` : '—'}`,
    d.oi
      ? `OI ${compact(d.oi.value)} (${usd(d.oi.usd)})${d.oi.changeSinceFirstPct !== null ? ` · ${pct(d.oi.changeSinceFirstPct)} since ${utcTime(d.oi.firstAt!)}` : ''} · turnover 24h ${usd(d.turnover24h)}`
      : `OI — · turnover 24h ${usd(d.turnover24h)}`,
    d.others.length === 0
      ? 'Not on any other monitored exchange.'
      : d.match === 'mismatch'
        ? `<b>Same ticker on</b> (new venue ${pct(d.premiumPct)} vs their median mid: probably a different coin):`
        : d.match === 'unverified'
          ? '<b>Same ticker on</b> (no price yet to confirm it is the same coin):'
          : `<b>Also trades on</b>${d.premiumPct !== null ? ` (new venue ${pct(d.premiumPct)} vs their median mid)` : ''}:`,
    ...d.others.map(
      (o) =>
        `• ${link(exchangeName(o.exchange), o.url)}: mid ${price(o.mid)} · funding ${pct(o.funding24hPct, 3)}/24h · turnover ${usd(o.turnover24h)}`,
    ),
    '<i>New listings are volatile and thin; prices per coin (contract multipliers applied).</i>',
    footer(status),
  ];
  return lines.filter(Boolean).join('\n');
}

/** Listings and delistings of one coin on different exchanges stay separate signals. */
export function listingsScopeGroup(c: { data: Record<string, unknown> }): string | null {
  const { kind, exchange } = c.data as Partial<ListingsData>;
  return kind && exchange ? `${kind}:${exchange}` : null;
}

export function createListingsScanner(deps: ListingsDeps): ScannerDefinition<ListingsSettings> {
  return {
    id: 'listings',
    intervalMs: 10_000,
    evaluate: (view, settings, now) => evaluateListings(view, settings, deps, now),
    format: formatListings,
    significantChange: listingsSignificantChange,
    scopeGroup: listingsScopeGroup,
  };
}
