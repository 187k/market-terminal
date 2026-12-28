import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  SCANNER_IDS,
  SCANNERS,
  type ConnectionEventDto,
  type ExchangeId,
  type LiveSignalsResponse,
  type ScannerId,
  type ScannersResponse,
  type SessionUser,
  type SignalDto,
  type SystemStatus,
} from '@mip/core/types';
import { api } from '../api';
import { NO_FILTERS, type WindowFilters } from '../filters';
import { formatAge, formatClock } from '../format';
import { RealtimeContext, useConnectionState, useNow, usePersistentState, useTopic } from '../hooks';
import { RealtimeConnection } from '../realtime';
import { navigate, routeHash, useRoute } from '../route';
import { AssetDrawer } from './AssetDrawer';
import { Badge } from './Badge';
import { DemoPage } from './DemoPage';
import { EventsPanel } from './EventsPanel';
import { ExchangePanel } from './ExchangePanel';
import { HomePage } from './HomePage';
import { LiquidationsPage } from './LiquidationsPage';
import { MediaPage } from './MediaPage';
import { NotificationCenter } from './NotificationCenter';
import { PerformancePage } from './PerformancePage';
import { MarketPanel } from './MarketPanel';
import { ScannerDrawer, type ScannerTab } from './ScannerDrawer';
import { ScannerWindow } from './ScannerWindow';
import { TerminalPage } from './TerminalPage';

const DEFAULT_FILTERS = Object.fromEntries(SCANNER_IDS.map((id) => [id, NO_FILTERS])) as Record<
  ScannerId,
  WindowFilters
>;

const fetchEvents = () => api.events();
const NO_SIGNALS: SignalDto[] = [];

function ConnectionBadge() {
  const state = useConnectionState();
  if (state === 'open')
    return (
      <Badge tone="pos" title="Updates are pushed over a WebSocket">
        live
      </Badge>
    );
  return (
    <Badge
      tone={state === 'connecting' ? 'info' : 'warn'}
      title="The WebSocket is not connected; data is polled every few seconds until it reconnects"
    >
      {state === 'connecting' ? 'connecting' : 'polling'}
    </Badge>
  );
}

