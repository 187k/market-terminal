import { useEffect, useRef, useState, type ReactNode } from 'react';
import type {
  SimLiveDto,
  SimLivePosition,
  SimLiveStrategy,
  SimTradeDto,
  SimVariantDetailDto,
} from '@mip/core/types';
import { EquityCurve } from '../components/EquityCurve';
import { formatCountdown, formatDuration, formatPrice, formatWhen } from '../format';
import { routeHash } from '../route';
import { marketName } from '../signalView';
import { PositionChart } from './PositionChart';
import { dash, EXITS, FLAGS, signed, tone, usd, VERDICT } from '../simLabels';

export type Selection = { kind: 'source' | 'strategy' | 'position'; id: string };

/** Where the panels get a variant's statistics and trades: the API, or the recording in the preview. */
export interface LiveDetails {
  variant(id: string, delaySec: number): Promise<SimVariantDetailDto | null>;
  trades(id: string, delaySec: number): Promise<SimTradeDto[]>;
  /** Latest trades of every variant, for the search. */
  recentTrades(delaySec: number): Promise<SimTradeDto[]>;
  /** Whether exchange candles can be loaded (not in the recorded preview). */
  charts: boolean;
}

function Facts({ rows }: { rows: [string, ReactNode, string?][] }) {
  return (
    <dl className="live-facts">
      {rows.map(([label, value, cls]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className={cls}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function StrategyPanel({ s, data, details }: { s: SimLiveStrategy; data: SimLiveDto; details: LiveDetails }) {
  const [id, setId] = useState(s.variants[0]!.id);
  const [detail, setDetail] = useState<SimVariantDetailDto | null>(null);
  const [trades, setTrades] = useState<SimTradeDto[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void Promise.all([details.variant(id, data.delaySec), details.trades(id, data.delaySec)]).then(
      ([v, t]) => {
        if (!current) return;
        setDetail(v);
        setTrades(t);
      },
    );
    return () => {
      current = false;
    };
    // Read again when a trade of this strategy opens or closes.
  }, [id, data.delaySec, details, s.trades, s.open]);
  const v = detail?.variant;
  const d = v?.delays.find((x) => x.delaySec === data.delaySec);
  const m = d?.summary;
  return (
    <>
      <div className="live-chips" role="group" aria-label="Variant">
        {s.variants.map((x) => (
          <button key={x.id} type="button" aria-pressed={x.id === id} onClick={() => setId(x.id)}>
            {x.id}
          </button>
        ))}
      </div>
      {!v || !d || !m ? (
        <p className="live-note">{problem ? `Could not load: ${problem}` : 'Loading…'}</p>
      ) : (
        <>
          <p className="live-headline">
            <b className={m.trades ? tone(m.net) : ''}>{m.trades ? signed(m.net) : dash}</b>
            <span>
              {m.trades} closed in {m.clusters} clusters · {d.open} open
              <br />
              <span className={VERDICT[v.verdict].tone}>{VERDICT[v.verdict].label}</span>
            </span>
          </p>
          <h3 className="live-cap">Rules</h3>
          <p>{v.hypothesis}</p>
          <ul>
            {v.description.map((x) => (
              <li key={x}>{x}</li>
            ))}
            {v.hedged && <li>With the opposite position in BTC, sized by the coin's beta over 7 days.</li>}
          </ul>
          <h3 className="live-cap">Closed result</h3>
          <EquityCurve
            curve={detail.curve}
            control={v.control.kind === 'carry' ? 'unselected carry' : 'random entries'}
          />
          <Facts
            rows={[
              ['Winning', m.winRate === null ? dash : `${Math.round(m.winRate * 100)} %`],
              ['Profit factor', m.profitFactor === null ? dash : m.profitFactor.toFixed(2)],
              ['Drawdown', `${m.drawdownPct.toFixed(2)} %`],
              ['Failed', d.failed, d.failed ? 'warn' : ''],
            ]}
          />
          {m.trades > 0 && (
            <>
              <h3 className="live-cap">What the result is made of</h3>
              <Facts
                rows={[
                  ['Price', signed(m.price), tone(m.price)],
                  ['Fees', usd(-m.fees)],
                  ['Slippage', usd(-m.slippage)],
                  ['Funding', signed(m.funding), tone(m.funding)],
                ]}
              />
            </>
          )}
          <h3 className="live-cap">Latest trades</h3>
          {trades.length === 0 ? (
            <p className="live-note">No trade yet.</p>
          ) : (
            <table className="live-table">
              <tbody>
                {trades.map((t) => (
                  <tr key={t.id}>
                    <td>{formatWhen(t.openedAt)}</td>
                    <th scope="row">{t.asset}</th>
                    <td>
                      {t.status === 'open'
                        ? 'open'
                        : t.status === 'failed'
                          ? 'failed'
                          : EXITS[t.exitReason ?? '']}
                    </td>
                    <td className={tone(t.net)}>{signed(t.net)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h3 className="live-cap">Most frequent reasons not to enter</h3>
          {detail.declined.length === 0 ? (
            <p className="live-note">Nothing skipped so far.</p>
          ) : (
            <ul>
              {detail.declined.slice(0, 4).map((x) => (
                <li key={`${x.reason}${x.detail}`}>
                  {x.count} × {x.detail || x.reason}
                </li>
              ))}
            </ul>
          )}
          <a href={routeHash({ page: 'demo', variant: v.id })}>All figures on the Demo page</a>
        </>
      )}
    </>
  );
}

function PositionPanel({ p, now, charts }: { p: SimLivePosition; now: number; charts: boolean }) {
  const first = p.legs[0]!;
  return (
    <>
      <p className="live-headline">
        <b className={p.stale ? 'muted' : tone(p.pnl?.net ?? null)}>
          {p.pnl ? signed(p.pnl.net) : 'no price'}
        </b>
        <span>
          result if closed now
          <br />
          {p.stale && p.pnl ? (
            <span className="warn">prices are {formatDuration(now - p.pnl.at)} old</span>
          ) : (
            <span className="muted">both fees and funding included</span>
          )}
        </span>
      </p>
      {charts && <PositionChart p={p} />}
      <h3 className="live-cap">Why it entered</h3>
      <p>{p.reason}</p>
      {p.pnl && (
        <>
          <h3 className="live-cap">What the result is made of</h3>
          <Facts
            rows={[
              ['Price', signed(p.pnl.gross), tone(p.pnl.gross)],
              ['Fees', usd(-p.pnl.fees)],
              ['Funding', signed(p.pnl.funding), tone(p.pnl.funding)],
            ]}
          />
        </>
      )}
      <h3 className="live-cap">Prices on {marketName(first)}</h3>
      <Facts
        rows={[
          ['Entry', formatPrice(p.entry)],
          ['Last', p.price ? formatPrice(p.price.last) : dash],
          ['Bid', p.price ? formatPrice(p.price.bid) : dash],
          ['Ask', p.price ? formatPrice(p.price.ask) : dash],
          ['Stop', p.stop === null ? 'none' : formatPrice(p.stop)],
          ['Target', p.target === null ? 'none' : formatPrice(p.target)],
        ]}
      />
      <h3 className="live-cap">Position</h3>
      <ul>
        {p.legs.map((l) => (
          <li key={`${l.exchange}${l.market}${l.symbol}`}>
            {l.side === 1 ? 'Long' : 'Short'} {l.symbol} on {marketName(l)}
            {/* The terminal shows perpetuals only. */}
            {l.market === 'perp' && (
              <>
                {' · '}
                <a
                  href={routeHash({
                    page: 'terminal',
                    exchange: l.exchange,
                    symbol: l.symbol,
                    interval: '5m',
                    focus: p.openedAt,
                  })}
                >
                  terminal
                </a>
              </>
            )}
          </li>
        ))}
      </ul>
      <Facts
        rows={[
          ['Opened', formatWhen(p.openedAt)],
          ['Held', formatDuration(now - p.openedAt)],
          ['Closes in', p.expiresAt === null ? 'no limit' : formatCountdown(p.expiresAt, now)],
        ]}
      />
      {p.flags.length > 0 && <p className="live-note">{p.flags.map((f) => FLAGS[f] ?? f).join('; ')}</p>}
    </>
  );
}

function SourcePanel({ id, data }: { id: string; data: SimLiveDto }) {
  const s = data.sources.find((x) => x.id === id)!;
  const strategies = data.strategies.filter((x) => x.source === id);
  const events = data.events.filter(
    (e) =>
      e.source === id ||
      (e.variantId !== null && strategies.some((x) => x.id === e.variantId!.split('-')[0])),
  );
  return (
    <>
      <p className="live-headline">
        <b>{s.active ?? dash}</b>
        <span>
          {id === 'funding-time'
            ? 'coins with expensive funding'
            : id === 'spot-carry'
              ? 'coins whose funding pays more than all costs at the best prices'
              : 'signals active now'}
          <br />
          <span className="muted">feeds {strategies.map((x) => `${x.id} ${x.name}`).join(', ')}</span>
        </span>
      </p>
      <h3 className="live-cap">Latest, and what the strategies did</h3>
      {events.length === 0 ? (
        <p className="live-note">Nothing among the last events.</p>
      ) : (
        <ul className="live-panel-events">
          {events.slice(0, 30).map((e) => (
            <li key={e.id}>
              <b>{e.asset}</b> {e.variantId === null ? 'signal' : `${e.variantId}: ${e.kind}`}{' '}
              <span className="live-note">
                {formatWhen(e.at)} · {e.text}
              </span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** Details of one card beside the scene. Not modal: the scene stays usable. Escape closes it. */
export function LivePanel({
  selection,
  data,
  now,
  details,
  onSelect,
}: {
  selection: Selection;
  data: SimLiveDto;
  now: number;
  details: LiveDetails;
  onSelect: (s: Selection | null) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    panel.current?.focus({ preventScroll: true });
    return () => previous?.focus?.({ preventScroll: true });
  }, []);
  const strategy = data.strategies.find((s) => s.id === selection.id);
  const position = data.positions.find((p) => p.id === selection.id);
  const source = data.sources.find((s) => s.id === selection.id);
  const title =
    selection.kind === 'strategy'
      ? strategy && `${strategy.id} · ${strategy.name}`
      : selection.kind === 'position'
        ? position && `${position.asset} · ${position.variantId}`
        : source?.name;
  return (
    <aside className="live-panel" tabIndex={-1} ref={panel} aria-label={title ?? 'Details'}>
      <header>
        <h2 className="live-cap">{title ?? 'Closed meanwhile'}</h2>
        <button type="button" aria-label="Close" onClick={() => onSelect(null)}>
          ✕
        </button>
      </header>
      <div className="live-panel-body">
        {selection.kind === 'strategy' && strategy && (
          <StrategyPanel s={strategy} data={data} details={details} />
        )}
        {selection.kind === 'position' &&
          (position ? (
            <PositionPanel p={position} now={now} charts={details.charts} />
          ) : (
            <p className="live-note">This position has been closed. The feed below shows its result.</p>
          ))}
        {selection.kind === 'source' && source && <SourcePanel id={source.id} data={data} />}
      </div>
    </aside>
  );
}
