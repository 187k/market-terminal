import {
  detectionHash,
  hashOf,
  SIM_RULES,
  type CommonSettings,
  type ScannerId,
  type SimOwnSource,
  type SimPlan,
} from '@mip/core';
import type { StrategyContext } from './context.js';
import type { Trade } from './model.js';
import type { Quotes } from './quotes.js';
import { A2 } from './strategies/carry.js';
import { B1, B1H } from './strategies/cascade.js';
import { A1 } from './strategies/spot-carry.js';
import { B6A, B6AH, B6B, B6BH } from './strategies/funding-time.js';
import { B3, B3H } from './strategies/new-positions.js';
import { B8, B8H } from './strategies/twap.js';
import type { Trigger } from './trigger-feed.js';

/** A strategy's answer to an opportunity: a plan, or why not. */
export type Decision =
  | {
      plan: SimPlan;
      asset: string;
      dedupeKey: string;
      /** Moment the entry delay is counted from; default: the decision itself. */
      entryAt?: number;
      priority: number;
    }
  | { declined: string; asset: string; dedupeKey: string };

/** A funding settlement one hour ahead with an extreme rate (strategy B6). */
export interface SettlementEvent {
  asset: string;
  assetId: string;
  settleAt: number;
  /** Rate with the largest size among the coin's exchanges, fraction per interval. */
  rate: number;
  exchange: string;
  symbol: string;
  hours: number | null;
  /** Exchanges past the threshold disagree on who pays. */
  conflict: boolean;
}

/**
 * The strategy variants (Stage 8, docs/stage-8-prompt.md §6 and §7): exactly 30, described in code and
 * never edited from the dashboard. Parameters were fixed before the first trade and are not tuned on
 * results; a change of any of them, of the rules or of a scanner setting they depend on is a new version
 * with new accounts.
 */
export interface VariantDef {
  id: string;
  name: string;
  /** Raised by hand when the logic changes. */
  rules: number;
  hypothesis: string;
  /** The rules in plain words, for the dashboard. */
  description: string[];
  wave: 1 | 2;
  params: Record<string, unknown>;
  /** Scanner whose findings it trades; null = its own schedule. */
  scanner: ScannerId | null;
  /** For a variant without a scanner: where its opportunities come from (default: the funding schedule). */
  source?: SimOwnSource;
  /** Trades the opposite BTC position alongside (C1). */
  hedged: boolean;
  /** Usual holding time, for grouping trades into independent clusters. */
  horizonMs: number;
  /** Cheap check whether a trigger concerns this strategy at all. */
  wants?(t: Trigger): boolean;
  onTrigger?(t: Trigger, ctx: StrategyContext): Promise<Decision | null>;
  onSettlement?(e: SettlementEvent, ctx: StrategyContext): Promise<Decision | null>;
  /**
   * Looks at the market itself every `everyMs`, in the background: it may ask for order books, and the
   * positions are checked meanwhile. Never runs twice at once.
   */
  watch?: { everyMs: number; run(ctx: StrategyContext): Promise<Decision[]> };
  exitRule?(trade: Trade, quotes: Quotes, now: number, ctx: StrategyContext): { detail: string } | null;
}

/**
 * First wave (phase 2) and A1 (phase 5): 12 of the 30 variants. The second wave starts on the owner's
 * decision.
 */
export const VARIANTS: readonly VariantDef[] = [A1, A2, B1, B1H, B3, B3H, B6B, B6BH, B6A, B6AH, B8, B8H];

/** Identity of a variant's frozen rules: any difference is a new version with new accounts. */
export function paramsHash(
  v: Pick<VariantDef, 'rules' | 'params' | 'scanner'>,
  settings: ReadonlyMap<ScannerId, Record<string, unknown>> = new Map(),
): string {
  const own = v.scanner ? settings.get(v.scanner) : undefined;
  return hashOf({
    rules: v.rules,
    params: v.params,
    account: SIM_RULES,
    scanner: own ? detectionHash(own as CommonSettings & Record<string, unknown>) : null,
  });
}
