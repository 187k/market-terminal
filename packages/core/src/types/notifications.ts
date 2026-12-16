import type { ExchangeId } from './exchanges.js';
import type { ScannerId } from './scanners.js';
import type { SignalImportance, TelegramState } from './signals.js';

/**
 * Price alerts and the dashboard's notification centre. Alerts are set by the dashboard user
 * on one instrument and checked by the API against the collector's live last price. They are
 * analytical reminders: nothing is traded when one fires.
 */

/** `above`: fires once the last price is at or above the level; `below`: at or below. */
export const PRICE_ALERT_CONDITIONS = ['above', 'below'] as const;
export type PriceAlertCondition = (typeof PRICE_ALERT_CONDITIONS)[number];

export const isPriceAlertCondition = (v: unknown): v is PriceAlertCondition =>
  (PRICE_ALERT_CONDITIONS as readonly unknown[]).includes(v);

/** Active alerts at most (all instruments together). */
export const MAX_ACTIVE_ALERTS = 200;
export const ALERT_NOTE_MAX = 200;

export type PriceAlertStatus = 'active' | 'triggered';

export interface PriceAlertDto {
  id: string;
  exchange: ExchangeId;
  symbol: string;
  /** Universe asset code. */
  asset: string;
  condition: PriceAlertCondition;
  /** Price per contract base unit, as the exchange quotes the instrument. */
  price: number;
  note: string | null;
  status: PriceAlertStatus;
  createdAt: number;
  /** Live last price when the alert was set; null if none was fresh. */
  createdLast: number | null;
  triggeredAt: number | null;
  /** The last price that fired the alert. */
  triggerPrice: number | null;
}

/** `GET /api/alerts`: active alerts and those fired within the last day, newest first. */
export interface AlertsResponse {
  alerts: PriceAlertDto[];
  limit: number;
  ts: number;
}

/** `POST /api/alerts`. Without `condition` the side follows from the current last price. */
export interface CreateAlertRequest {
  exchange: ExchangeId;
  symbol: string;
  price: number;
  condition?: PriceAlertCondition;
  note?: string;
}

/** A bot signal as a notification (it opened; Telegram tells whether and how it was posted). */
export interface SignalNotification {
  kind: 'signal';
  id: string;
  at: number;
  signalId: string;
  scanner: ScannerId;
  asset: string;
  exchange: ExchangeId | null;
  symbol: string | null;
  direction: string | null;
  title: string;
  importance: SignalImportance;
  telegram: TelegramState;
}

/** A price alert that fired. */
export interface AlertNotification {
  kind: 'alert';
  id: string;
  at: number;
  alertId: string;
  exchange: ExchangeId;
  symbol: string;
  asset: string;
  condition: PriceAlertCondition;
  price: number;
  triggerPrice: number | null;
  note: string | null;
}

export type NotificationItem = SignalNotification | AlertNotification;

/**
 * `GET /api/notifications` and realtime topic `notifications`: signals that opened and alerts
 * that fired in the last `windowHours`, newest first, at most `limit` of each kind.
 */
export interface NotificationsResponse {
  items: NotificationItem[];
  windowHours: number;
  limit: number;
  ts: number;
}
