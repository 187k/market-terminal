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
  /** First update showing it moved half the detection threshold the same way; null = not (yet). */
  crossAt: number | null;
  /**
   * Newest update before crossAt that still showed it unmoved (the newest update when it has not
   * moved): the move happened in (notMovedAt, crossAt]. Absent in moves stored before 2026-12-11.
   */
  notMovedAt?: number | null;
  /** crossAt − the leader's, ms (an upper bound: the feed may show the move up to one update late). */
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
  /** The venue whose update showed the move first. */
  leader: ExchangeId;
  leaderAt: number;
  /**
   * Every other venue was still seen unmoved at or after leaderAt, so the leader provably moved
   * first; false = the first moves fall within the feeds' update intervals (not provable).
   */
  clearLead: boolean;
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