function Dashboard({ user, onLoggedOut }: { user: SessionUser; onLoggedOut: () => void }) {
  const status = useTopic<SystemStatus>('status', api.status, 2_000, onLoggedOut);
  const events = useTopic<ConnectionEventDto[]>('events', fetchEvents, 5_000, onLoggedOut);
  const scanners = useTopic<ScannersResponse>('scanners', api.scanners, 2_000, onLoggedOut);
  const signals = useTopic<LiveSignalsResponse>('signals', api.liveSignals, 2_000, onLoggedOut);
  const now = useNow();
  const [filters, setFilters] = usePersistentState('mip.filters.v1', DEFAULT_FILTERS);
  const [view, setView] = useState<{ id: ScannerId; tab: ScannerTab } | null>(null);
  const [asset, setAsset] = useState<string | null>(null);
  const route = useRoute();

  const processes = status.data?.processes ?? [];
  const collectorAlive = processes.some((p) => p.name === 'collector' && p.alive);
  // null until the first status response: "not loaded yet" must not read as "process down".
  const engineAlive = status.data ? processes.some((p) => p.name === 'engine' && p.alive) : null;
  const streamingKey = (status.data?.exchanges ?? [])
    .filter((e) => (e.data?.tracked ?? 0) > 0)
    .map((e) => e.exchange)
    .join(',');
  const streaming = useMemo(
    () => (streamingKey ? (streamingKey.split(',') as ExchangeId[]) : []),
    [streamingKey],
  );
  const byScanner = useMemo(() => {
    const out = {} as Record<ScannerId, { active: SignalDto[]; recent: SignalDto[] }>;
    for (const id of SCANNER_IDS) out[id] = { active: [], recent: [] };
    for (const s of signals.data?.active ?? []) out[s.scanner]?.active.push(s);
    for (const s of signals.data?.recent ?? []) out[s.scanner]?.recent.push(s);
    return out;
  }, [signals.data]);

  const openAsset = useCallback((a: string) => setAsset(a), []);
  const openScanner = useCallback((id: ScannerId) => setView({ id, tab: 'active' }), []);
  const setScannerFilters = (id: ScannerId) => (f: WindowFilters) => setFilters({ ...filters, [id]: f });

  const logout = async () => {
    await api.logout().catch(() => undefined);
    onLoggedOut();
  };

  const viewed = view ? SCANNERS.find((s) => s.id === view.id) : undefined;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden>
            ◆
          </span>
          Market Intelligence
        </div>
        <nav className="tabs page-tabs" aria-label="Page">
          <a
            href={routeHash({ page: 'home' })}
            className={`tab ${route.page === 'home' ? 'tab-active' : ''}`}
            aria-current={route.page === 'home' ? 'page' : undefined}
          >
            Home
          </a>
          <a
            href={routeHash({ page: 'dashboard' })}
            className={`tab ${route.page === 'dashboard' ? 'tab-active' : ''}`}
            aria-current={route.page === 'dashboard' ? 'page' : undefined}
          >
            Dashboard
          </a>
          <a
            href={routeHash({ page: 'liquidations', tab: 'overview' })}
            className={`tab ${route.page === 'liquidations' ? 'tab-active' : ''}`}
            aria-current={route.page === 'liquidations' ? 'page' : undefined}
          >
            Liquidations
          </a>
          <a
            href={routeHash({ page: 'performance' })}
            className={`tab ${route.page === 'performance' ? 'tab-active' : ''}`}
            aria-current={route.page === 'performance' ? 'page' : undefined}
          >
            Performance
          </a>
          <a
            href={routeHash({ page: 'demo' })}
            className={`tab ${route.page === 'demo' ? 'tab-active' : ''}`}
            aria-current={route.page === 'demo' ? 'page' : undefined}
          >
            Demo
          </a>
          <a
            href={routeHash({ page: 'terminal' })}
            className={`tab ${route.page === 'terminal' ? 'tab-active' : ''}`}
            aria-current={route.page === 'terminal' ? 'page' : undefined}
          >
            Terminal
          </a>
          <a
            href={routeHash({ page: 'media' })}
            className={`tab ${route.page === 'media' ? 'tab-active' : ''}`}
            aria-current={route.page === 'media' ? 'page' : undefined}
          >
            Media
          </a>
        </nav>
        <div className="procs" aria-label="Process status">
          {processes.map((p) => (
            <Badge
              key={p.name}
              tone={p.alive ? 'pos' : 'neg'}
              title={
                p.alive ? `pid ${p.pid}, v${p.version}, seen ${formatAge(p.lastSeenAt, now)}` : 'no heartbeat'
              }
            >
              {p.name}
            </Badge>
          ))}
        </div>
        <div className="updated small">
          <ConnectionBadge />{' '}
          {status.error ? (
            <span className="neg">Connection problem: {status.error}</span>
          ) : (
            <span className="muted">Updated {formatClock(status.updatedAt)}</span>
          )}
        </div>
        <NotificationCenter status={status.data} onUnauthorized={onLoggedOut} />
        <div className="user small">
          <span className="muted">{user.username}</span>
          <button type="button" className="btn btn-ghost" onClick={logout}>
            Log out
          </button>
        </div>
      </header>

      {route.page === 'terminal' ? (
        <TerminalPage route={route} onUnauthorized={onLoggedOut} onAsset={openAsset} />
      ) : route.page === 'liquidations' ? (
        <LiquidationsPage route={route} onUnauthorized={onLoggedOut} onAsset={openAsset} />
      ) : route.page === 'performance' ? (
        <PerformancePage route={route} onUnauthorized={onLoggedOut} />
      ) : route.page === 'demo' ? (
        <DemoPage route={route} onUnauthorized={onLoggedOut} />
      ) : route.page === 'media' ? (
        <MediaPage onUnauthorized={onLoggedOut} />
      ) : route.page === 'home' ? (
        <HomePage
          status={status.data}
          scanners={scanners.data}
          active={signals.data?.active ?? NO_SIGNALS}
          recent={signals.data?.recent ?? NO_SIGNALS}
          engineAlive={engineAlive}
          onUnauthorized={onLoggedOut}
          onAsset={openAsset}
          onScanner={openScanner}
        />
      ) : (
        <main className="layout">
          <div className="scanners">
            {SCANNERS.map((s) => (
              <ScannerWindow
                key={s.id}
                scanner={s}
                status={scanners.data?.scanners.find((x) => x.id === s.id)}
                active={byScanner[s.id].active}
                recent={byScanner[s.id].recent}
                engineAlive={engineAlive}
                filters={filters[s.id] ?? NO_FILTERS}
                onFilters={setScannerFilters(s.id)}
                onOpen={(tab) => setView({ id: s.id, tab })}
                onAsset={openAsset}
              />
            ))}
          </div>
          <aside className="side">
            <ExchangePanel
              exchanges={status.data?.exchanges ?? []}
              updatedAt={status.data?.exchangesUpdatedAt ?? null}
              collectorAlive={status.data ? collectorAlive : null}
            />
            <EventsPanel events={events.data} error={events.error} />
          </aside>
          <div className="span-all">
            <MarketPanel exchanges={streaming} onUnauthorized={onLoggedOut} onAsset={openAsset} />
          </div>
        </main>
      )}

      {asset ? (
        <AssetDrawer
          asset={asset}
          onClose={() => setAsset(null)}
          onUnauthorized={onLoggedOut}
          onTerminal={(exchange, symbol) => {
            setAsset(null);
            navigate({
              page: 'terminal',
              exchange,
              symbol,
              ...(route.page === 'terminal' && route.interval ? { interval: route.interval } : {}),
            });
          }}
        />
      ) : view && viewed ? (
        <ScannerDrawer
          scanner={viewed}
          tab={view.tab}
          onTab={(tab) => setView({ id: view.id, tab })}
          active={byScanner[view.id].active}
          filters={filters[view.id] ?? NO_FILTERS}
          onFilters={setScannerFilters(view.id)}
          onAsset={openAsset}
          onClose={() => setView(null)}
          onUnauthorized={onLoggedOut}
        />
      ) : null}
    </div>
  );
}

/** Opens one WebSocket for the session; every panel reads its topics through it. */
export function DashboardPage({ user, onLoggedOut }: { user: SessionUser; onLoggedOut: () => void }) {
  const loggedOut = useRef(onLoggedOut);
  loggedOut.current = onLoggedOut;
  const stableLoggedOut = useCallback(() => loggedOut.current(), []);
  const [rt] = useState(() => new RealtimeConnection(() => loggedOut.current()));
  useEffect(() => {
    rt.start();
    return () => rt.stop();
  }, [rt]);
  return (
    <RealtimeContext.Provider value={rt}>
      <Dashboard user={user} onLoggedOut={stableLoggedOut} />
    </RealtimeContext.Provider>
  );
}
