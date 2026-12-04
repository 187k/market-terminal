import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  EXCHANGE_NAMES,
  LEVERAGE_PRESET_LABELS,
  LEVERAGE_PRESETS,
  LIQUIDATION_HISTORY_RANGES,
  LIQUIDATION_MODEL_RANGES,
  LIQUIDATION_WINDOWS,
  type ExchangeId,
  type LeveragePreset,
  type LiquidationCoinRow,
  type LiquidationEventDto,
  type LiquidationExchangeRow,
  type LiquidationHistoryRange,
  type LiquidationHistoryResponse,
  type LiquidationLevelsResponse,
  type LiquidationModelRange,
  type LiquidationOverviewResponse,
  type LiquidationTotals,
  type LiquidationWindow,
  type UniverseResponse,
} from '@mip/core/types';
import { api } from '../api';
import { formatAge, formatPrice, formatSize, formatUsdCompact, formatWhen } from '../format';
import { useNow, usePersistentState, usePolling, useTopic } from '../hooks';
import { navigate, routeHash, type LiquidationTab, type Route } from '../route';
import { exName, type Column } from '../signalView';
import { Badge } from './Badge';
import {
  EXCHANGE_COLORS,
  ExchangeLegend,
  HEAT_GRADIENT,
  HistoryChart,
  LevelMap,
  levelTotals,
  LiquidationHeatmap,
} from './LiquidationCharts';
import { SortableTable } from './SortableTable';

const dash = '—';
const total = (t: LiquidationTotals) => t.long + t.short;
const usd = (v: number) => (v > 0 ? formatUsdCompact(v) : '$0');
const MIN_VALUES = [0, 1_000, 10_000, 100_000] as const;
const ZOOMS = [5, 10, 20, null] as const;

function Tabs<T extends string>({
  value,
  options,
  onChange,
  label,
  render = (v) => v,
}: {
  value: T;
  options: readonly T[];
  onChange: (v: T) => void;
  label: string;
  render?: (v: T) => ReactNode;
}) {
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {options.map((o) => (
        <button
          key={o}
          type="button"
          role="tab"
          aria-selected={o === value}
          className={`tab ${o === value ? 'tab-active' : ''}`}
          onClick={() => onChange(o)}
        >
          {render(o)}
        </button>
      ))}
    </div>
  );
}

/** Long / short split of a total as a thin two-colour bar (longs left in red, shorts right in green). */
function SplitBar({ t }: { t: LiquidationTotals }) {
  const sum = total(t);
  if (sum <= 0) return null;
  const longPct = (t.long / sum) * 100;
  return (
    <span
      className="liq-split"
      title={`Longs ${Math.round(longPct)} %, shorts ${Math.round(100 - longPct)} %`}
      aria-label={`Longs ${Math.round(longPct)} percent, shorts ${Math.round(100 - longPct)} percent`}
    >
      {t.long > 0 && <span className="liq-split-long" style={{ width: `${longPct}%` }} />}
      {t.short > 0 && <span className="liq-split-short" style={{ width: `${100 - longPct}%` }} />}
    </span>
  );
}

function SummaryBar({ data, now }: { data: LiquidationOverviewResponse | null; now: number }) {
  const largest = data?.largest24h ?? null;
  return (
    <section className="panel global-bar" aria-label="Reported liquidations">
      <dl className="stats">
        {LIQUIDATION_WINDOWS.map((w) => {
          const t = data?.totals[w];
          return (
            <div
              className="stat"
              key={w}
              title={t ? `${t.count} liquidations reported in the last ${w}` : undefined}
            >
              <dt>Liquidated {w}</dt>
              <dd>
                <span className="stat-value">{t ? usd(total(t)) : dash}</span>
              </dd>
              {t && total(t) > 0 && (
                <dd className="small liq-stat-split">
                  <span className="neg">L {usd(t.long)}</span> <span className="pos">S {usd(t.short)}</span>
                </dd>
              )}
            </div>
          );
        })}
        <div className="stat" title="The largest single reported liquidation in the last 24 hours">
          <dt>Largest 24h</dt>
          <dd>
            <span className="stat-value">{largest ? usd(largest.notional) : dash}</span>
          </dd>
          {largest && (
            <dd className="small">
              <span className={largest.side === 'long' ? 'neg' : 'pos'}>
                {largest.side === 'long' ? 'Long' : 'Short'}
              </span>{' '}
              {largest.asset} · {exName(largest.exchange)} · {formatAge(largest.ts, now)}
            </dd>
          )}
        </div>
      </dl>
      <p className="muted small global-src">
        Liquidations reported by Bybit, Binance, Bitget and Gate for the monitored coins, valued in USDT. L =
        long positions liquidated (forced sells), S = short positions liquidated (forced buys).
        {data?.dataSince ? ` Stored since ${formatWhen(data.dataSince)}.` : ''}
      </p>
    </section>
  );
}

