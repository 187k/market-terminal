/**
 * The analytical modules. Each becomes one Telegram bot / topic and one dashboard window. The
 * first five are the original scanners; Stage 7, Phase 3 added liquidations, carry, activity and crowd;
 * Phase 4 added listings, whales and lead-lag.
 */
export const SCANNER_IDS = [
  'fair-price',
  'open-interest',
  'funding',
  'spread',
  'twap',
  'liquidations',
  'carry',
  'activity',
  'crowd',
  'listings',
  'whales',
  'lead-lag',
] as const;

export type ScannerId = (typeof SCANNER_IDS)[number];

/** The four specified Open Interest windows. */
export const OI_WINDOWS = ['5m', '30m', '1h', '4h'] as const;
export type OiWindow = (typeof OI_WINDOWS)[number];

export interface ScannerInfo {
  id: ScannerId;
  name: string;
  summary: string;
}

export const SCANNERS: readonly ScannerInfo[] = [
  {
    id: 'fair-price',
    name: 'Fair Price Scanner',
    summary: 'Market price vs mark / fair price, and fair vs index price.',
  },
  {
    id: 'open-interest',
    name: 'Open Interest Scanner',
    summary: 'Sharp open-interest changes over 5 m, 30 m, 1 h and 4 h.',
  },
  {
    id: 'funding',
    name: 'Funding Rate Scanner',
    summary: 'Extreme funding and cross-exchange differences, normalised to 24 h.',
  },
  {
    id: 'spread',
    name: 'Cross-Exchange Spread Scanner',
    summary: 'Perp–perp price gaps with net spread after fees and slippage.',
  },
  {
    id: 'twap',
    name: 'TWAP / DCA Detector',
    summary: 'Large orders executed as many small trades; heuristic with confidence.',
  },
  {
    id: 'liquidations',
    name: 'Liquidation Cascades',
    summary: 'Unusual liquidations of one side across exchanges with OI falling, and when they stop.',
  },
  {
    id: 'carry',
    name: 'Carry (Funding + Basis)',
    summary: 'Funding difference between two venues over the coming settlements, net of books and fees.',
  },
  {
    id: 'activity',
    name: 'Activity Anomalies',
    summary: 'Volume, trades, range and OI far above the same time of day, on two or more exchanges.',
  },
  {
    id: 'crowd',
    name: 'Crowd Positioning',
    summary: 'Long/short ratios far from normal with funding and OI the same way; top traders vs everyone.',
  },
  {
    id: 'listings',
    name: 'New Listings',
    summary:
      'New perpetuals on any exchange (where else the coin trades, spread, funding, OI) and delistings.',
  },
  {
    id: 'whales',
    name: 'Hyperliquid Whales',
    summary: 'Large positions of public Hyperliquid wallets: opens, reductions, nearing liquidation.',
  },
  {
    id: 'lead-lag',
    name: 'Lead-Lag',
    summary: 'Which exchange moves first, the typical delay of the others, and venues still lagging a move.',
  },
];
