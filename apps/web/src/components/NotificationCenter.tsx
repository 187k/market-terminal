import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  EXCHANGE_NAMES,
  SCANNERS,
  type AlertsResponse,
  type CandleInterval,
  type ExchangeId,
  type NotificationsResponse,
  type SystemStatus,
  type UniverseAsset,
} from '@mip/core/types';
import { api } from '../api';
import { scannerName } from '../chartMarkers';
import { formatAge } from '../format';
import { useNow, usePersistentState, useTopic } from '../hooks';
import {
  DEFAULT_NOTIFY_SETTINGS,
  normalizeNotifySettings,
  parseAssets,
  passes,
  type FeedItem,
  type NotifySettings,
  type SystemNotification,
} from '../notifySettings';
import { navigate } from '../route';

const TOAST_MS = 10_000;
const MAX_TOASTS = 5;
const MAX_SYSTEM = 50;
const fetchNotifications = () => api.notifications();
const fetchAlerts = () => api.alerts();

type Tab = 'all' | 'signal' | 'alert' | 'system' | 'settings';

/** The interval last used in the terminal, so a notification opens the chart the user knows. */
function savedInterval(): CandleInterval {
  try {
    const raw = JSON.parse(localStorage.getItem('mip.terminal.v1') ?? '{}') as { interval?: CandleInterval };
    return raw.interval ?? '5m';
  } catch {
    return '5m';
  }
}

/** A short tone through Web Audio (no sound file to load). */
function beep(high: boolean) {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = high ? 880 : 660;
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.15, ctx.currentTime + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.26);
    osc.onended = () => void ctx.close();
  } catch {
    // Audio unavailable (no device, or blocked until the user interacts with the page).
  }
}

function describe(item: FeedItem): { title: string; detail: string; tone: string } {
  if (item.kind === 'system') return { title: item.title, detail: 'Dashboard', tone: item.tone };
  if (item.kind === 'alert') {
    const where = `${EXCHANGE_NAMES[item.exchange]} ${item.symbol}`;
    return {
      title: `${item.asset} ${item.condition === 'above' ? 'rose to' : 'fell to'} ${item.price}`,
      detail: `Price alert · ${where}${item.triggerPrice !== null ? ` · last ${item.triggerPrice}` : ''}${item.note ? ` · ${item.note}` : ''}`,
      tone: 'info',
    };
  }
  const tg =
    item.telegram === 'sent'
      ? 'Telegram post'
      : item.telegram === 'digested'
        ? 'Telegram digest'
        : item.telegram === 'digest'
          ? 'waiting for digest'
          : item.telegram === 'queued'
            ? 'Telegram queued'
            : item.telegram === 'failed'
              ? 'Telegram failed'
              : 'dashboard only';
  const dir = item.direction?.toUpperCase() ?? '';
  return {
    title: item.title,
    detail: `${scannerName(item.scanner)} · ${item.exchange ? EXCHANGE_NAMES[item.exchange] : 'cross-exchange'} · ${tg}${item.importance === 'high' ? ' · high' : ''}`,
    tone:
      dir.startsWith('LONG') || dir === 'BUY'
        ? 'pos'
        : dir.startsWith('SHORT') || dir === 'SELL'
          ? 'neg'
          : 'info',
  };
}

type ToastIcon = 'telegram' | 'up' | 'down' | 'signal' | 'alert' | 'system';

/** What a pop-up shows: a source line in bold, the message, and a short meta line. */
function toastView(item: FeedItem): {
  icon: ToastIcon;
  head: string;
  body: string;
  meta: string;
  tone: string;
} {
  const d = describe(item);
  if (item.kind === 'system')
    return { icon: 'system', head: 'Market Intelligence', body: d.title, meta: 'System', tone: d.tone };
  if (item.kind === 'alert') {
    const where = `${EXCHANGE_NAMES[item.exchange]} ${item.symbol}`;
    return {
      icon: 'alert',
      head: 'Price alert',
      body: d.title,
      meta: `${where}${item.triggerPrice !== null ? ` · last ${item.triggerPrice}` : ''}${item.note ? ` · ${item.note}` : ''}`,
      tone: d.tone,
    };
  }
  const posted = item.telegram === 'sent' || item.telegram === 'digested';
  return {
    icon: posted ? 'telegram' : d.tone === 'pos' ? 'up' : d.tone === 'neg' ? 'down' : 'signal',
    head: scannerName(item.scanner),
    body: d.title,
    meta: `${item.exchange ? EXCHANGE_NAMES[item.exchange] : 'Cross-exchange'} · ${
      item.telegram === 'sent'
        ? 'posted to Telegram'
        : item.telegram === 'digested'
          ? 'in a Telegram digest'
          : 'dashboard'
    }${item.importance === 'high' ? ' · high importance' : ''}`,
    tone: d.tone,
  };
}

