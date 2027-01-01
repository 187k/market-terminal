import { useEffect, useState } from 'react';
import {
  isCandleInterval,
  isExchangeId,
  isLiquidationModelRange,
  SCANNER_IDS,
  type CandleInterval,
  type ExchangeId,
  type LiquidationModelRange,
  type ScannerId,
} from '@mip/core/types';

/**
 * The dashboard's pages live in the URL hash, so links can be shared and the browser's
 * back button works without a router or server-side routes:
 *   #/                                          home (market overview)
 *   #/dashboard                                 scanner dashboard
 *   #/terminal/<exchange>/<symbol>/<interval>[/<time>[/<signal id>]]   terminal (each part optional;
 *                                               a time in Unix ms scrolls the chart there, a signal id
 *                                               enlarges that signal's marker)
 *   #/liquidations                              liquidations overview (reported by exchanges)
 *   #/liquidations/<heatmap|map>/<asset>/<range>  estimated heatmap / level map
 *   #/performance/<scanner>                     signal outcomes per scanner
 *   #/live                                      what the demo strategies are doing right now
 *   #/demo/<variant>/<trade id>                 demo trading: variants, one variant, one trade
 *   #/media                                     Telegram channels (crypto and news)
 */
export type Route =
  | { page: 'home' }
  | { page: 'dashboard' }
  | { page: 'media' }
  | { page: 'live' }
  | { page: 'demo'; variant?: string; trade?: string }
  | { page: 'performance'; scanner?: ScannerId }
  | {
      page: 'terminal';
      exchange?: ExchangeId;
      symbol?: string;
      interval?: CandleInterval;
      /** Unix ms to scroll to, and a signal to highlight there. */
      focus?: number;
      signal?: string;
    }
  | { page: 'liquidations'; tab: LiquidationTab; asset?: string; range?: LiquidationModelRange };

export type LiquidationTab = 'overview' | 'heatmap' | 'map';

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  if (parts[0] === 'dashboard') return { page: 'dashboard' };
  if (parts[0] === 'media') return { page: 'media' };
  if (parts[0] === 'live') return { page: 'live' };
  if (parts[0] === 'demo') {
    const [, variant, trade] = parts;
    if (!variant || !/^[A-Z0-9-]{1,20}$/.test(variant)) return { page: 'demo' };
    return { page: 'demo', variant, ...(trade && /^\d{1,18}$/.test(trade) ? { trade } : {}) };
  }
  if (parts[0] === 'performance') {
    const id = parts[1];
    return {
      page: 'performance',
      ...(id && SCANNER_IDS.includes(id as ScannerId) ? { scanner: id as ScannerId } : {}),
    };
  }
  if (parts[0] === 'liquidations') {
    const [, tab, asset, range] = parts;
    if (tab !== 'heatmap' && tab !== 'map') return { page: 'liquidations', tab: 'overview' };
    return {
      page: 'liquidations',
      tab,
      ...(asset && /^[A-Za-z0-9._-]{1,30}$/.test(asset) ? { asset } : {}),
      ...(range && isLiquidationModelRange(range) ? { range } : {}),
    };
  }
  if (parts[0] !== 'terminal') return { page: 'home' };
  const [, exchange, symbol, interval, focus, signal] = parts;
  const at = Number(focus);
  return {
    page: 'terminal',
    ...(exchange && isExchangeId(exchange) ? { exchange } : {}),
    ...(symbol ? { symbol } : {}),
    ...(interval && isCandleInterval(interval) ? { interval } : {}),
    ...(focus && Number.isSafeInteger(at) && at > 0 ? { focus: at } : {}),
    ...(signal && /^\d{1,19}$/.test(signal) ? { signal } : {}),
  };
}

export function routeHash(route: Route): string {
  if (route.page === 'home') return '#/';
  if (route.page === 'dashboard') return '#/dashboard';
  if (route.page === 'media') return '#/media';
  if (route.page === 'live') return '#/live';
  if (route.page === 'demo')
    return `#/${['demo', route.variant, route.variant ? route.trade : undefined].filter((p) => p !== undefined).join('/')}`;
  if (route.page === 'performance')
    return route.scanner ? `#/performance/${encodeURIComponent(route.scanner)}` : '#/performance';
  if (route.page === 'liquidations') {
    if (route.tab === 'overview') return '#/liquidations';
    const parts = ['liquidations', route.tab, route.asset, route.asset ? route.range : undefined].filter(
      (p): p is string => p !== undefined,
    );
    return `#/${parts.map(encodeURIComponent).join('/')}`;
  }
  const focus = route.interval && route.focus ? String(route.focus) : undefined;
  const parts = [
    'terminal',
    route.exchange,
    route.symbol,
    route.interval,
    focus,
    focus ? route.signal : undefined,
  ].filter((p): p is string => p !== undefined);
  return `#/${parts.map(encodeURIComponent).join('/')}`;
}

export function navigate(route: Route, replace = false): void {
  const hash = routeHash(route);
  if (location.hash === hash) return;
  if (replace) history.replaceState(null, '', hash);
  else location.hash = hash;
  // replaceState does not fire hashchange; tell listeners ourselves.
  if (replace) window.dispatchEvent(new HashChangeEvent('hashchange'));
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseRoute(location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}
