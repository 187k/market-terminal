import type { TerminalScope } from '@mip/core/types';
import type { VwapAnchor } from '@mip/analytics';

/**
 * What the terminal chart shows: indicators, data panels and markers. A viewer convenience,
 * so it lives in the browser (localStorage), like the dashboard filters.
 */
export interface ChartSettings {
  /** Up to three EMAs on the price. */
  ema: { on: boolean; period: number }[];
  vwap: { on: boolean; anchor: VwapAnchor };
  rsi: { on: boolean; period: number };
  volume: { on: boolean; maOn: boolean; maPeriod: number };
  panels: Record<PanelId, boolean>;
  /** One exchange's instrument, or the asset summed over every exchange. */
  scope: TerminalScope;
  /** Bot signals: all of this asset's, only those posted to Telegram, or none. */
  signals: 'all' | 'telegram' | 'off';
  /** Reported liquidations per candle of at least `minUsd` (each side separately). */
  liquidations: { on: boolean; minUsd: number };
}

export const PANEL_IDS = ['oi', 'oiChange', 'cvd', 'funding', 'longShort'] as const;
export type PanelId = (typeof PANEL_IDS)[number];

export const PANEL_LABELS: Record<PanelId, string> = {
  oi: 'Open interest',
  oiChange: 'ΔOI',
  cvd: 'CVD',
  funding: 'Funding',
  longShort: 'Long/short',
};

export const EMA_COLORS = ['#f0b90b', '#b26bff', '#3bc9db'];
export const VWAP_COLOR = '#ff8a3d';
export const VOLUME_MA_COLOR = '#9aa4b2';

export const DEFAULT_CHART_SETTINGS: ChartSettings = {
  ema: [
    { on: true, period: 20 },
    { on: true, period: 50 },
    { on: false, period: 200 },
  ],
  vwap: { on: false, anchor: 'day' },
  rsi: { on: false, period: 14 },
  volume: { on: true, maOn: false, maPeriod: 20 },
  panels: { oi: true, oiChange: false, cvd: true, funding: true, longShort: false },
  scope: 'exchange',
  signals: 'all',
  liquidations: { on: true, minUsd: 50_000 },
};

const clampInt = (v: unknown, lo: number, hi: number, fallback: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= lo && n <= hi ? n : fallback;
};

/** Repairs settings read from storage (older versions, hand edits): unknown values fall back to defaults. */
export function normalizeChartSettings(raw: Partial<ChartSettings> | null | undefined): ChartSettings {
  const d = DEFAULT_CHART_SETTINGS;
  const r = raw ?? {};
  return {
    ema: d.ema.map((def, i) => {
      const e = r.ema?.[i];
      return {
        on: typeof e?.on === 'boolean' ? e.on : def.on,
        period: clampInt(e?.period, 1, 500, def.period),
      };
    }),
    vwap: {
      on: typeof r.vwap?.on === 'boolean' ? r.vwap.on : d.vwap.on,
      anchor: r.vwap?.anchor === 'week' || r.vwap?.anchor === 'month' ? r.vwap.anchor : 'day',
    },
    rsi: {
      on: typeof r.rsi?.on === 'boolean' ? r.rsi.on : d.rsi.on,
      period: clampInt(r.rsi?.period, 2, 100, d.rsi.period),
    },
    volume: {
      on: typeof r.volume?.on === 'boolean' ? r.volume.on : d.volume.on,
      maOn: typeof r.volume?.maOn === 'boolean' ? r.volume.maOn : d.volume.maOn,
      maPeriod: clampInt(r.volume?.maPeriod, 2, 500, d.volume.maPeriod),
    },
    panels: Object.fromEntries(
      Object.entries(d.panels).map(([k, v]) => {
        const stored = r.panels?.[k as PanelId];
        return [k, typeof stored === 'boolean' ? stored : v];
      }),
    ) as Record<PanelId, boolean>,
    scope: r.scope === 'all' ? 'all' : 'exchange',
    signals: r.signals === 'telegram' || r.signals === 'off' ? r.signals : 'all',
    liquidations: {
      on: typeof r.liquidations?.on === 'boolean' ? r.liquidations.on : d.liquidations.on,
      minUsd: clampInt(r.liquidations?.minUsd, 0, 1e10, d.liquidations.minUsd),
    },
  };
}
