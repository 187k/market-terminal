import type { ExchangeId } from './exchanges.js';

/**
 * How a venue's move time was taken (Stage 7, Phase 4.4): the exchange's own event time, or the
 * local receive time minus the venue's measured median feed delay ("corrected"), or the plain
 * receive time when no delay has been measured yet.
 */
export type LeadLagTiming = 'exchange' | 'corrected' | 'receive';

export interface LeadLagMoveVenue {
  exchange: ExchangeId;
  symbol: string;
  /** Mid at the start of the window, quote per contract base unit. */
  refMid: number;
  /** Mid move from the start of the window to the newest sample, percent. */
  movePct: number | null;
  /** First time it moved half the detection threshold the same way; null = not (yet). */
  crossAt: number | null;
  /** crossAt − the leader's, ms. */
  delayMs: number | null;
  timing: LeadLagTiming;
}

/** A fast move of one coin, recorded by the collector from every quote update. */
export interface LeadLagMove {
  /** `${assetId}:${leaderAt}`. */
  id: string;
  assetId: string;
  asset: string;
  direction: 'up' | 'down';
  detectedAt: number;
  leader: ExchangeId;
  leaderAt: number;
  /** The leader's move over the window when the move was detected, percent (signed). */
  leaderMovePct: number;
  /** Detection threshold; a venue "crossed" at half of it. */
  thresholdPct: number;
  windowMs: number;
  venues: LeadLagMoveVenue[];
  /** False while followers can still cross (the window after detection); then stored. */
  final: boolean;
}

/** Moves of the last minute, published by the collector every second (Redis). */
export interface StoredLeadLagMoves {
  ts: number;
  moves: LeadLagMove[];
}
