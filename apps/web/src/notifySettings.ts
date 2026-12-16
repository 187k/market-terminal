import { SCANNER_IDS, type NotificationItem, type ScannerId } from '@mip/core/types';

/**
 * Which notifications the dashboard shows and how it announces them. A viewer convenience
 * kept in the browser (localStorage); Telegram delivery itself is set per bot in the scanner
 * settings and is not changed from here.
 */
export interface NotifySettings {
  signals: {
    on: boolean;
    /** Only signals posted to Telegram (own message or digest). */
    telegramOnly: boolean;
    /** Only high-importance signals. */
    highOnly: boolean;
    /** Scanners shown; empty = all. */
    scanners: ScannerId[];
    /** Asset codes shown, e.g. "BTC, ETH"; empty = all. */
    assets: string;
  };
  alerts: boolean;
  /** Exchange and process state changes seen while the dashboard is open. */
  system: boolean;
  /** Pop-ups in the corner, a short sound, and the operating system's notifications. */
  toasts: boolean;
  sound: boolean;
  desktop: boolean;
}

export const DEFAULT_NOTIFY_SETTINGS: NotifySettings = {
  signals: { on: true, telegramOnly: false, highOnly: false, scanners: [], assets: '' },
  alerts: true,
  system: true,
  toasts: true,
  sound: false,
  desktop: false,
};

const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);

export function normalizeNotifySettings(raw: Partial<NotifySettings> | null | undefined): NotifySettings {
  const d = DEFAULT_NOTIFY_SETTINGS;
  const r = raw ?? {};
  return {
    signals: {
      on: bool(r.signals?.on, d.signals.on),
      telegramOnly: bool(r.signals?.telegramOnly, d.signals.telegramOnly),
      highOnly: bool(r.signals?.highOnly, d.signals.highOnly),
      scanners: Array.isArray(r.signals?.scanners)
        ? r.signals.scanners.filter((s): s is ScannerId => SCANNER_IDS.includes(s))
        : [],
      assets: typeof r.signals?.assets === 'string' ? r.signals.assets.slice(0, 500) : '',
    },
    alerts: bool(r.alerts, d.alerts),
    system: bool(r.system, d.system),
    toasts: bool(r.toasts, d.toasts),
    sound: bool(r.sound, d.sound),
    desktop: bool(r.desktop, d.desktop),
  };
}

export const parseAssets = (text: string): Set<string> =>
  new Set(
    text
      .split(/[\s,;]+/)
      .map((a) => a.trim().toUpperCase())
      .filter(Boolean),
  );

/** A dashboard-side notification (exchange or process state change). */
export interface SystemNotification {
  kind: 'system';
  id: string;
  at: number;
  title: string;
  tone: 'pos' | 'neg' | 'warn' | 'info';
}

export type FeedItem = NotificationItem | SystemNotification;

/** Whether a notification passes the user's filters. */
export function passes(item: FeedItem, s: NotifySettings, assets: Set<string>): boolean {
  if (item.kind === 'system') return s.system;
  if (item.kind === 'alert') return s.alerts;
  const f = s.signals;
  if (!f.on) return false;
  if (f.telegramOnly && item.telegram !== 'sent' && item.telegram !== 'digested') return false;
  if (f.highOnly && item.importance !== 'high') return false;
  if (f.scanners.length && !f.scanners.includes(item.scanner)) return false;
  if (assets.size && !assets.has(item.asset.toUpperCase())) return false;
  return true;
}
