import { useCallback, useState, type ReactNode } from 'react';
import {
  isExchangeId,
  SIM_DELAYS_SEC,
  SIM_MAIN_DELAY_SEC,
  type SimBreakdownRow,
  type SimCheckId,
  type SimMeanDto,
  type SimOverviewDto,
  type SimTradeDetailDto,
  type SimTradeDto,
  type SimTradesResponse,
  type SimVariantDetailDto,
  type SimVariantDto,
  type SimVerdict,
} from '@mip/core/types';
import { api, ApiError } from '../api';
import { formatDuration, formatPrice, formatSignedPct, formatWhen } from '../format';
import { usePolling } from '../hooks';
import { navigate, routeHash, type Route } from '../route';
import { exName, type Column } from '../signalView';
import { Badge, type Tone } from './Badge';
import { Drawer } from './Drawer';
import { EquityCurve } from './EquityCurve';
import { SortableTable } from './SortableTable';

const dash = '—';
const usd = (v: number | null, digits = 2) =>
  v === null
    ? dash
    : `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const signed = (v: number | null) => (v === null ? dash : `${v > 0 ? '+' : ''}${usd(v)}`);
const tone = (v: number | null) => (v === null || v === 0 ? '' : v > 0 ? 'pos' : 'neg');
const delayName = (s: number) => (s === 0 ? 'no delay' : s < 60 ? `${s} s` : `${s / 60} min`);

const VERDICT: Record<SimVerdict, { label: string; tone: Tone; title: string }> = {
  insufficient_data: {
    label: 'advantage not proven · too little data',
    tone: 'muted',
    title: 'Not enough finished trades, or a comparison is still missing',
  },
  failed: { label: 'advantage not proven · failed', tone: 'neg', title: 'A condition of the test is broken' },
  passed: { label: 'passed', tone: 'pos', title: 'Every condition is met in the confirmation stage' },
};
const CHECKS: Record<SimCheckId, string> = {
  stage: 'In the confirmation stage (set by the owner)',
  sample: 'At least 50 final trades in 20 independent clusters',
  mean: 'Mean result above zero with 95 % confidence, adjusted for the number of variants',
  control: 'Better than its control (random entries, or unselected carry for group A)',
  late: 'Better than entering one hour later',
  thirds: 'Positive in at least two of three equal parts of the period',
  delay: 'Positive with a 5-minute delay',
  drawdown: 'Drawdown at most 10 % of the account',
  failed: 'At most 5 % of the trades without a result',
  fees: 'Real fees, no assumed ones',
};
const EXITS: Record<string, string> = {
  stop: 'stop',
  target: 'target',
  time: 'time limit',
  liquidation: 'liquidation',
  strategy: 'strategy rule',
};
const FLAGS: Record<string, string> = {
  feesAssumed: 'fees assumed',
  top_of_book: 'filled at the best level, no book',
  gap: 'not watched for a while, replayed from candles',
  fxAssumed: 'old USDC rate',
  markAssumed: 'liquidation judged on last prices',
  fundingMissing: 'a funding settlement is unknown',
  lotUnknown: 'order step not published',
  late_exit: 'exit delayed, no book at first',
};
const CONTROL_KINDS: Record<string, string> = {
  replay: 'This trade on candles',
  random: 'Random entries',
  late: 'One hour later',
  flipped: 'Opposite side',
  carry: 'BTC and ETH carry',
};

const mainOf = (v: SimVariantDto) => v.delays.find((d) => d.delaySec === SIM_MAIN_DELAY_SEC);

function Interval({ m }: { m: SimMeanDto | null }) {
  if (!m) return <>{dash}</>;
  return (
    <>
      <span className={tone(m.mean)}>{signed(m.mean)}</span>{' '}
      <span className="muted">
        {m.low === null || m.high === null ? '[one cluster]' : `[${usd(m.low)} … ${usd(m.high)}]`}
      </span>
    </>
  );
}

function VerdictBadge({ v }: { v: SimVariantDto }) {
  const x = VERDICT[v.verdict];
  return (
    <Badge tone={x.tone} title={x.title}>
      {x.label}
    </Badge>
  );
}

const COLUMNS: Column<SimVariantDto>[] = [
  {
    key: 'id',
    label: 'Variant',
    sortValue: (v) => v.id,
    render: (v) => (
      <a href={routeHash({ page: 'demo', variant: v.id })}>
        <b>{v.id}</b> {v.name}
      </a>
    ),
  },
  { key: 'verdict', label: 'Verdict', sortValue: (v) => v.verdict, render: (v) => <VerdictBadge v={v} /> },
  {
    key: 'trades',
    label: 'Trades',
    title: 'Finished trades since the stage began, 30 s delay',
    numeric: true,
    sortValue: (v) => mainOf(v)?.summary.trades ?? 0,
    render: (v) => mainOf(v)?.summary.trades ?? 0,
  },
  {
    key: 'clusters',
    label: 'Clusters',
    title: 'Independent groups: trades opened within the holding time of the first one count as one',
    numeric: true,
    sortValue: (v) => mainOf(v)?.summary.clusters ?? 0,
    render: (v) => mainOf(v)?.summary.clusters ?? 0,
  },
  {
    key: 'open',
    label: 'Open',
    numeric: true,
    sortValue: (v) => mainOf(v)?.open ?? 0,
    render: (v) => mainOf(v)?.open ?? 0,
  },
  {
    key: 'failed',
    label: 'Failed',
    title: 'Trades that ended without a result; they are missing from the figures',
    numeric: true,
    sortValue: (v) => mainOf(v)?.failed ?? 0,
    render: (v) => <span className={mainOf(v)?.failed ? 'warn' : 'muted'}>{mainOf(v)?.failed ?? 0}</span>,
  },
  {
    key: 'mean',
    label: 'Mean per trade, 90 % interval',
    title: 'Net result per $1,000 trade; the interval is taken over clusters',
    numeric: true,
    sortValue: (v) => mainOf(v)?.summary.mean?.mean ?? null,
    render: (v) => <Interval m={mainOf(v)?.summary.mean ?? null} />,
  },
  {
    key: 'net',
    label: 'Net',
    numeric: true,
    sortValue: (v) => mainOf(v)?.summary.net ?? null,
    render: (v) => {
      const s = mainOf(v)?.summary;
      return s && s.trades > 0 ? <span className={tone(s.net)}>{signed(s.net)}</span> : dash;
    },
  },
  {
    key: 'control',
    label: 'Better than control',
    title: 'Mean difference to random entries (group A: unselected carry), after the week closes',
    numeric: true,
    sortValue: (v) => v.control.difference?.mean ?? null,
    render: (v) => <Interval m={v.control.difference} />,
  },
  {
    key: 'state',
    label: 'State',
    sortValue: (v) => (v.enabled ? v.stage : 'stopped'),
    render: (v) =>
      v.enabled ? (
        <Badge tone="info">{v.stage}</Badge>
      ) : (
        <Badge tone="warn">stopped, open trades run on</Badge>
      ),
  },
];

function Stats({ items }: { items: [string, ReactNode, string?][] }) {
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

function OverviewPanel({ data }: { data: SimOverviewDto }) {
  const main = data.variants.map(mainOf).filter((d) => d !== undefined);
  const { coverage: c, holding: h } = data;
  return (
    <section className="panel">
      <header className="panel-head">
        <h2>Demo trading</h2>
        <Badge
          tone="warn"
          title="Simulated trades at real order-book prices. Nothing is ever sent to an exchange."
        >
          Virtual money
        </Badge>
      </header>
      <Stats
        items={[
          ['Open trades (30 s)', main.reduce((n, d) => n + d.open, 0)],
          ['Finished trades (30 s)', main.reduce((n, d) => n + d.summary.trades, 0)],
          [
            'Sum over virtual accounts',
            signed(main.reduce((n, d) => n + d.summary.net, 0)),
            tone(main.reduce((n, d) => n + d.summary.net, 0)),
          ],
          [
            'Simulator running',
            c.runningPct === null ? dash : `${c.runningPct.toFixed(1)} %`,
            c.runningPct !== null && c.runningPct < 95 ? 'warn' : '',
          ],
          ['With fresh data', c.freshPct === null ? dash : `${c.freshPct.toFixed(1)} %`],
          ['Holding BTC', h?.btcPct == null ? dash : formatSignedPct(h.btcPct)],
          ['Holding tier 1', h?.basketPct == null ? dash : formatSignedPct(h.basketPct)],
        ]}
      />
      <p className="muted small pad">
        Every variant trades $1,000 at a time in its own $10,000 virtual account; the accounts are
        independent, so their sum is not a portfolio. {c.since !== null && <>Since {formatWhen(c.since)}. </>}
        {h && (
          <>
            Holding = buying at the start and doing nothing: BTC, and {h.coins} tier-1 coins in equal parts.
          </>
        )}
      </p>
    </section>
  );
}

const venueName = (g: string) =>
  g
    .split(' / ')
    .map((e) => (isExchangeId(e) ? exName(e) : e))
    .join(' / ');

function BreakdownTable({ rows, label }: { rows: SimBreakdownRow[]; label: string }) {
  if (rows.length === 0) return <div className="empty">No finished trades yet.</div>;
  return (
    <div className="table-wrap">
      <table className="table compact">
        <thead>
          <tr>
            <th>{label}</th>
            <th className="num">Trades</th>
            <th className="num">Clusters</th>
            <th className="num">Net</th>
            <th className="num">Mean</th>
            <th className="num">Winning</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.group}>
              <td>{venueName(r.group)}</td>
              <td className="num">{r.trades}</td>
              <td className="num">{r.clusters}</td>
              <td className={`num ${tone(r.net)}`}>{signed(r.net)}</td>
              <td className={`num ${tone(r.mean)}`}>{signed(r.mean)}</td>
              <td className="num">{r.winRate === null ? dash : `${Math.round(r.winRate * 100)} %`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DelayTable({ v }: { v: SimVariantDto }) {
  return (
    <div className="table-wrap">
      <table className="table compact">
        <thead>
          <tr>
            <th>Entry delay</th>
            <th className="num">Trades</th>
            <th className="num">Open</th>
            <th className="num">Failed</th>
            <th className="num">Skipped</th>
            <th className="num">Mean, 90 % interval</th>
            <th className="num">Median</th>
            <th className="num">Winning</th>
            <th className="num">Profit factor</th>
            <th className="num">Drawdown</th>
            <th className="num">Net</th>
          </tr>
        </thead>
        <tbody>
          {v.delays.map((d) => {
            const s = d.summary;
            const skipped = Object.entries(d.skipped);
            return (
              <tr key={d.delaySec} className={d.delaySec === SIM_MAIN_DELAY_SEC ? 'row-strong' : undefined}>
                <td>
                  {delayName(d.delaySec)}
                  {d.delaySec === SIM_MAIN_DELAY_SEC && ' (main)'}
                </td>
                <td className="num">{s.trades}</td>
                <td className="num">{d.open}</td>
                <td className={`num ${d.failed ? 'warn' : ''}`}>{d.failed}</td>
                <td className="num" title={skipped.map(([k, n]) => `${k}: ${n}`).join(', ')}>
                  {skipped.reduce((n, [, x]) => n + (x ?? 0), 0)}
                </td>
                <td className="num">
                  <Interval m={s.mean} />
                </td>
                <td className="num">{signed(s.median)}</td>
                <td className="num">{s.winRate === null ? dash : `${Math.round(s.winRate * 100)} %`}</td>
                <td className="num">{s.profitFactor === null ? dash : s.profitFactor.toFixed(2)}</td>
                <td className="num">{s.drawdownPct.toFixed(2)} %</td>
                <td className={`num ${tone(s.net)}`}>{s.trades ? signed(s.net) : dash}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const TRADE_COLUMNS: Column<SimTradeDto>[] = [
  { key: 'at', label: 'Opened', sortValue: (t) => t.openedAt, render: (t) => formatWhen(t.openedAt) },
  { key: 'asset', label: 'Coin', sortValue: (t) => t.asset, render: (t) => <b>{t.asset}</b> },
  {
    key: 'legs',
    label: 'Position',
    render: (t) => t.legs.map((l) => `${l.side === 1 ? 'long' : 'short'} ${exName(l.exchange)}`).join(' · '),
  },
  {
    key: 'held',
    label: 'Held',
    numeric: true,
    sortValue: (t) => (t.closedAt ?? Date.now()) - t.openedAt,
    render: (t) => formatDuration((t.closedAt ?? Date.now()) - t.openedAt),
  },
  {
    key: 'exit',
    label: 'Exit',
    sortValue: (t) => t.exitReason,
    render: (t) =>
      t.status === 'open' ? (
        <Badge tone="info">open</Badge>
      ) : t.status === 'failed' ? (
        <Badge tone="warn">failed, no result</Badge>
      ) : (
        (EXITS[t.exitReason ?? ''] ?? t.exitReason)
      ),
  },
  {
    key: 'net',
    label: 'Net',
    numeric: true,
    sortValue: (t) => t.net,
    render: (t) => (
      <span
        className={tone(t.net)}
        title={t.provisional && t.net !== null ? 'Funding not final yet' : undefined}
      >
        {signed(t.net)}
        {t.provisional && t.net !== null ? ' *' : ''}
      </span>
    ),
  },
  {
    key: 'flags',
    label: 'Notes',
    render: (t) => <span className="muted small">{t.flags.map((f) => FLAGS[f] ?? f).join('; ')}</span>,
  },
];

function VariantCard({
  id,
  onUnauthorized,
  onOpenTrade,
}: {
  id: string;
  onUnauthorized: () => void;
  onOpenTrade: (tradeId: string) => void;
}) {
  const [delay, setDelay] = useState<number>(SIM_MAIN_DELAY_SEC);
  const [tab, setTab] = useState('exchange');
  const [problem, setProblem] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const load = useCallback(() => api.simVariant(id, delay), [id, delay, version]);
  const loadTrades = useCallback(() => api.simTrades({ variant: id, delay, limit: 50 }), [id, delay]);
  const { data, error } = usePolling<SimVariantDetailDto>(load, 15_000, onUnauthorized);
  const trades = usePolling<SimTradesResponse>(loadTrades, 15_000, onUnauthorized);
  if (!data || data.variant.id !== id)
    return <section className="panel empty">{error ? `Could not load: ${error}` : 'Loading…'}</section>;
  const v = data.variant;
  const d = v.delays.find((x) => x.delaySec === data.delaySec);
  const s = d?.summary;
  const control = v.control.kind === 'carry' ? 'unselected carry' : 'random entries';
  const toggle = async () => {
    try {
      await api.simSetEnabled(id, !v.enabled);
      setProblem(null);
      setVersion((n) => n + 1);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
      else setProblem((err as Error).message);
    }
  };
  const breakdown = data.breakdowns.find((b) => b.id === tab) ?? data.breakdowns[0]!;
  return (
    <>
      <section className="panel">
        <header className="panel-head">
          <h2>
            {v.id} · {v.name} <VerdictBadge v={v} />
          </h2>
          <button
            type="button"
            className="btn"
            onClick={() => void toggle()}
            title={v.enabled ? 'No new entries; open trades run to their exit' : 'Allow new entries again'}
          >
            {v.enabled ? 'Stop' : 'Start'}
          </button>
        </header>
        {problem && <p className="warn small pad">Not changed: {problem}</p>}
        <div className="demo-columns pad">
          <div>
            <h3>Rules</h3>
            <p className="muted">{v.hypothesis}</p>
            <ul className="demo-list">
              {v.description.map((x) => (
                <li key={x}>{x}</li>
              ))}
              {v.hedged && <li>With the opposite position in BTC, sized by the coin's beta over 7 days.</li>}
            </ul>
            <p className="muted small">
              Version {v.version}, {v.stage} since {formatWhen(v.stageSince)}. Parameters are fixed in code; a
              change starts a new version with new accounts.
            </p>
          </div>
          <div>
            <h3>What is needed to pass</h3>
            <ul className="demo-list demo-checks">
              {v.checks.map((c) => (
                <li key={c.id}>
                  <span className={c.ok === null ? 'muted' : c.ok ? 'pos' : 'neg'}>
                    {c.ok === null ? '○ open' : c.ok ? '✓ met' : '✕ not met'}
                  </span>{' '}
                  {CHECKS[c.id]}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      <section className="panel">
        <header className="panel-head">
          <h2>Results by entry delay</h2>
        </header>
        <DelayTable v={v} />
        <p className="muted small pad">
          Delays are execution scenarios, not options to choose from. Skipped entries: hover for the reasons.
        </p>
      </section>

      <section className="panel">
        <header className="panel-head">
          <h2>Closed result</h2>
          <div className="tabs" role="tablist" aria-label="Entry delay">
            {SIM_DELAYS_SEC.map((x) => (
              <button
                key={x}
                type="button"
                role="tab"
                aria-selected={x === delay}
                className={`tab ${x === delay ? 'tab-active' : ''}`}
                onClick={() => setDelay(x)}
              >
                {delayName(x)}
              </button>
            ))}
          </div>
        </header>
        <EquityCurve curve={data.curve} control={control} />
        {s && s.trades > 0 && (
          <Stats
            items={[
              ['Price', signed(s.price), tone(s.price)],
              ['Fees', usd(-s.fees)],
              ['Slippage', usd(-s.slippage)],
              ['Funding', signed(s.funding), tone(s.funding)],
              ['Net', signed(s.net), tone(s.net)],
              [
                'Median best / worst',
                `${s.medianMfePct?.toFixed(2) ?? dash} / ${s.medianMaePct?.toFixed(2) ?? dash} %`,
              ],
              ['Assumed fees', `${d!.assumedFees} of ${s.trades}`, d!.assumedFees ? 'warn' : ''],
              ['Funding not final', `${d!.provisional} of ${s.trades}`],
            ]}
          />
        )}
        <p className="muted small pad">
          Main delay against {control}, both recomputed on candles: {v.control.compared} trades compared,{' '}
          {v.control.waiting} waiting for their week to close. This variant {signed(v.control.replayMean)} per
          trade, {control} {signed(v.control.controlMean)}
          {v.control.kind === 'random' && (
            <>
              , one hour later {signed(v.control.lateMean)}, opposite side {signed(v.control.flippedMean)}
            </>
          )}
          .
        </p>
      </section>

      <section className="panel">
        <header className="panel-head">
          <h2>Breakdown</h2>
          <div className="tabs" role="tablist" aria-label="Breakdown">
            {data.breakdowns.map((b) => (
              <button
                key={b.id}
                type="button"
                role="tab"
                aria-selected={b.id === breakdown.id}
                className={`tab ${b.id === breakdown.id ? 'tab-active' : ''}`}
                onClick={() => setTab(b.id)}
              >
                {b.label}
              </button>
            ))}
          </div>
        </header>
        <BreakdownTable rows={breakdown.rows} label={breakdown.label} />
      </section>

      <section className="panel">
        <header className="panel-head">
          <h2>Trades · {delayName(delay)}</h2>
        </header>
        {trades.data ? (
          <SortableTable
            label="Trades"
            columns={TRADE_COLUMNS}
            rows={trades.data.trades}
            rowKey={(t) => t.id}
            onRowClick={(t) => onOpenTrade(t.id)}
            empty="No trades yet. Entries the strategy declined are listed below with the reason."
          />
        ) : (
          <div className="empty">{trades.error ? `Could not load: ${trades.error}` : 'Loading…'}</div>
        )}
        {trades.data?.trades.some((t) => t.provisional && t.net !== null) && (
          <p className="muted small pad">* funding of the holding period is not fully published yet.</p>
        )}
      </section>

      <section className="panel">
        <header className="panel-head">
          <h2>Why it did not enter</h2>
        </header>
        {data.declined.length === 0 ? (
          <div className="empty">Nothing skipped so far.</div>
        ) : (
          <div className="table-wrap">
            <table className="table compact">
              <thead>
                <tr>
                  <th>Kind</th>
                  <th>Reason</th>
                  <th className="num">Times</th>
                </tr>
              </thead>
              <tbody>
                {data.declined.map((x) => (
                  <tr key={`${x.reason}|${x.detail}`}>
                    <td>{x.reason}</td>
                    <td className="demo-wrap">{x.detail}</td>
                    <td className="num">{x.count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function TradeDrawer({
  id,
  onClose,
  onUnauthorized,
}: {
  id: string;
  onClose: () => void;
  onUnauthorized: () => void;
}) {
  const load = useCallback(() => api.simTrade(id), [id]);
  const { data: t, error } = usePolling<SimTradeDetailDto>(load, 10_000, onUnauthorized);
  const row = (label: string, value: ReactNode) => (
    <tr key={label}>
      <td className="muted">{label}</td>
      <td className="demo-wrap">{value}</td>
    </tr>
  );
  return (
    <Drawer title={t ? `${t.variantId} · ${t.asset} · trade ${t.id}` : `Trade ${id}`} onClose={onClose}>
      {!t ? (
        <div className="empty">{error ? `Could not load: ${error}` : 'Loading…'}</div>
      ) : (
        <>
          <p className="pad">
            <Badge tone="warn">Virtual money</Badge> {t.reason}
          </p>
          <Stats
            items={[
              [
                'Net',
                t.status === 'open' ? 'open' : t.status === 'failed' ? 'no result' : signed(t.net),
                tone(t.net),
              ],
              ['Price between fills', signed(t.gross), tone(t.gross)],
              ['Fees', usd(-t.fees)],
              ['Funding', signed(t.funding), tone(t.funding)],
              ['Slippage, inside price', usd(-t.slippage)],
              ['Best / worst', `${t.mfePct.toFixed(2)} / ${t.maePct.toFixed(2)} %`],
            ]}
          />
          <div className="table-wrap">
            <table className="table compact">
              <tbody>
                {row('Decided', formatWhen(t.decidedAt))}
                {row('Entry planned', `${formatWhen(t.plannedAt)} (${delayName(t.delaySec)})`)}
                {row(
                  'Opened',
                  `${formatWhen(t.openedAt)}, ${((t.openedAt - t.plannedAt) / 1000).toFixed(1)} s after the plan`,
                )}
                {row(
                  'Stop / target',
                  `${t.stop === null ? dash : formatPrice(t.stop)} / ${t.target === null ? dash : formatPrice(t.target)}`,
                )}
                {row('Time limit', formatWhen(t.expiresAt))}
                {row(
                  'Exit',
                  t.closedAt === null
                    ? dash
                    : `${formatWhen(t.closedAt)} · ${EXITS[t.exitReason ?? ''] ?? t.status}${t.exitDetail ? `: ${t.exitDetail}` : ''}`,
                )}
                {row('Notes', t.flags.length ? t.flags.map((f) => FLAGS[f] ?? f).join('; ') : 'none')}
              </tbody>
            </table>
          </div>
          {t.legDetails.map((l) => (
            <section key={`${l.exchange}${l.symbol}`}>
              <h3 className="pad demo-leg">
                {l.side === 1 ? 'Long' : 'Short'} {l.symbol} on {exName(l.exchange)}{' '}
                <a
                  href={routeHash({
                    page: 'terminal',
                    exchange: l.exchange,
                    symbol: l.symbol,
                    interval: '5m',
                    focus: t.openedAt,
                  })}
                >
                  open in the terminal
                </a>
              </h3>
              <div className="table-wrap">
                <table className="table compact">
                  <thead>
                    <tr>
                      <th>Fill</th>
                      <th>Time</th>
                      <th className="num">Price ({l.quote})</th>
                      <th className="num">Value</th>
                      <th className="num">Fee</th>
                      <th className="num">Slippage</th>
                      <th>Source</th>
                    </tr>
                  </thead>
                  <tbody>
                    {l.fills.map((f) => (
                      <tr key={f.kind}>
                        <td>{f.kind}</td>
                        <td>{formatWhen(f.at)}</td>
                        <td className="num">{formatPrice(f.price)}</td>
                        <td className="num">{usd(f.notional)}</td>
                        <td className="num" title={`${(f.feeRate * 100).toFixed(4)} %, ${f.feeSource} rate`}>
                          {usd(f.fee)}
                          {f.feeSource === 'default' ? ' (assumed)' : ''}
                        </td>
                        <td className="num">
                          {f.slippagePct === null ? dash : `${f.slippagePct.toFixed(3)} %`}
                        </td>
                        <td>{f.source.replaceAll('_', ' ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="muted small pad">
                {l.leverage}x isolated, margin {usd(l.margin)}, liquidation near {formatPrice(l.liquidation)}.
                {l.funding.length > 0 &&
                  ` Funding: ${l.funding
                    .map((f) =>
                      f.status === 'done'
                        ? `${formatWhen(f.at)} at ${((f.rate ?? 0) * 100).toFixed(4)} % = ${signed(f.amount)}`
                        : `${formatWhen(f.at)} ${f.status === 'pending' ? 'not published yet' : 'unknown'}`,
                    )
                    .join('; ')}.`}
                {l.venues.length > 1 &&
                  ` Exchanges compared: ${l.venues
                    .map(
                      (x) =>
                        `${exName(x.exchange)} ${x.costPct === null ? (x.note ?? 'not usable') : `${x.costPct.toFixed(3)} %`}`,
                    )
                    .join(', ')}.`}
              </p>
            </section>
          ))}
          <h3 className="pad demo-leg">Controls</h3>
          {t.controls.length === 0 ? (
            <p className="muted small pad">
              {t.controlsNote ?? 'Computed after the calendar week closes (Monday, UTC).'}
            </p>
          ) : (
            <p className="small pad">
              {t.controls
                .map(
                  (c) =>
                    `${CONTROL_KINDS[c.kind] ?? c.kind}${c.count > 1 ? ` (${c.count})` : ''}: ${formatSignedPct(c.meanNetPct, 3)}`,
                )
                .join(' · ')}
              {t.controlsNote && <span className="muted"> · {t.controlsNote}</span>}
            </p>
          )}
          <h3 className="pad demo-leg">Signal at the decision</h3>
          {t.signal ? (
            <pre className="demo-signal">{JSON.stringify(t.signal, null, 2)}</pre>
          ) : (
            <p className="muted small pad">No signal: this strategy runs on the funding schedule.</p>
          )}
        </>
      )}
    </Drawer>
  );
}

/** Demo page (Stage 8): what is proven about each strategy variant on virtual accounts. */
export function DemoPage({
  route,
  onUnauthorized,
}: {
  route: Extract<Route, { page: 'demo' }>;
  onUnauthorized: () => void;
}) {
  const { data, error } = usePolling<SimOverviewDto>(api.simOverview, 15_000, onUnauthorized);
  const { variant, trade } = route;
  return (
    <main className="home perf">
      {error && !data && <section className="panel empty">Could not load: {error}</section>}
      {data && <OverviewPanel data={data} />}
      {variant ? (
        <a className="small demo-back" href={routeHash({ page: 'demo' })}>
          ← All variants
        </a>
      ) : (
        <section className="panel">
          <header className="panel-head">
            <h2>Variants</h2>
            <span className="muted small">main entry delay 30 s · in a fixed order, not by profit</span>
          </header>
          {data ? (
            <SortableTable
              label="Strategy variants"
              columns={COLUMNS}
              rows={data.variants}
              rowKey={(v) => v.id}
              onRowClick={(v) => navigate({ page: 'demo', variant: v.id })}
              empty="No variants yet: the simulator has not started."
            />
          ) : (
            !error && <div className="empty">Loading…</div>
          )}
        </section>
      )}
      {variant && (
        <VariantCard
          key={variant}
          id={variant}
          onUnauthorized={onUnauthorized}
          onOpenTrade={(id) => navigate({ page: 'demo', variant, trade: id })}
        />
      )}
      {variant && trade && (
        <TradeDrawer
          key={trade}
          id={trade}
          onUnauthorized={onUnauthorized}
          onClose={() => navigate({ page: 'demo', variant })}
        />
      )}
    </main>
  );
}
