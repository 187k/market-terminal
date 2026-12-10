import { liquidationDistancePct } from '@mip/analytics';
import type { WhalePositionData, WhalesData, WhalesSettings } from '@mip/core';
import { duration, esc, footer, link, pct, price, usd, utcTime } from '../format.js';
import type { HlPosition } from '@mip/connectors';
import type { WhaleEvent, WhaleWatcher } from '../hl-whales.js';
import { val, type MarketView, type ViewRow } from '../view.js';
import {
  passesCommonFilters,
  type Candidate,
  type EvaluationResult,
  type ScannerDefinition,
} from './types.js';

export interface WhalesDeps {
  watcher: Pick<WhaleWatcher, 'events' | 'states' | 'counts' | 'discoveredBy'>;
}

/** A position change stays a candidate this long after the poll that found it. */
export const WHALE_EVENT_HOLD_MS = 10 * 60_000;
/** Positions polled longer ago than this are too old for the liquidation check. */
export const WHALE_STATE_MAX_AGE_MS = 30 * 60_000;

const shortAddr = (w: string) => `${w.slice(0, 6)}…${w.slice(-4)}`;
const explorer = (w: string) => `https://app.hyperliquid.xyz/explorer/address/${w}`;

function position(p: HlPosition | null): WhalePositionData | null {
  if (!p) return null;
  return {
    side: p.szi > 0 ? 'long' : 'short',
    size: Math.abs(p.szi),
    notionalUsd: p.positionValue,
    entryPx: p.entryPx,
    liquidationPx: p.liquidationPx,
    leverage: p.leverage,
    leverageType: p.leverageType,
    unrealizedPnlUsd: p.unrealizedPnl,
  };
}

const KIND_TEXT: Record<WhalesData['kind'], string> = {
  open: 'opened',
  increase: 'increased',
  reduce: 'reduced',
  close: 'closed',
  near_liquidation: 'is near liquidation on',
};

/** Signal groups per wallet and coin: adding (open / increase), cutting (reduce / close), liquidation risk. */
const groupOf = (kind: WhalesData['kind']) =>
  kind === 'open' || kind === 'increase' ? 'add' : kind === 'near_liquidation' ? 'liq' : 'cut';

export function evaluateWhales(
  view: MarketView,
  s: WhalesSettings,
  deps: WhalesDeps,
  now: number,
): EvaluationResult {
  const candidates: Candidate[] = [];
  const hl = new Map<string, ViewRow>();
  for (const r of view.rows) if (r.exchange === 'hyperliquid') hl.set(r.symbol, r);
  const counts = deps.watcher.counts();
  const assetOf = (coin: string) => hl.get(coin)?.asset?.symbol ?? hl.get(coin)?.instrument?.asset ?? coin;
  const markOf = (coin: string) => {
    const r = hl.get(coin);
    const m = r ? val(r.fields.mark) : null;
    return m;
  };
  const allowed = (coin: string) => {
    if (!passesCommonFilters(s, 'hyperliquid', assetOf(coin))) return false;
    if (s.minTurnover24hUsd <= 0) return true;
    const t = hl.get(coin) ? val(hl.get(coin)!.fields.turnover24h) : null;
    return t !== null && t >= s.minTurnover24hUsd;
  };
  const base = (wallet: string, coin: string, kind: WhalesData['kind']) => ({
    kind,
    wallet,
    asset: assetOf(coin),
    exchange: 'hyperliquid' as const,
    symbol: coin,
    url: hl.get(coin)?.instrument?.url ?? null,
    mark: markOf(coin),
    discoveredBy: deps.watcher.discoveredBy(wallet),
    walletsWatched: counts.watched,
  });

  // Opens, increases, reductions and closes between two polls. The latest event per wallet,
  // coin and group wins (a later poll replaces an earlier one of the same kind of change).
  const latest = new Map<string, WhaleEvent>();
  for (const e of deps.watcher.events()) {
    if (now - e.polledAt > WHALE_EVENT_HOLD_MS) continue;
    const add = e.kind === 'open' || e.kind === 'increase';
    if (add ? !s.signalOpens : !s.signalReductions) continue;
    latest.set(`${groupOf(e.kind)}:${e.wallet}:${e.coin}`, e);
  }
  for (const e of latest.values()) {
    if (!allowed(e.coin)) continue;
    const ref = e.kind === 'reduce' || e.kind === 'close' ? e.before : e.now;
    if (!ref || ref.positionValue < s.minPositionUsd || s.minChangeUsd <= 0) continue;
    const strength = Math.abs(e.changeUsd) / s.minChangeUsd;
    if (strength < 1) continue;
    const data: WhalesData = {
      ...base(e.wallet, e.coin, e.kind),
      side: e.side,
      before: position(e.before),
      now: position(e.now),
      changeUsd: e.changeUsd,
      liquidationDistancePct:
        e.now && markOf(e.coin) !== null
          ? liquidationDistancePct(e.side, markOf(e.coin)!, e.now.liquidationPx)
          : null,
      accountValueUsd: e.accountValue,
      polledAt: e.polledAt,
      previousPollAt: e.previousPollAt,
    };
    candidates.push({
      key: `${groupOf(e.kind)}:${e.wallet}:${e.coin}`,
      exchange: 'hyperliquid',
      symbol: e.coin,
      asset: data.asset,
      direction: e.side.toUpperCase(),
      value: e.changeUsd,
      title: `${data.asset}: wallet ${shortAddr(e.wallet)} ${KIND_TEXT[e.kind]} a ${e.side} on Hyperliquid · ${e.changeUsd > 0 ? '+' : '−'}${usd(e.changeUsd)}${e.now ? ` → ${usd(e.now.positionValue)}` : ''}`,
      data,
      strength,
    });
  }

  // Large positions whose mark is close to their liquidation price (live mark, polled position).
  if (s.signalNearLiquidation && s.liquidationDistancePct > 0)
    for (const { wallet, state } of deps.watcher.states()) {
      if (now - state.at > WHALE_STATE_MAX_AGE_MS) continue;
      for (const p of state.positions) {
        if (p.positionValue < s.minPositionUsd || !allowed(p.coin)) continue;
        const mark = markOf(p.coin);
        const side = p.szi > 0 ? 'long' : 'short';
        const dist = mark === null ? null : liquidationDistancePct(side, mark, p.liquidationPx);
        if (dist === null) continue;
        // Hysteresis: 1 at the threshold, higher when closer; at or past the price it is very strong.
        const strength = dist <= 0 ? 10 : Math.min(10, s.liquidationDistancePct / dist);
        if (strength < s.resolveRatio) continue;
        const data: WhalesData = {
          ...base(wallet, p.coin, 'near_liquidation'),
          side,
          before: null,
          now: position(p),
          changeUsd: 0,
          liquidationDistancePct: dist,
          accountValueUsd: state.accountValue,
          polledAt: state.at,
          previousPollAt: null,
        };
        candidates.push({
          key: `liq:${wallet}:${p.coin}`,
          exchange: 'hyperliquid',
          symbol: p.coin,
          asset: data.asset,
          direction: side.toUpperCase(),
          value: dist,
          title: `${data.asset}: ${usd(p.positionValue)} ${side} of wallet ${shortAddr(wallet)} is ${pct(dist)} from liquidation (${price(p.liquidationPx)}) on Hyperliquid`,
          data,
          strength,
        });
      }
    }
  const warnings =
    counts.watched === 0
      ? ['no wallets yet: they are found in large Hyperliquid trades and TWAP slices']
      : counts.polled === 0
        ? ['wallets found, first position polls running']
        : [];
  return { candidates, evaluated: counts.polled, warnings };
}

