import { useCallback, useState } from 'react';
import {
  EXCHANGE_IDS,
  PERFORMANCE_GROUPS,
  SCANNERS,
  type ExchangeId,
  type HorizonStatsDto,
  type PaperStatsDto,
  type PerformanceDto,
  type PerformanceGroupBy,
  type PerformanceGroupDto,
  type ScannerId,
} from '@mip/core/types';
import { api } from '../api';
import { formatDuration, formatSignedPct, formatWhen } from '../format';
import { usePersistentState, usePolling } from '../hooks';
import { navigate, type Route } from '../route';
import { exName } from '../signalView';

const dash = '—';
const PERIODS = {
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
  '90d': 90 * 86_400_000,
} as const;
type Period = keyof typeof PERIODS;
const GROUP_LABELS: Record<PerformanceGroupBy, string> = {
  none: 'No grouping',
  exchange: 'By exchange',
  asset: 'By asset',
  threshold: 'By strength at opening',
};
const HORIZON_LABELS: Record<string, string> = {
  '1m': '+1 min',
  '5m': '+5 min',
  '15m': '+15 min',
  '1h': '+1 h',
  '4h': '+4 h',
  '24h': '+24 h',
  funding: 'After next funding',
};

const pct = (v: number | null, digits = 2) => (v === null ? dash : formatSignedPct(v, digits));
/** Dollars with sign and cents: paper results are small amounts that can be negative. */
const usd = (v: number | null) =>
  v === null
    ? dash
    : `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const share = (v: number | null) => (v === null ? dash : `${Math.round(v * 100)} %`);
const tone = (v: number | null) => (v === null ? '' : v > 0 ? 'pos' : v < 0 ? 'neg' : '');

interface Filters {
  period: Period;
  groupBy: PerformanceGroupBy;
  exchange: ExchangeId | '';
  asset: string;
}

function HorizonTable({ g, metricLabel }: { g: PerformanceGroupDto; metricLabel: string | null }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Horizon</th>
            <th className="num" title="Outcomes recorded with fresh data">
              Recorded
            </th>
            <th className="num" title="Share of moves in the signal's direction">
              Hit rate
            </th>
            <th className="num">Mean move</th>
            <th className="num">Median move</th>
            <th className="num" title="Median of the best move seen up to the horizon (MFE)">
              Median MFE
            </th>
            <th className="num" title="Median of the worst move seen up to the horizon (MAE)">
              Median MAE
            </th>
            {metricLabel && (
              <th className="num" title={metricLabel}>
                Key figure
              </th>
            )}
            <th className="num" title="Due but no fresh data (reason on hover)">
              No data
            </th>
            <th className="num" title="Not due yet">
              Pending
            </th>
          </tr>
        </thead>
        <tbody>
          {g.horizons.map((h: HorizonStatsDto) => (
            <tr key={h.horizon}>
              <td>{HORIZON_LABELS[h.horizon] ?? h.horizon}</td>
              <td className="num">{h.count}</td>
              <td className="num">{share(h.hitRate)}</td>
              <td className={`num ${tone(h.meanMovePct)}`}>{pct(h.meanMovePct)}</td>
              <td className={`num ${tone(h.medianMovePct)}`}>{pct(h.medianMovePct)}</td>
              <td className="num">{pct(h.medianMfePct)}</td>
              <td className="num">{pct(h.medianMaePct)}</td>
              {metricLabel && (
                <td className="num">{h.medianMetric === null ? dash : h.medianMetric.toFixed(3)}</td>
              )}
              <td className={`num ${h.missing ? 'warn' : ''}`} title={h.missingReason ?? undefined}>
                {h.missing}
              </td>
              <td className="num muted">{h.pending}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PaperStats({ p }: { p: PaperStatsDto }) {
  const items: [string, string, string?][] = [
    ['Trades', `${p.trades} (${p.open} open, ${p.closed} closed${p.failed ? `, ${p.failed} failed` : ''})`],
    ['Win rate', share(p.winRate)],
    ['Net total', usd(p.totalNetUsd), tone(p.totalNetUsd)],
    ['Mean net', pct(p.meanNetPct, 3), tone(p.meanNetPct)],
    ['Median net', pct(p.medianNetPct, 3), tone(p.medianNetPct)],
    ['Fees', usd(p.totalFeesUsd)],
    ['Funding paid', usd(p.totalFundingUsd)],
    ['Preliminary', `${p.preliminary} of ${p.closed}`],
  ];
  return (
    <dl className="stats pad">
      {items.map(([label, value, cls]) => (
        <div className="stat" key={label}>
          <dt>{label}</dt>
          <dd className={`stat-value ${cls ?? ''}`}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function GroupTable({ groups, groupBy }: { groups: PerformanceGroupDto[]; groupBy: PerformanceGroupBy }) {
  const horizons = groups[0]?.horizons.map((h) => h.horizon) ?? [];
  const label = (k: string) =>
    groupBy === 'exchange'
      ? k
          .split('/')
          .map((e) => exName(e as ExchangeId))
          .join(' / ')
      : k;
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>{GROUP_LABELS[groupBy].replace('By ', '')}</th>
            <th className="num">Signals</th>
            <th className="num">Tracked</th>
            <th className="num" title="Median time from opening to resolution">
              Lifetime
            </th>
            {horizons.map((h) => (
              <th key={h} className="num" title="Hit rate · median move (recorded outcomes)">
                {HORIZON_LABELS[h]}
              </th>
            ))}
            {groups[0]?.paper && <th className="num">Paper net</th>}
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => (
            <tr key={g.key}>
              <td>{label(g.key)}</td>
              <td className="num">{g.signals}</td>
              <td className="num">{g.tracked}</td>
              <td className="num">
                {g.medianLifetimeMs === null ? dash : formatDuration(g.medianLifetimeMs)}
              </td>
              {g.horizons.map((h) => (
                <td key={h.horizon} className={`num ${tone(h.medianMovePct)}`} title={`${h.count} recorded`}>
                  {h.count ? `${share(h.hitRate)} · ${pct(h.medianMovePct)}` : dash}
                </td>
              ))}
              {g.paper && <td className={`num ${tone(g.paper.totalNetUsd)}`}>{usd(g.paper.totalNetUsd)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Performance window (Stage 7, task 1.11): what happened after each scanner's signals, from the
 * outcomes the engine records. Every number comes from `GET /api/performance`.
 */
export function PerformancePage({
  route,
  onUnauthorized,
}: {
  route: Extract<Route, { page: 'performance' }>;
  onUnauthorized: () => void;
}) {
  const scanner: ScannerId = route.scanner ?? 'fair-price';
  const [filters, setFilters] = usePersistentState<Filters>('mip:performance', {
    period: '7d',
    groupBy: 'none',
    exchange: '',
    asset: '',
  });
  const [assetInput, setAssetInput] = useState(filters.asset);
  const fetcher = useCallback(() => {
    const to = Date.now();
    return api.performance({
      scanner,
      from: to - PERIODS[filters.period],
      to,
      groupBy: filters.groupBy,
      ...(filters.exchange ? { exchange: filters.exchange } : {}),
      ...(filters.asset ? { asset: filters.asset } : {}),
    });
  }, [scanner, filters.period, filters.groupBy, filters.exchange, filters.asset]);
  const { data, error } = usePolling<PerformanceDto>(fetcher, 60_000, onUnauthorized);
  const set = (patch: Partial<Filters>) => setFilters({ ...filters, ...patch });
  const applyAsset = () => set({ asset: assetInput.trim().toUpperCase() });
  const shown = data && data.scanner === scanner ? data : null;
  const t = shown?.total;

  return (
    <main className="home perf">
      <section className="panel">
        <header className="panel-head liq-head">
          <h2>Performance</h2>
          <div className="tabs" role="tablist" aria-label="Scanner">
            {SCANNERS.map((s) => (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={s.id === scanner}
                className={`tab ${s.id === scanner ? 'tab-active' : ''}`}
                onClick={() => navigate({ page: 'performance', scanner: s.id })}
              >
                {s.name.replace(/ Scanner$/, '')}
              </button>
            ))}
          </div>
        </header>
        <div className="toolbar">
          <div className="tabs" role="tablist" aria-label="Period">
            {(Object.keys(PERIODS) as Period[]).map((p) => (
              <button
                key={p}
                type="button"
                role="tab"
                aria-selected={p === filters.period}
                className={`tab ${p === filters.period ? 'tab-active' : ''}`}
                onClick={() => set({ period: p })}
              >
                {p}
              </button>
            ))}
          </div>
          <label className="small">
            Group{' '}
            <select
              value={filters.groupBy}
              onChange={(e) => set({ groupBy: e.target.value as PerformanceGroupBy })}
            >
              {PERFORMANCE_GROUPS.map((g) => (
                <option key={g} value={g}>
                  {GROUP_LABELS[g]}
                </option>
              ))}
            </select>
          </label>
          <label className="small">
            Exchange{' '}
            <select
              value={filters.exchange}
              onChange={(e) => set({ exchange: e.target.value as ExchangeId | '' })}
            >
              <option value="">All</option>
              {EXCHANGE_IDS.map((e) => (
                <option key={e} value={e}>
                  {exName(e)}
                </option>
              ))}
            </select>
          </label>
          <label className="small">
            Asset{' '}
            <input
              className="search"
              value={assetInput}
              placeholder="all, e.g. BTC"
              size={10}
              onChange={(e) => setAssetInput(e.target.value)}
              onBlur={applyAsset}
              onKeyDown={(e) => e.key === 'Enter' && applyAsset()}
            />
          </label>
        </div>
        {error && <p className="warn small pad">Could not load: {error}</p>}
        {!shown ? (
          <div className="empty">Loading…</div>
        ) : (
          <>
            <dl className="stats pad">
              {(
                [
                  ['Signals', String(t!.signals)],
                  ['Tracked', String(t!.tracked)],
                  ['Resolved', String(t!.resolved)],
                  [
                    'Median lifetime',
                    t!.medianLifetimeMs === null ? dash : formatDuration(t!.medianLifetimeMs),
                  ],
                ] as const
              ).map(([label, value]) => (
                <div className="stat" key={label}>
                  <dt>{label}</dt>
                  <dd className="stat-value">{value}</dd>
                </div>
              ))}
            </dl>
            <p className="muted small pad">
              <b>Hit</b> = {shown.directionNote} Moves are percent from the first fresh price after opening;
              horizons without fresh data are counted under “No data”, never estimated.{' '}
              {shown.trackingSince
                ? `Outcome tracking since ${formatWhen(shown.trackingSince)}; older signals count as untracked.`
                : 'No signal has outcome tracking yet.'}{' '}
              {shown.metricLabel && `Key figure: median ${shown.metricLabel.toLowerCase()}.`}
            </p>
            <HorizonTable g={t!} metricLabel={shown.metricLabel} />
          </>
        )}
      </section>

      {shown?.total.paper && (
        <section className="panel">
          <header className="panel-head">
            <h2>Paper trades</h2>
          </header>
          <PaperStats p={shown.total.paper} />
          <p className="muted small pad">
            Each spread signal opens a paper position (position size from the Spread settings): bought and
            sold at the order-book VWAP at opening, closed at VWAP when the signal resolves or after the
            maximum holding time. Fees are the default taker rates from the settings (not your account tier);
            funding is inferred from stored snapshots. Results marked preliminary used top-of-book prices or
            had gaps. Analytical record only: no order is ever sent.
          </p>
        </section>
      )}

      {shown && shown.groupBy !== 'none' && (
        <section className="panel">
          <header className="panel-head">
            <h2>{GROUP_LABELS[shown.groupBy]}</h2>
          </header>
          {shown.groups.length === 0 ? (
            <div className="empty">No signals in this period.</div>
          ) : (
            <GroupTable groups={shown.groups} groupBy={shown.groupBy} />
          )}
        </section>
      )}
    </main>
  );
}
