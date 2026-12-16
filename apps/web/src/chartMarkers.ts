import {
  EXCHANGE_NAMES,
  SCANNERS,
  type ScannerId,
  type TerminalLiquidationBucket,
  type TerminalSignalMarker,
} from '@mip/core/types';
import type { ChartSettings } from './chartSettings';
import { formatUsdCompact } from './format';

/** Short labels drawn next to a signal marker. */
export const SCANNER_SHORT: Record<ScannerId, string> = {
  'fair-price': 'FP',
  'open-interest': 'OI',
  funding: 'FR',
  spread: 'SPR',
  twap: 'TWAP',
  liquidations: 'LIQ',
  carry: 'CARRY',
  activity: 'ACT',
  crowd: 'CROWD',
  listings: 'NEW',
  whales: 'WHALE',
  'lead-lag': 'LEAD',
};

export const scannerName = (id: ScannerId) => SCANNERS.find((s) => s.id === id)?.name ?? id;

/** Signals the chart shows under the current setting. */
export function shownSignals(
  signals: Iterable<TerminalSignalMarker>,
  mode: ChartSettings['signals'],
): TerminalSignalMarker[] {
  if (mode === 'off') return [];
  const out: TerminalSignalMarker[] = [];
  for (const s of signals)
    if (mode === 'all' || s.telegram === 'sent' || s.telegram === 'digested') out.push(s);
  return out;
}

/** Direction of a signal as the chart draws it: LONG / BUY up, SHORT / SELL down, else neutral. */
export function signalSide(direction: string | null): 'up' | 'down' | null {
  const d = direction?.toUpperCase() ?? '';
  if (d.startsWith('LONG') || d === 'BUY') return 'up';
  if (d.startsWith('SHORT') || d === 'SELL') return 'down';
  return null;
}

/** Plain-language description of a hovered signal marker. */
export function describeSignal(s: TerminalSignalMarker): string {
  const where = s.exchange ? EXCHANGE_NAMES[s.exchange] : 'cross-exchange';
  const tg =
    s.telegram === 'sent'
      ? 'posted to Telegram'
      : s.telegram === 'digested'
        ? 'in a Telegram digest'
        : s.telegram === 'digest'
          ? 'waiting for the Telegram digest'
          : 'dashboard only';
  const time = new Date(s.firstSeenAt).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return `${scannerName(s.scanner)} · ${time} · ${where} · ${s.importance === 'high' ? 'high importance' : 'normal'} · ${tg}${s.status === 'resolved' ? ' · resolved' : ''} — ${s.title}`;
}

/** Plain-language description of a candle's reported liquidations. */
export function describeLiquidations(b: TerminalLiquidationBucket, sources: string): string {
  const parts: string[] = [];
  if (b.longCount) parts.push(`longs ${formatUsdCompact(b.longUsd)} (${b.longCount})`);
  if (b.shortCount) parts.push(`shorts ${formatUsdCompact(b.shortUsd)} (${b.shortCount})`);
  return `Reported liquidations in this candle: ${parts.join(', ') || 'none'} · ${sources}`;
}
