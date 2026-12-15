import { describe, expect, it } from 'vitest';
import { defaultSettings, type ListingsData, type ListingsSettings } from '@mip/core';
import type { ListingRow } from '../listing-book.js';
import { evaluateListings, formatListings, listingsScopeGroup } from './listings.js';
import { historyOf, makeView } from './test-view.js';

const s = defaultSettings('listings') as ListingsSettings;
const now = Date.UTC(2026, 11, 11, 12, 0, 0);
const status = { state: 'active' as const, firstSeenAt: now, updatedAt: now, updates: 0 };

const listing = (o: Partial<ListingRow> = {}): ListingRow => ({
  exchange: 'bybit',
  symbol: 'NEWUSDT',
  asset: 'NEW',
  multiplier: 1,
  firstSeenAt: now - 10 * 60_000,
  launchTime: null,
  delistedAt: null,
  delistedTracked: false,
  ...o,
});

const book = (rows: ListingRow[]) => ({ rows: () => rows, loadedAt: now });

const view = makeView(
  [
    {
      exchange: 'bybit',
      symbol: 'NEWUSDT',
      asset: 'NEW',
      values: {
        bid: 1.01,
        ask: 1.03,
        last: 1.02,
        openInterest: 3_000,
        fundingRate: 0.0005,
        fundingIntervalHours: 4,
      },
    },
    {
      exchange: 'binance',
      symbol: 'NEWUSDT',
      asset: 'NEW',
      values: { bid: 0.99, ask: 1.01, turnover24h: 5e6 },
    },
    { exchange: 'okx', symbol: 'NEW-USDT-SWAP', asset: 'NEW', values: { bid: 0.995, ask: 1.005 } },
  ],
  now,
);

describe('New Listings bot (Stage 7, Phase 4.2)', () => {
  it('reports a new perpetual with the other venues, premium, funding and OI change', () => {
    const history = historyOf({ 'bybit:NEWUSDT': [{ ts: now - 9 * 60_000, openInterest: 2_000 }] });
    const r = evaluateListings(view, s, { book: book([listing()]), history }, now);
    expect(r.candidates).toHaveLength(1);
    const c = r.candidates[0]!;
    const d = c.data as ListingsData;
    expect(c.direction).toBe('LISTED');
    expect(d.others.map((o) => o.exchange).sort()).toEqual(['binance', 'okx']);
    expect(d.mid).toBeCloseTo(1.02, 9);
    // Median of the other mids is 1.0: the new venue is 2 % above.
    expect(d.premiumPct).toBeCloseTo(2, 6);
    expect(d.funding?.rate24hPct).toBeCloseTo(0.3, 9);
    expect(d.oi?.changeSinceFirstPct).toBeCloseTo(50, 9);
    expect(d.match).toBe('universe');
    expect(c.forceHigh).toMatch(/2 other monitored exchanges/);
    expect(listingsScopeGroup(c)).toBe('listing:bybit');
    const text = formatListings(c, status);
    expect(text).toContain('New listing');
    expect(text).toContain('not a trading recommendation');
  });

  it('stops after trackHours and never reports a listing it has no live values for as priced', () => {
    const old = evaluateListings(
      view,
      s,
      {
        book: book([listing({ firstSeenAt: now - (s.trackHours + 1) * 3_600_000 })]),
        history: historyOf({}),
      },
      now,
    );
    expect(old.candidates).toHaveLength(0);
    const unknown = evaluateListings(
      view,
      s,
      { book: book([listing({ exchange: 'gate', symbol: 'NEW_USDT' })]), history: historyOf({}) },
      now,
    );
    const d = unknown.candidates[0]!.data as ListingsData;
    expect(d.mid).toBeNull();
    expect(d.funding).toBeNull();
    expect(d.notMonitoredReason).toMatch(/not in the monitored universe/);
    // The ticker is still found on the venues that are monitored, but not confirmed as the same coin.
    expect(d.others).toHaveLength(3);
    expect(d.match).toBe('unverified');
    expect(unknown.candidates[0]!.forceHigh).toBeNull();
  });

  it('does not take a ticker collision for the same coin', () => {
    // Gate lists "NEW" at 50 while the monitored NEW trades near 1: a different coin.
    const v = makeView(
      [
        { exchange: 'binance', symbol: 'NEWUSDT', asset: 'NEW', values: { bid: 0.99, ask: 1.01 } },
        { exchange: 'gate', symbol: 'NEW_USDT', asset: 'NEW', values: { bid: 49.9, ask: 50.1 } },
      ],
      now,
    );
    const a = v.universe!.assets[0]!;
    (a as { instruments: typeof a.instruments }).instruments = a.instruments.filter(
      (i) => i.exchange !== 'gate',
    );
    const r = evaluateListings(
      v,
      s,
      { book: book([listing({ exchange: 'gate', symbol: 'NEW_USDT' })]), history: historyOf({}) },
      now,
    );
    const c = r.candidates[0]!;
    expect((c.data as ListingsData).match).toBe('mismatch');
    expect(c.forceHigh).toBeNull();
    expect(c.title).toMatch(/probably a different coin/);
  });

  it('reports delistings of monitored instruments only, within delistingHours', () => {
    const rows = [
      listing({ symbol: 'NEWUSDT', delistedAt: now - 60_000, delistedTracked: true }),
      listing({ exchange: 'gate', symbol: 'NEW_USDT', delistedAt: now - 60_000, delistedTracked: false }),
    ];
    const r = evaluateListings(view, s, { book: book(rows), history: historyOf({}) }, now);
    expect(r.candidates.map((c) => c.direction)).toEqual(['DELISTED']);
    const off = evaluateListings(
      view,
      { ...s, signalDelistings: false },
      { book: book(rows), history: historyOf({}) },
      now,
    );
    expect(off.candidates).toHaveLength(0);
  });

  it('waits for the book to load', () => {
    const r = evaluateListings(
      view,
      s,
      { book: { rows: () => [], loadedAt: 0 }, history: historyOf({}) },
      now,
    );
    expect(r.warnings).toEqual(['listings loading']);
  });
});