const posText = (p: WhalePositionData | null) =>
  p
    ? `${p.side} ${usd(p.notionalUsd)}${p.leverage !== null ? ` · ${p.leverage}× ${p.leverageType ?? ''}` : ''} · entry ${price(p.entryPx)} · liq. ${price(p.liquidationPx)}${p.unrealizedPnlUsd !== null ? ` · uPnL ${p.unrealizedPnlUsd < 0 ? '−' : '+'}${usd(p.unrealizedPnlUsd)}` : ''}`
    : 'none';

export function formatWhales(
  signal: { data: Record<string, unknown> },
  status: Parameters<typeof footer>[0],
): string {
  const d = signal.data as WhalesData;
  const wallet = link(shortAddr(d.wallet), explorer(d.wallet));
  const coin = link(`${d.symbol} on Hyperliquid`, d.url);
  const lines =
    d.kind === 'near_liquidation'
      ? [
          `⚠️ <b>Large position near liquidation</b> · ${esc(d.asset)} · ${coin}`,
          `Wallet ${wallet}: ${posText(d.now)}`,
          `Mark ${price(d.mark)} · <b>${pct(d.liquidationDistancePct)}</b> to the liquidation price · position as of ${utcTime(d.polledAt)}`,
        ]
      : [
          `🐋 <b>Wallet ${KIND_TEXT[d.kind]} a ${d.side}</b> · ${esc(d.asset)} · ${coin}`,
          `Wallet ${wallet}: ${d.changeUsd > 0 ? '+' : '−'}${usd(d.changeUsd)} between ${utcTime(d.previousPollAt ?? d.polledAt)} and ${utcTime(d.polledAt)} (${duration(d.polledAt - (d.previousPollAt ?? d.polledAt))})`,
          `Before: ${posText(d.before)}`,
          `Now: ${posText(d.now)}`,
          d.liquidationDistancePct !== null
            ? `Liquidation price ${pct(d.liquidationDistancePct)} from mark`
            : '',
        ];
  lines.push(
    `Account value ${usd(d.accountValueUsd)} · found through ${d.discoveredBy === 'twap' ? 'TWAP slices' : 'a large trade'} · ${d.walletsWatched} wallets watched`,
    '<i>Public on-chain positions, polled one wallet at a time; not linked to any person.</i>',
    footer(status),
  );
  return lines.filter(Boolean).join('\n');
}

/** Separate signals per wallet and kind of change, even on the same coin. */
export function whalesScopeGroup(c: { data: Record<string, unknown> }): string | null {
  const { kind, wallet } = c.data as Partial<WhalesData>;
  return kind && wallet ? `${groupOf(kind)}:${wallet}` : null;
}

export function createWhalesScanner(deps: WhalesDeps): ScannerDefinition<WhalesSettings> {
  return {
    id: 'whales',
    intervalMs: 5_000,
    evaluate: (view, settings, now) => evaluateWhales(view, settings, deps, now),
    format: formatWhales,
    scopeGroup: whalesScopeGroup,
  };
}
