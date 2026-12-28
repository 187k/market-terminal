import type {
  CommonSettings,
  ExchangeId,
  RelatedFinding,
  ScannerId,
  SignalDto,
  SignalImportance,
} from '@mip/core';
import type { MarketView } from '../view.js';

/** A condition a scanner found in the current market view. */
export interface Candidate {
  /** Deduplication key within the scanner (e.g. "bybit:BTCUSDT:LONG"). */
  key: string;
  exchange: ExchangeId | null;
  symbol: string | null;
  asset: string;
  direction: string | null;
  /** Primary metric, e.g. deviation in percent. Signed. */
  value: number;
  /** One-line summary, e.g. "LONG BTCUSDT on Bybit: market −0.62 % below fair". */
  title: string;
  /** Scanner-specific details; JSON-serialisable. */
  data: Record<string, unknown>;
  /**
   * Metric ÷ the open threshold (Stage 7 hysteresis). ≥ 1 can open a signal; between the
   * scanner's `resolveRatio` and 1 it only keeps an open signal alive. Scanners do not emit
   * candidates below `resolveRatio`.
   */
  strength: number;
  /** Makes the signal `high` regardless of strength; the text is the reason shown. */
  forceHigh?: string | null;
  /**
   * Keeps the signal at `normal` importance whatever its strength (unless `forceHigh`); the text
   * is the reason shown, e.g. a fair-price deviation that funding already pays for (Stage 7, 2B).
   */
  normalOnly?: string | null;
}

export interface EvaluationResult {
  candidates: Candidate[];
  /** How many instruments / assets were looked at. */
  evaluated: number;
  /** Shown in the scanner status (e.g. "OI history warming up"). */
  warnings: string[];
}

export interface ScannerDefinition<S extends CommonSettings = CommonSettings> {
  id: ScannerId;
  /** How often to evaluate. */
  intervalMs: number;
  evaluate(view: MarketView, settings: S, now: number): EvaluationResult | Promise<EvaluationResult>;
  /** One line for the digest (HTML); defaults to the escaped title. */
  digestLine?(signal: SignalDto): string;
  /** Telegram message (HTML) for a signal; `status` tells whether it is open or resolved. */
  format(
    signal: { value: number; data: Record<string, unknown>; title: string },
    status: FormatStatus,
  ): string;
  /** Overrides the default "relative change of `value` ≥ significantChangePct". */
  significantChange?(previous: Candidate, next: Candidate, settings: S): boolean;
  /**
   * Kind of finding for the cooldown scope, read from a signal's data (so restored signals map the
   * same way). Findings of different groups on one coin stay separate signals: e.g. a liquidation
   * cascade and the later "cascade exhausting" (Stage 7, Phase 4 fix). Without it a cross-exchange
   * finding (`exchange: null`) is one venue-pair signal per coin, as for Spread and Carry.
   */
  scopeGroup?(c: { data: Record<string, unknown> }): string | null;
  /**
   * Findings of one candidate the demo-trading triggers track separately (Stage 8), e.g. each Open
   * Interest window past its threshold. Default: the candidate itself.
   */
  triggerParts?(
    c: Candidate,
    settings: S,
  ): { key: string; strength: number; direction?: string | null; value?: number }[];
  /** A change of this text while the finding is open is recorded as an "updated" trigger (Stage 8). */
  triggerState?(c: Candidate): string | null;
}

export interface FormatStatus {
  state: 'active' | 'resolved';
  firstSeenAt: number;
  updatedAt: number;
  updates: number;
  importance?: SignalImportance;
  importanceReason?: string | null;
  /** Findings merged into this signal by the cooldown scope (listed under the message). */
  related?: RelatedFinding[];
}

/** Common filters every scanner applies to a row (exchange, asset include / exclude). */
export function passesCommonFilters(
  s: CommonSettings,
  exchange: ExchangeId | null,
  assetCode: string,
): boolean {
  if (exchange && s.exchanges.length > 0 && !s.exchanges.includes(exchange)) return false;
  const code = assetCode.toUpperCase();
  if (s.includeAssets.length > 0 && !s.includeAssets.some((a) => a.toUpperCase() === code)) return false;
  if (s.excludeAssets.some((a) => a.toUpperCase() === code)) return false;
  return true;
}