function feedLabel(row: LiquidationExchangeRow): ReactNode {
  if (row.feed.coverage === 'none') return <Badge tone="muted">no feed</Badge>;
  if (row.feed.coverage === 'sampled') return <Badge tone="warn">sampled</Badge>;
  return <Badge tone="info">all</Badge>;
}

function ExchangesPanel({
  data,
  window,
  onWindow,
}: {
  data: LiquidationOverviewResponse | null;
  window: LiquidationWindow;
  onWindow: (w: LiquidationWindow) => void;
}) {
  const rows = data?.exchanges ?? [];
  const grand = data ? total(data.totals[window]) : 0;
  return (
    <section className="panel" aria-labelledby="liq-ex-title">
      <header className="panel-head">
        <h2 id="liq-ex-title">By exchange</h2>
        <Tabs value={window} options={LIQUIDATION_WINDOWS} onChange={onWindow} label="Window" />
      </header>
      <div className="table-wrap">
        <table className="table liq-ex-table">
          <thead>
            <tr>
              <th>Exchange</th>
              <th className="num">Total</th>
              <th className="num">Longs</th>
              <th className="num">Shorts</th>
              <th>Long / short</th>
              <th className="num" title="Share of the window in which the feed was connected throughout">
                Recorded
              </th>
              <th title="all = every liquidation; sampled = at most one per symbol and side each second">
                Feed
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const t = r.windows[window];
              const none = r.feed.coverage === 'none';
              const cov = r.coverage?.[window];
              return (
                <tr key={r.exchange} title={r.feed.note}>
                  <td>
                    <span className="sw" style={{ background: EXCHANGE_COLORS[r.exchange] }} />{' '}
                    {EXCHANGE_NAMES[r.exchange]}
                    {r.connected === false && (
                      <span className="warn small" title="Feed not fully connected right now">
                        {' '}
                        ●
                      </span>
                    )}
                  </td>
                  <td className="num">
                    {none ? dash : usd(total(t))}
                    {!none && grand > 0 && (
                      <span className="muted small"> {Math.round((total(t) / grand) * 100)} %</span>
                    )}
                  </td>
                  <td className="num neg">{none ? dash : usd(t.long)}</td>
                  <td className="num pos">{none ? dash : usd(t.short)}</td>
                  <td>{none ? null : <SplitBar t={t} />}</td>
                  <td className={`num ${cov !== undefined && cov < 0.95 ? 'warn' : ''}`}>
                    {cov === undefined ? dash : `${Math.round(cov * 100)} %`}
                  </td>
                  <td>{feedLabel(r)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="muted small pad-x">
        Hover a row for the feed's source and limits. A dash means the exchange publishes no liquidations, not
        zero.
      </p>
    </section>
  );
}

function FeedPanel({ events, now }: { events: LiquidationEventDto[]; now: number }) {
  const [view, setView] = usePersistentState('mip.liq.feed.v1', { min: 0 as number });
  const min = (MIN_VALUES as readonly number[]).includes(view.min) ? view.min : 0;
  const shown = events.filter((e) => e.notional >= min).slice(0, 40);
  return (
    <section className="panel" aria-labelledby="liq-feed-title">
      <header className="panel-head">
        <h2 id="liq-feed-title">Latest liquidations</h2>
        <Tabs
          value={String(min)}
          options={MIN_VALUES.map(String)}
          onChange={(v) => setView({ min: Number(v) })}
          label="Minimum value"
          render={(v) => (v === '0' ? 'All' : `≥ ${formatUsdCompact(Number(v))}`)}
        />
      </header>
      {shown.length === 0 ? (
        <div className="empty small">
          {events.length === 0
            ? 'No liquidations stored yet.'
            : 'None above this value among the latest 100.'}
        </div>
      ) : (
        <ul className="liq-feed" aria-live="polite">
          {shown.map((e) => (
            <li key={e.id} className={e.side === 'long' ? 'liq-feed-long' : 'liq-feed-short'}>
              <span className="liq-feed-time muted" title={new Date(e.ts).toLocaleString()}>
                {formatAge(e.ts, now)}
              </span>
              <span className="liq-feed-coin">
                <b>{e.asset}</b> <span className="muted small">{exName(e.exchange)}</span>
              </span>
              <span className={e.side === 'long' ? 'neg' : 'pos'}>
                {e.side === 'long' ? 'Long' : 'Short'}
              </span>
              <span className="num" title={`${formatSize(e.size)} ${e.asset}`}>
                {formatPrice(e.price)}
              </span>
              <span className="num">
                <b>{formatUsdCompact(e.notional)}</b>
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="muted small pad-x">
        Price as reported: bankruptcy price (Bybit), average fill (Binance), liquidation price (Bitget), order
        price (Gate). Coins outside the monitored 100 are not recorded.
      </p>
    </section>
  );
}

function coinColumns(onCoin: (asset: string) => void): Column<LiquidationCoinRow>[] {
  const win = (w: LiquidationWindow): Column<LiquidationCoinRow> => ({
    key: w,
    label: w,
    title: `Liquidated value in the last ${w}`,
    numeric: true,
    sortValue: (r) => total(r.windows[w]),
    render: (r) => usd(total(r.windows[w])),
  });
  return [
    {
      key: 'asset',
      label: 'Coin',
      sortValue: (r) => r.asset,
      render: (r) => (
        <button
          type="button"
          className="link"
          onClick={(e) => {
            e.stopPropagation();
            onCoin(r.asset);
          }}
          title={`Estimated heatmap for ${r.asset}`}
        >
          {r.asset}
        </button>
      ),
    },
    win('1h'),
    win('4h'),
    win('12h'),
    win('24h'),
    {
      key: 'long',
      label: 'Longs 24h',
      title: 'Long positions liquidated in the last 24 h',
      numeric: true,
      sortValue: (r) => r.windows['24h'].long,
      render: (r) => <span className="neg">{usd(r.windows['24h'].long)}</span>,
    },
    {
      key: 'short',
      label: 'Shorts 24h',
      title: 'Short positions liquidated in the last 24 h',
      numeric: true,
      sortValue: (r) => r.windows['24h'].short,
      render: (r) => <span className="pos">{usd(r.windows['24h'].short)}</span>,
    },
    {
      key: 'split',
      label: 'L / S',
      title: 'Share of longs and shorts in the last 24 h',
      sortValue: (r) =>
        total(r.windows['24h']) > 0 ? r.windows['24h'].long / total(r.windows['24h']) : null,
      render: (r) => <SplitBar t={r.windows['24h']} />,
    },
    {
      key: 'count',
      label: 'Count 24h',
      numeric: true,
      sortValue: (r) => r.windows['24h'].count,
      render: (r) => r.windows['24h'].count,
    },
    {
      key: 'ex',
      label: 'Exchanges',
      title: 'Exchanges that reported liquidations of this coin in the last 24 h',
      sortValue: (r) => r.exchanges.length,
      render: (r) => r.exchanges.map(exName).join(', '),
    },
  ];
}

function OverviewTab({
  data,
  error,
  now,
  coins,
  onUnauthorized,
  onCoin,
}: {
  data: LiquidationOverviewResponse | null;
  error: string | null;
  now: number;
  coins: string[];
  onUnauthorized: () => void;
  onCoin: (asset: string) => void;
}) {
  const [view, setView] = usePersistentState('mip.liq.overview.v1', {
    range: '24h' as LiquidationHistoryRange,
    asset: '' as string,
    window: '24h' as LiquidationWindow,
  });
  const range = (LIQUIDATION_HISTORY_RANGES as readonly string[]).includes(view.range) ? view.range : '24h';
  const window = (LIQUIDATION_WINDOWS as readonly string[]).includes(view.window) ? view.window : '24h';
  const asset = view.asset && coins.includes(view.asset) ? view.asset : '';
  const fetchHistory = useCallback(() => api.liquidationHistory(range, asset || null), [range, asset]);
  const history = usePolling<LiquidationHistoryResponse>(fetchHistory, 30_000, onUnauthorized);
  const columns = useMemo(() => coinColumns(onCoin), [onCoin]);
  const notes = [
    ...(data?.notes ?? []),
    ...(error ? [`Liquidations: ${error}`] : []),
    ...(history.data?.notes ?? []),
  ];
  const shownHistory =
    history.data && history.data.range === range && history.data.asset === (asset || null)
      ? history.data
      : null;

  return (
    <>
      <SummaryBar data={data} now={now} />
      {notes.length > 0 && (
        <ul className="home-notes small" aria-label="Data notes">
          {notes.map((n) => (
            <li key={n}>⚠ {n}</li>
          ))}
        </ul>
      )}

      <section className="panel" aria-labelledby="liq-hist-title">
        <header className="panel-head liq-head">
          <h2 id="liq-hist-title">Liquidations over time</h2>
          <select
            aria-label="Coin"
            value={asset}
            onChange={(e) => setView({ ...view, asset: e.target.value })}
          >
            <option value="">All monitored coins</option>
            {coins.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <Tabs
            value={range}
            options={LIQUIDATION_HISTORY_RANGES}
            onChange={(r) => setView({ ...view, range: r })}
            label="Range"
          />
        </header>
        <div className="pad">
          <ul className="liq-legend small" aria-label="Legend">
            <li>
              <span className="sw" style={{ background: 'var(--pos)' }} />
              Shorts liquidated (above the line)
            </li>
            <li>
              <span className="sw" style={{ background: 'var(--neg)' }} />
              Longs liquidated (below the line)
            </li>
            <li>
              <span className="sw sw-hatch" />
              Not recorded
            </li>
          </ul>
          {shownHistory ? (
            <HistoryChart data={shownHistory} />
          ) : (
            <div className="empty">{history.error ? `Could not load: ${history.error}` : 'Loading…'}</div>
          )}
        </div>
      </section>

      <div className="liq-split-panels">
        <ExchangesPanel data={data} window={window} onWindow={(w) => setView({ ...view, window: w })} />
        <FeedPanel events={data?.recent ?? []} now={now} />
      </div>

      <section className="panel" aria-labelledby="liq-coins-title">
        <header className="panel-head">
          <h2 id="liq-coins-title">By coin</h2>
          <span className="muted small">click a coin for its estimated heatmap</span>
        </header>
        <SortableTable
          columns={columns}
          rows={data?.coins ?? []}
          rowKey={(r) => r.asset}
          initialSort={{ key: '24h', dir: 'desc' }}
          onRowClick={(r) => onCoin(r.asset)}
          label="Liquidations by coin"
          empty={data ? 'No liquidations in the last 24 hours.' : 'Loading…'}
        />
      </section>
    </>
  );
}

// ------------------------------------------------------------------ estimate tabs

function EstimateTab({
  tab,
  asset,
  range,
  coins,
  onUnauthorized,
  onAsset,
}: {
  tab: Exclude<LiquidationTab, 'overview'>;
  asset: string;
  range: LiquidationModelRange;
  coins: string[];
  onUnauthorized: () => void;
  onAsset: (asset: string) => void;
}) {
  const [view, setView] = usePersistentState('mip.liq.estimate.v1', {
    preset: 'mixed' as LeveragePreset,
    off: [] as ExchangeId[],
    zoom: 10 as number | null,
  });
  const preset: LeveragePreset = view.preset in LEVERAGE_PRESETS ? view.preset : 'mixed';
  const zoom = (ZOOMS as readonly (number | null)[]).includes(view.zoom) ? view.zoom : 10;
  const go = (next: { tab?: LiquidationTab; asset?: string; range?: LiquidationModelRange }) =>
    navigate({
      page: 'liquidations',
      tab: next.tab ?? tab,
      asset: next.asset ?? asset,
      range: next.range ?? range,
    });

  // Exchanges listing the coin come from the latest response; the filter sends what is switched on.
  const [listed, setListed] = useState<ExchangeId[]>([]);
  const offKey = view.off.join(',');
  // Until the first response says which exchanges list the coin, ask for all of them.
  const selected = useMemo(
    () =>
      offKey === '' || listed.length === 0 ? null : listed.filter((e) => !offKey.split(',').includes(e)),
    [listed, offKey],
  );
  const selectedKey = selected?.join(',') ?? '*';
  const fetchLevels = useCallback(
    () =>
      api.liquidationLevels({
        asset,
        range,
        preset,
        exchanges: selectedKey === '*' ? null : (selectedKey.split(',').filter(Boolean) as ExchangeId[]),
      }),
    [asset, range, preset, selectedKey],
  );
  const levels = usePolling<LiquidationLevelsResponse>(
    fetchLevels,
    60_000,
    onUnauthorized,
    selected === null || selected.length > 0,
  );
  const data =
    levels.data && levels.data.asset === asset && levels.data.range === range && levels.data.preset === preset
      ? levels.data
      : null;

  useEffect(() => {
    if (!data) return;
    const all = [...data.exchanges.map((e) => e.exchange), ...data.excluded.map((e) => e.exchange)];
    setListed((prev) => {
      const next = [...new Set([...prev, ...all])].sort();
      return next.join(',') === prev.join(',') ? prev : next;
    });
  }, [data]);
  useEffect(() => setListed([]), [asset]);

  const toggle = (ex: ExchangeId) => {
    const off = view.off.includes(ex) ? view.off.filter((e) => e !== ex) : [...view.off, ex];
    setView({ ...view, off });
  };

  const summary = useMemo(() => {
    if (!data || data.currentPrice === null || data.buckets === 0) return null;
    const { long, short } = levelTotals(data);
    const cp = data.currentPrice;
    const within = (pct: number) => {
      let l = 0;
      let s = 0;
      for (let b = 0; b < data.buckets; b++) {
        const mid = data.priceMin + (b + 0.5) * data.priceStep;
        if (mid >= cp * (1 - pct / 100) && mid <= cp) l += long[b]!;
        if (mid <= cp * (1 + pct / 100) && mid >= cp) s += short[b]!;
      }
      return { l, s };
    };
    return [2, 5, 10].map((pct) => ({ pct, ...within(pct) }));
  }, [data]);

  return (
    <>
      <section className="panel liq-controls" aria-label="Estimate settings">
        <label>
          <span className="muted small">Coin</span>
          <select value={asset} onChange={(e) => go({ asset: e.target.value })}>
            {(coins.includes(asset) ? coins : [asset, ...coins]).map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <div>
          <span className="muted small">Range</span>
          <Tabs
            value={range}
            options={LIQUIDATION_MODEL_RANGES}
            onChange={(r) => go({ range: r })}
            label="Range"
          />
        </div>
        <label>
          <span className="muted small">Assumed leverage</span>
          <select
            value={preset}
            onChange={(e) => setView({ ...view, preset: e.target.value as LeveragePreset })}
          >
            {(Object.keys(LEVERAGE_PRESETS) as LeveragePreset[]).map((p) => (
              <option key={p} value={p}>
                {LEVERAGE_PRESET_LABELS[p]}
              </option>
            ))}
          </select>
        </label>
        <div>
          <span className="muted small">Exchanges</span>
          <div className="chips">
            {listed.map((ex) => {
              const on = !view.off.includes(ex);
              return (
                <button
                  key={ex}
                  type="button"
                  className={`chip ${on ? 'chip-on' : ''}`}
                  aria-pressed={on}
                  onClick={() => toggle(ex)}
                  disabled={on && listed.filter((e) => !view.off.includes(e)).length === 1}
                >
                  <span className="sw" style={{ background: EXCHANGE_COLORS[ex] }} />
                  {EXCHANGE_NAMES[ex]}
                </button>
              );
            })}
          </div>
        </div>
        {tab === 'map' && (
          <div>
            <span className="muted small">Price range</span>
            <Tabs
              value={String(zoom)}
              options={ZOOMS.map(String)}
              onChange={(z) => setView({ ...view, zoom: z === 'null' ? null : Number(z) })}
              label="Price range"
              render={(z) => (z === 'null' ? 'All' : `±${z} %`)}
            />
          </div>
        )}
      </section>

      <div className="liq-estimate-banner" role="note">
        <Badge tone="warn">Estimate</Badge>
        <span>
          Not exchange data. Where positions <i>would</i> be liquidated, modelled from open interest and price
          under the assumptions below. Real liquidations are on the Overview tab.
        </span>
      </div>

      <section className="panel" aria-labelledby="liq-est-title">
        <header className="panel-head liq-head">
          <h2 id="liq-est-title">
            {tab === 'heatmap' ? 'Liquidation heatmap' : 'Liquidation level map'} · {asset}
          </h2>
          {data?.currentPrice != null && (
            <span className="muted small">price {formatPrice(data.currentPrice)}</span>
          )}
          <span className="muted small">
            {data ? `computed ${formatWhen(data.generatedAt)} · refreshes every minute` : ''}
          </span>
          <button type="button" className="btn btn-ghost small" onClick={() => onAsset(asset)}>
            Coin view
          </button>
        </header>
        <div className="pad">
          {!data ? (
            <div className="empty">
              {levels.error ? `Could not load: ${levels.error}` : 'Computing the estimate…'}
            </div>
          ) : data.buckets === 0 ? (
            <div className="empty">
              No stored price and open interest history for {asset} in this range yet.
            </div>
          ) : tab === 'heatmap' ? (
            <>
              <div className="liq-heat-legend small">
                <span className="muted">Estimated open liquidations</span>
                <span className="liq-ramp" style={{ background: HEAT_GRADIENT }} aria-hidden />
                <span className="muted">
                  0 → ≥ {formatUsdCompact(data.heatmap.cellMax)} per price step (square-root scale) · white
                  line: price · right: levels now (<span className="neg">longs</span> /{' '}
                  <span className="pos">shorts</span>)
                </span>
              </div>
              <LiquidationHeatmap data={data} />
            </>
          ) : (
            <>
              <ExchangeLegend exchanges={data.exchanges.map((e) => e.exchange)} />
              <LevelMap data={data} zoomPct={zoom} />
            </>
          )}
        </div>
        {summary && (
          <div className="liq-summary">
            {summary.map((s) => (
              <div key={s.pct} className="small">
                <span className="muted">Within {s.pct} %:</span> <span className="neg">longs {usd(s.l)}</span>{' '}
                if the price falls · <span className="pos">shorts {usd(s.s)}</span> if it rises
              </div>
            ))}
          </div>
        )}
      </section>

      {data && (
        <section className="panel" aria-labelledby="liq-assume-title">
          <header className="panel-head">
            <h2 id="liq-assume-title">How this estimate is made</h2>
          </header>
          <ul className="liq-notes small">
            {data.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
            {data.excluded.map((e) => (
              <li key={e.exchange}>
                {EXCHANGE_NAMES[e.exchange]} not included: {e.reason}.
              </li>
            ))}
          </ul>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Exchange</th>
                  <th>Symbol</th>
                  <th>Leverage tiers</th>
                  <th className="num">Max leverage</th>
                  <th className="num">Snapshots</th>
                  <th className="num">Longs open</th>
                  <th className="num">Shorts open</th>
                </tr>
              </thead>
              <tbody>
                {data.exchanges.map((e) => (
                  <tr key={e.exchange}>
                    <td>
                      <span className="sw" style={{ background: EXCHANGE_COLORS[e.exchange] }} />{' '}
                      {EXCHANGE_NAMES[e.exchange]}
                    </td>
                    <td className="mono small">{e.symbol}</td>
                    <td>{e.leverages.map((l) => `${l}×`).join(' ')}</td>
                    <td className="num">{e.maxLeverage === null ? dash : `${e.maxLeverage}×`}</td>
                    <td className="num">{e.points}</td>
                    <td className="num neg">{usd(e.long.reduce((a, b) => a + b, 0))}</td>
                    <td className="num pos">
                      {usd(e.short.reduce((a, b) => a + b, 0))} <span className="muted small">{e.quote}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}

/**
 * Liquidations page. Overview: liquidations the exchanges reported (Bybit, Binance, Bitget,
 * Gate). Heatmap and Level map: an estimate of where open positions would be liquidated,
 * labelled as such throughout.
 */
export function LiquidationsPage({
  route,
  onUnauthorized,
  onAsset,
}: {
  route: Extract<Route, { page: 'liquidations' }>;
  onUnauthorized: () => void;
  onAsset: (asset: string) => void;
}) {
  const now = useNow();
  const overview = useTopic<LiquidationOverviewResponse>(
    'liquidations',
    api.liquidations,
    3_000,
    onUnauthorized,
  );
  const universe = usePolling<UniverseResponse>(api.universe, 300_000, onUnauthorized);
  const coins = useMemo(
    () =>
      (universe.data?.universe?.assets ?? [])
        .slice()
        .sort((a, b) => a.rank - b.rank)
        .map((a) => a.symbol),
    [universe.data],
  );
  const defaultAsset = coins.includes('BTC') ? 'BTC' : (coins[0] ?? 'BTC');
  const asset = route.asset ?? defaultAsset;
  const range = route.range ?? '24h';
  const onCoin = useCallback(
    (a: string) => navigate({ page: 'liquidations', tab: 'heatmap', asset: a, range }),
    [range],
  );

  const tabs: { id: LiquidationTab; label: ReactNode }[] = [
    { id: 'overview', label: 'Overview' },
    { id: 'heatmap', label: 'Heatmap (estimate)' },
    { id: 'map', label: 'Level map (estimate)' },
  ];

  return (
    <main className="home liq">
      <nav className="tabs liq-tabs" aria-label="Liquidation views">
        {tabs.map((t) => (
          <a
            key={t.id}
            href={routeHash(
              t.id === 'overview'
                ? { page: 'liquidations', tab: 'overview' }
                : { page: 'liquidations', tab: t.id, asset, range },
            )}
            className={`tab ${route.tab === t.id ? 'tab-active' : ''}`}
            aria-current={route.tab === t.id ? 'page' : undefined}
          >
            {t.label}
          </a>
        ))}
      </nav>
      {route.tab === 'overview' ? (
        <OverviewTab
          data={overview.data}
          error={overview.error}
          now={now}
          coins={coins}
          onUnauthorized={onUnauthorized}
          onCoin={onCoin}
        />
      ) : (
        <EstimateTab
          tab={route.tab}
          asset={asset}
          range={range}
          coins={coins}
          onUnauthorized={onUnauthorized}
          onAsset={onAsset}
        />
      )}
      <p className="disclaimer muted small">
        For analysis only; nothing here is a trading recommendation. Reported liquidations come from the
        exchanges' public feeds; the heatmap and level map are estimates from a model, not exchange data. A
        dash means unknown, not zero.
      </p>
    </main>
  );
}