const ICON_PATHS: Record<ToastIcon, string> = {
  // A paper plane: the signal went out to Telegram.
  telegram:
    'M21.4 4.2 2.9 11.4c-1 .4-1 1.8.1 2.1l4.6 1.4 1.8 5.6c.2.7 1.1.9 1.6.4l2.6-2.5 4.8 3.5c.6.4 1.4.1 1.6-.6l3.3-15.6c.2-.9-.7-1.7-1.6-1.3ZM9.7 14.4l-.6 3.6-1.1-3.5 9.6-6.7-7.9 6.6Z',
  up: 'M12 5 5 12h4.5v7h5v-7H19l-7-7Z',
  down: 'M12 19 19 12h-4.5V5h-5v7H5l7 7Z',
  signal: 'M3 17h3l3-8 4 12 3-9 2 5h3v2h-4.3L16 16l-3 9-4-12-1.6 4H3v0Z',
  alert:
    'M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6V11a7 7 0 0 0-5.5-6.84V3.5a1.5 1.5 0 0 0-3 0v.66A7 7 0 0 0 5 11v5l-2 2v1h18v-1l-2-2Z',
  system: 'M4 4h16v12H4V4Zm2 2v8h12V6H6Zm2 12h8v2H8v-2Z',
};

type Toast = { item: FeedItem; until: number; test?: boolean };

/** A sample pop-up for the settings' "Show a test pop-up" button; it opens nothing. */
const testToast = (at: number): Toast => ({
  item: {
    kind: 'system',
    id: `test:${at}`,
    at,
    title: 'Test pop-up: new items will look like this',
    tone: 'info',
  },
  until: at + TOAST_MS,
  test: true,
});

/**
 * The bell in the top bar: bot signals (and whether Telegram posted them), price alerts that
 * fired, and exchange / process state changes, with pop-ups, sound and desktop notifications
 * as the user chooses. Clicking a signal or alert opens the terminal at that moment.
 */
