import type { ExchangeId } from './exchanges.js';
import type { ExchangeDataHealth } from './market.js';

/** Lifecycle of a single managed WebSocket connection. */
export type ConnectionState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'stopped';

export interface ConnectionHealth {
  /** Stable name, e.g. "bybit/linear#0". */
  name: string;
  url: string;
  state: ConnectionState;
  /** Number of topics currently assigned to this connection. */
  topics: number;
  connectedAt: number | null;
  lastMessageAt: number | null;
  messages: number;
  reconnects: number;
  lastError: string | null;
  /** Reason given for the last state change (e.g. "stale: no data for 30000 ms"). */
  lastReason: string | null;
  lastStateChangeAt: number;
}

export interface RestHealth {
  requests: number;
  errors: number;
  rateLimited: number;
  lastError: string | null;
  lastErrorAt: number | null;
  /** Requests are held back until this time after a 429 / ban; null when not paused. */
  pausedUntil: number | null;
  avgLatencyMs: number | null;
}

export type ConnectorState =
  /** No connector exists yet for this exchange. */
  | 'not_implemented'
  /** Switched off by configuration. */
  | 'disabled'
  | 'starting'
  | 'ok'
  /** Running, but some connections are down or data is stale. */
  | 'degraded'
  | 'down'
  | 'stopped';

/**
 * Offset of the collector's clock to an exchange's server time (Stage 7, task 0.2), measured
 * once a minute NTP-style from the server-time endpoint.
 */
export interface ClockOffsetHealth {
  reference: ExchangeId;
  /** Server time − local time, ms. Positive: the local clock is behind. Null until measured. */
  offsetMs: number | null;
  /** Round trip of the sample used; the offset is accurate to about ± rttMs / 2. */
  rttMs: number | null;
  measuredAt: number | null;
  /** Why the last probe failed, or null. */
  error: string | null;
}

export interface ConnectorHealth {
  exchange: ExchangeId;
  state: ConnectorState;
  detail: string | null;
  connections: ConnectionHealth[];
  rest: RestHealth | null;
  /** Data quality, filled in by the collector from the live market state. */
  data?: ExchangeDataHealth | null;
  /** Local clock vs this exchange's server time; only on the reference exchange (Bybit). */
  clock?: ClockOffsetHealth | null;
  updatedAt: number;
}

/** A connection state transition, persisted and shown in the dashboard. */
export interface ConnectionStateEvent {
  exchange: ExchangeId;
  connection: string;
  state: ConnectionState | 'error';
  reason: string | null;
  at: number;
}

export const PROCESS_NAMES = ['collector', 'engine', 'api', 'simulator'] as const;
export type ProcessName = (typeof PROCESS_NAMES)[number];

export interface ProcessHeartbeat {
  name: ProcessName;
  pid: number;
  version: string;
  startedAt: number;
  ts: number;
}