export function NotificationCenter({
  status,
  onUnauthorized,
}: {
  status: SystemStatus | null;
  onUnauthorized: () => void;
}) {
  const now = useNow(15_000);
  const feed = useTopic<NotificationsResponse>('notifications', fetchNotifications, 5_000, onUnauthorized);
  const alerts = useTopic<AlertsResponse>('alerts', fetchAlerts, 10_000, onUnauthorized);
  const [stored, setStored] = usePersistentState<NotifySettings>('mip.notify.v1', DEFAULT_NOTIFY_SETTINGS);
  const settings = useMemo(() => normalizeNotifySettings(stored), [stored]);
  const [read, setRead] = usePersistentState<{ at: number }>('mip.notify.read.v1', { at: 0 });
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>('all');
  const [system, setSystem] = useState<SystemNotification[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [hovered, setHovered] = useState(false);
  const known = useRef<Set<string> | null>(null);
  const universe = useRef<UniverseAsset[] | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const assets = useMemo(() => parseAssets(settings.signals.assets), [settings.signals.assets]);

  // Exchange and process state changes, seen while the dashboard is open.
  const prev = useRef<Map<string, string> | null>(null);
  useEffect(() => {
    if (!status) return;
    const cur = new Map<string, string>();
    for (const e of status.exchanges) cur.set(`ex:${e.exchange}`, e.state);
    for (const p of status.processes) cur.set(`proc:${p.name}`, p.alive ? 'alive' : 'dead');
    const before = prev.current;
    prev.current = cur;
    if (!before) return;
    const out: SystemNotification[] = [];
    const at = Date.now();
    for (const [k, state] of cur) {
      const was = before.get(k);
      if (was === undefined || was === state) continue;
      const [kind, name] = k.split(':') as [string, string];
      if (kind === 'ex') {
        if (!['ok', 'degraded', 'down'].includes(state) || !['ok', 'degraded', 'down'].includes(was))
          continue;
        const ex = EXCHANGE_NAMES[name as ExchangeId] ?? name;
        out.push({
          kind: 'system',
          id: `sys:${k}:${at}`,
          at,
          title: state === 'ok' ? `${ex} is back to normal` : `${ex} is ${state} (was ${was})`,
          tone: state === 'ok' ? 'pos' : state === 'down' ? 'neg' : 'warn',
        });
      } else
        out.push({
          kind: 'system',
          id: `sys:${k}:${at}`,
          at,
          title: state === 'alive' ? `${name} is running again` : `${name} stopped sending heartbeats`,
          tone: state === 'alive' ? 'pos' : 'neg',
        });
    }
    if (out.length) setSystem((s) => [...out, ...s].slice(0, MAX_SYSTEM));
  }, [status]);

  const items: FeedItem[] = useMemo(
    () => [...(feed.data?.items ?? []), ...system].sort((a, b) => b.at - a.at),
    [feed.data, system],
  );
  const shown = useMemo(() => items.filter((i) => passes(i, settings, assets)), [items, settings, assets]);
  const unread = shown.filter((i) => i.at > read.at).length;

  // Announce what is new since the page loaded (not what was already there).
  useEffect(() => {
    if (!feed.data) return;
    if (known.current === null) {
      known.current = new Set(items.map((i) => i.id));
      return;
    }
    const fresh = items.filter((i) => !known.current!.has(i.id));
    for (const i of fresh) known.current.add(i.id);
    const announce = fresh.filter((i) => passes(i, settings, assets));
    if (!announce.length) return;
    if (settings.toasts) {
      const until = Date.now() + TOAST_MS;
      setToasts((t) => [...announce.map((item) => ({ item, until })), ...t].slice(0, MAX_TOASTS));
    }
    if (settings.sound) beep(announce.some((i) => i.kind !== 'signal' || i.importance === 'high'));
    if (settings.desktop && typeof Notification !== 'undefined' && Notification.permission === 'granted')
      for (const i of announce.slice(0, 3)) {
        const d = describe(i);
        const n = new Notification(d.title, { body: d.detail, tag: i.id });
        n.onclick = () => {
          window.focus();
          void openItem(i);
        };
      }
    // openItem is stable enough: it only reads refs and the saved interval.
  }, [items]);

  // Pop-ups close by themselves, each after its own time; pointing at them keeps them open
  // (their time starts again when the pointer leaves).
  useEffect(() => {
    if (!toasts.length) return;
    if (hovered) return;
    const next = Math.min(...toasts.map((x) => x.until));
    const timer = setTimeout(
      () => setToasts((t) => t.filter((x) => x.until > Date.now())),
      Math.max(0, next - Date.now()) + 50,
    );
    return () => clearTimeout(timer);
  }, [toasts, hovered]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const openItem = useCallback(async (item: FeedItem) => {
    setOpen(false);
    setToasts((t) => t.filter((x) => x.item.id !== item.id));
    if (item.id.startsWith('test:')) return;
    if (item.kind === 'system') return navigate({ page: 'dashboard' });
    const interval = savedInterval();
    let exchange = item.exchange;
    let symbol = item.symbol;
    if (!exchange || !symbol) {
      // A cross-exchange signal: open the coin on the first exchange that lists it.
      if (!universe.current)
        universe.current = (await api.universe().catch(() => null))?.universe?.assets ?? [];
      const a = universe.current.find((x) => x.symbol === item.asset);
      const inst = a?.instruments.find((i) => i.exchange === 'binance') ?? a?.instruments[0];
      if (!inst) return;
      exchange = inst.exchange;
      symbol = inst.symbol;
    }
    navigate({
      page: 'terminal',
      exchange,
      symbol,
      interval,
      focus: item.at,
      ...(item.kind === 'signal' ? { signal: item.signalId } : {}),
    });
  }, []);

  const list = tab === 'all' || tab === 'settings' ? shown : shown.filter((i) => i.kind === tab);
  const activeAlerts = (alerts.data?.alerts ?? []).filter((a) => a.status === 'active');

  return (
    <div className="notify" ref={root}>
      <button
        type="button"
        className={`notify-bell ${open ? 'notify-bell-open' : ''}`}
        aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden>
          <path
            fill="currentColor"
            d="M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6V11a7 7 0 0 0-5.5-6.84V3.5a1.5 1.5 0 0 0-3 0v.66A7 7 0 0 0 5 11v5l-2 2v1h18v-1l-2-2Z"
          />
        </svg>
        {unread > 0 && <span className="notify-count">{unread > 99 ? '99+' : unread}</span>}
      </button>

      {open && (
        <div className="notify-pop" role="dialog" aria-label="Notifications">
          <div className="notify-head">
            <div className="tabs" role="tablist" aria-label="Show">
              {(
                [
                  ['all', 'All'],
                  ['signal', 'Signals'],
                  ['alert', 'Alerts'],
                  ['system', 'System'],
                  ['settings', 'Settings'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  className={`tab ${tab === id ? 'tab-active' : ''}`}
                  onClick={() => setTab(id)}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn btn-ghost small"
              onClick={() => setRead({ at: Date.now() })}
              disabled={unread === 0}
            >
              Mark all read
            </button>
          </div>

          {tab === 'settings' ? (
            <NotifySettingsForm
              settings={settings}
              onChange={setStored}
              onTest={() => {
                setOpen(false);
                setToasts((t) => [testToast(Date.now()), ...t].slice(0, MAX_TOASTS));
              }}
            />
          ) : (
            <>
              {tab === 'alert' && (
                <div className="notify-alerts">
                  <p className="small muted">
                    Active price alerts ({activeAlerts.length} of {alerts.data?.limit ?? '—'}). Set new ones
                    in the terminal with <b>Alert</b>.
                  </p>
                  {activeAlerts.map((a) => (
                    <div key={a.id} className="notify-alert-row small">
                      <span>
                        <b>{a.asset}</b> {a.condition === 'above' ? '≥' : '≤'} {a.price}{' '}
                        <span className="muted">
                          {EXCHANGE_NAMES[a.exchange]} {a.symbol}
                          {a.note ? ` · ${a.note}` : ''}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="btn btn-ghost small"
                        onClick={() => void api.deleteAlert(a.id).catch(() => undefined)}
                        aria-label={`Delete alert ${a.asset} ${a.condition} ${a.price}`}
                      >
                        Delete
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <ul className="notify-list">
                {list.map((i) => {
                  const d = describe(i);
                  return (
                    <li key={i.id}>
                      <button
                        type="button"
                        className={`notify-item ${i.at > read.at ? 'notify-unread' : ''}`}
                        onClick={() => void openItem(i)}
                      >
                        <span className={`notify-dot dot-${d.tone}`} aria-hidden />
                        <span className="notify-text">
                          <span className="notify-title">{d.title}</span>
                          <span className="muted small">{d.detail}</span>
                        </span>
                        <span className="muted small notify-age">{formatAge(i.at, now)}</span>
                      </button>
                    </li>
                  );
                })}
                {list.length === 0 && (
                  <li className="empty small">
                    {feed.error
                      ? `Notifications unavailable: ${feed.error}`
                      : `Nothing in the last ${feed.data?.windowHours ?? 24} h${items.length > shown.length ? ' that passes your filters' : ''}.`}
                  </li>
                )}
              </ul>
              <p className="small muted notify-foot">
                Signals and fired alerts of the last {feed.data?.windowHours ?? 24} h
                {items.length > shown.length
                  ? ` · ${items.length - shown.length} hidden by your filters`
                  : ''}
                . System changes only while this page is open. Directions are analytical, not trading advice.
              </p>
            </>
          )}
        </div>
      )}

      {!open && toasts.length > 0 && (
        <div
          className="toasts"
          aria-live="polite"
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => {
            setHovered(false);
            const until = Date.now() + TOAST_MS;
            setToasts((t) => t.map((x) => ({ ...x, until: Math.max(x.until, until) })));
          }}
        >
          {toasts.map(({ item }) => {
            const v = toastView(item);
            return (
              <div key={item.id} className="toast">
                <button type="button" className="toast-body" onClick={() => void openItem(item)}>
                  <span className={`toast-icon toast-icon-${v.icon} toast-${v.tone}`} aria-hidden>
                    <svg viewBox="0 0 24 24" width="22" height="22">
                      <path fill="currentColor" d={ICON_PATHS[v.icon]} />
                    </svg>
                  </span>
                  <span className="toast-text">
                    <span className="toast-head">{v.head}</span>
                    <span className="toast-msg">{v.body}</span>
                    <span className="toast-meta">{v.meta}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="toast-close"
                  aria-label="Dismiss"
                  onClick={() => setToasts((t) => t.filter((x) => x.item.id !== item.id))}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function NotifySettingsForm({
  settings: s,
  onChange,
  onTest,
}: {
  settings: NotifySettings;
  onChange: (s: NotifySettings) => void;
  onTest: () => void;
}) {
  const [assets, setAssets] = useState(s.signals.assets);
  const sig = (patch: Partial<NotifySettings['signals']>) =>
    onChange({ ...s, signals: { ...s.signals, ...patch } });
  const permission = typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
  const check = (label: string, checked: boolean, set: (v: boolean) => void, hint?: string) => (
    <label className="menu-check notify-check">
      <input type="checkbox" checked={checked} onChange={(e) => set(e.target.checked)} />
      <span>
        {label}
        {hint && <span className="muted small"> — {hint}</span>}
      </span>
    </label>
  );
  return (
    <div className="notify-settings small">
      <p className="menu-head">Bot signals</p>
      {check('Show signals', s.signals.on, (v) => sig({ on: v }))}
      {check(
        'Only those posted to Telegram',
        s.signals.telegramOnly,
        (v) => sig({ telegramOnly: v }),
        'own message or digest',
      )}
      {check('Only high importance', s.signals.highOnly, (v) => sig({ highOnly: v }))}
      <label className="notify-field">
        Coins <span className="muted">(empty = all)</span>
        <input
          className="search"
          type="text"
          placeholder="BTC, ETH, SOL"
          value={assets}
          onChange={(e) => setAssets(e.target.value)}
          onBlur={() => sig({ assets })}
          onKeyDown={(e) => e.key === 'Enter' && sig({ assets })}
        />
      </label>
      <div className="notify-scanners" role="group" aria-label="Scanners">
        {SCANNERS.map((sc) => {
          const on = s.signals.scanners.length === 0 || s.signals.scanners.includes(sc.id);
          return (
            <label key={sc.id} className={`chip ${on ? 'chip-on' : ''}`}>
              <input
                type="checkbox"
                checked={on}
                onChange={(e) => {
                  const current = s.signals.scanners.length ? s.signals.scanners : SCANNERS.map((x) => x.id);
                  const next = e.target.checked ? [...current, sc.id] : current.filter((x) => x !== sc.id);
                  sig({ scanners: next.length === SCANNERS.length ? [] : next });
                }}
              />
              {sc.name.replace(/ (Scanner|Detector)$/, '')}
            </label>
          );
        })}
      </div>
      <p className="menu-head">Other</p>
      {check('Price alerts that fired', s.alerts, (v) => onChange({ ...s, alerts: v }))}
      {check(
        'Exchange and process changes',
        s.system,
        (v) => onChange({ ...s, system: v }),
        'while this page is open',
      )}
      <p className="menu-head">How to announce new ones</p>
      {check(
        'Pop-up in the corner',
        s.toasts,
        (v) => onChange({ ...s, toasts: v }),
        'up to 5 at a time, 10 s each; pointing at them keeps them open',
      )}
      <button type="button" className="btn btn-ghost small notify-test" onClick={onTest}>
        Show a test pop-up
      </button>
      {check(
        'Sound',
        s.sound,
        (v) => onChange({ ...s, sound: v }),
        'higher tone for high importance and alerts',
      )}
      {check(
        'Desktop notification',
        s.desktop,
        (v) => {
          onChange({ ...s, desktop: v });
          if (v && typeof Notification !== 'undefined' && Notification.permission === 'default')
            void Notification.requestPermission();
        },
        permission === 'denied'
          ? 'blocked in this browser’s site settings'
          : permission === 'unsupported'
            ? 'not supported by this browser'
            : 'while the dashboard is open in a tab',
      )}
      <p className="menu-note">
        These choices are stored in this browser and only change what the dashboard shows. What the bots post
        to Telegram is set per scanner (Dashboard → Settings).
      </p>
    </div>
  );
}
