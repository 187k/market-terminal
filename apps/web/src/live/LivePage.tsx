import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  SIM_DELAYS_SEC,
  type SimDelaySec,
  type SimLiveDto,
  type SimLiveEvent,
  type SimLivePosition,
  type SimLiveSource,
  type SimLiveStrategy,
} from '@mip/core/types';
import { formatCountdown, formatDuration, formatPrice } from '../format';
import { exName } from '../signalView';
import { dash, delayName, signed, tone, usd } from '../simLabels';
import { drawScene, strandTones, type Flow, type FlowDot, type FlowTone, type Point } from './flow';
import { levelBar, shareSlots } from './levels';
import { isPair } from './position';
import { lineTo, NewEvents, pulseOf, PulseLayer } from './pulses';
import { LiveSearch } from './LiveSearch';
import { LivePanel, type LiveDetails, type Selection } from './LivePanel';
import './live.css';

const HOUR = 3_600_000;
/** Below this width the scene becomes a list. Keep in step with live.css. */
const SCENE_MIN_WIDTH = 1180;
const CARD_HEIGHT = 66;
const CARD_MIN_WIDTH = 210;
const GAP = 8;
/** Far above a busy hour; only keeps a flood of signals from slowing the drawing down. */
const MAX_DOTS = 200;

const clock = (ts: number) =>
  new Date(ts).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

const shortName = (name: string) => name.replace(/ (Scanner|Detector|\(.*\))$/, '');

/** What the pointer or the keyboard focus is on; its whole chain is highlighted. */
type Hot = { strategies: ReadonlySet<string>; source: string | null; position: string | null } | null;

// --- Small pieces ---------------------------------------------------------------------------------

function Metric({
  label,
  value,
  note,
  cls,
}: {
  label: string;
  value: ReactNode;
  note?: ReactNode;
  cls?: string;
}) {
  return (
    <div className="live-metric">
      <dt>{label}</dt>
      <dd className={cls}>{value}</dd>
      {note && <dd className="live-note">{note}</dd>}
    </div>
  );
}

/** Signals of the last hour in 5-minute steps, the newest on the right. */
function HourBars({ events, now }: { events: readonly number[]; now: number }) {
  const bins = Array.from({ length: 12 }, () => 0);
  for (const at of events) {
    const i = 11 - Math.floor((now - at) / (HOUR / 12));
    if (i >= 0 && i < 12) bins[i]!++;
  }
  const max = Math.max(1, ...bins);
  return (
    <svg className="live-bars" viewBox="0 0 72 20" aria-hidden preserveAspectRatio="none">
      {bins.map((n, i) => {
        const h = n === 0 ? 1 : 3 + (n / max) * 17;
        return <rect key={i} x={i * 6} y={20 - h} width={3.4} height={h} className={n === 0 ? 'off' : ''} />;
      })}
    </svg>
  );
}

/** Account value of the last 24 h against the start; breaks where a price was missing. */
function Spark({ curve }: { curve: SimLiveStrategy['curve'] }) {
  const values = curve.flatMap((p) => (p.value === null ? [] : [p.value]));
  if (values.length < 2) return <span className="live-note live-spark-empty">no curve yet</span>;
  const lo = Math.min(0, ...values);
  const hi = Math.max(0, ...values);
  const y = (v: number) => (hi === lo ? 15 : 2 + ((hi - v) / (hi - lo)) * 26);
  const x = (i: number) => (i / (curve.length - 1)) * 92;
  let d = '';
  let pen = false;
  curve.forEach((p, i) => {
    if (p.value !== null) d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`;
    pen = p.value !== null;
  });
  const last = values.at(-1)!;
  return (
    <svg className={`live-spark ${tone(last)}`} viewBox="0 0 92 30" aria-hidden preserveAspectRatio="none">
      <line x1="0" x2="92" y1={y(0)} y2={y(0)} />
      <path d={d} />
    </svg>
  );
}

function SourceCard({ s, now, ...rest }: { s: SimLiveSource; now: number } & CardProps) {
  const schedule = s.id === 'funding-time';
  return (
    <Card {...rest} kind="source" label={`${s.name}: ${s.active ?? 'unknown number of'} active`}>
      <header>
        <span className="live-cap">{shortName(s.name)}</span>
      </header>
      <div className="live-source-row">
        <b className="live-big">{s.active ?? dash}</b>
        <HourBars events={s.events} now={now} />
      </div>
      <footer className="live-note">
        {schedule ? (
          s.nextSettlementAt === null ? (
            s.active === null ? (
              'not known at the moment'
            ) : (
              'no expensive funding'
            )
          ) : (
            <>coins · next in {formatCountdown(s.nextSettlementAt, now)}</>
          )
        ) : (
          <>active · {s.events.length} in 1 h</>
        )}
      </footer>
    </Card>
  );
}

function StrategyCard({
  s,
  expanded,
  onExpand,
  ...rest
}: { s: SimLiveStrategy; expanded: boolean; onExpand: () => void } & CardProps) {
  const stopped = s.variants.every((v) => !v.enabled);
  const passed = s.variants.filter((v) => v.verdict === 'passed');
  return (
    <Card {...rest} kind="strategy" label={`${s.id} ${s.name}: ${s.open} open`}>
      <header>
        <b className="live-id">{s.id}</b>
        <span className="live-name">{s.name}</span>
        {stopped && <span className="live-tag warn">stopped</span>}
        {s.variants.length > 1 && (
          <button
            type="button"
            className="live-expand"
            aria-expanded={expanded}
            aria-label={`${s.variants.length} variants of ${s.id}`}
            onClick={onExpand}
          >
            {s.variants.length} variants {expanded ? '▴' : '▾'}
          </button>
        )}
      </header>
      <div className="live-strategy-row">
        <dl>
          <div>
            <dt>Open</dt>
            <dd>
              {s.open} <span className={tone(s.openNet)}>{s.openNet === null ? '' : signed(s.openNet)}</span>
            </dd>
          </div>
          <div>
            <dt>Today</dt>
            <dd className={tone(s.netToday)}>{s.trades === 0 ? dash : signed(s.netToday)}</dd>
          </div>
          <div>
            <dt>Total</dt>
            <dd className={tone(s.net)}>{s.trades === 0 ? dash : signed(s.net)}</dd>
          </div>
        </dl>
        <Spark curve={s.curve} />
      </div>
      {expanded && (
        <table className="live-variants">
          <tbody>
            {s.variants.map((v) => (
              <tr key={v.id}>
                <th scope="row">{v.id}</th>
                <td>{v.hedged ? 'BTC hedge' : 'plain'}</td>
                <td>{v.open} open</td>
                <td>{v.trades} closed</td>
                <td className={tone(v.net)}>{v.trades === 0 ? dash : signed(v.net)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <footer className="live-note">
        {passed.length > 0 ? (
          <span className="pos">passed: {passed.map((v) => v.id).join(', ')}</span>
        ) : (
          'advantage not proven'
        )}{' '}
        · {s.trades} closed{s.failed > 0 && <span className="warn"> · {s.failed} failed</span>}
      </footer>
    </Card>
  );
}

function LevelBarView({ p }: { p: SimLivePosition }) {
  const b = levelBar(p);
  if (!b)
    return (
      <div className="live-levels live-note" title="No stop or target price: leaves by its own rules">
        leaves by rule
      </div>
    );
  const text = `stop ${p.stop === null ? 'none' : formatPrice(p.stop)}, entry ${formatPrice(p.entry)}, price ${p.price ? formatPrice(p.price.last) : 'unknown'}, target ${p.target === null ? 'none' : formatPrice(p.target)}`;
  const left = (v: number): CSSProperties => ({ left: `${v}%` });
  const good = b.price !== null && b.price >= b.entry;
  return (
    <div className="live-levels" role="img" aria-label={text} title={text}>
      {b.price !== null && (
        <i
          className={`live-move ${p.stale ? 'stale' : good ? 'pos' : 'neg'}`}
          style={{ left: `${Math.min(b.price, b.entry)}%`, width: `${Math.abs(b.price - b.entry)}%` }}
        />
      )}
      {b.stop !== null && <i className="live-mark live-stop" style={left(b.stop)} />}
      <i className="live-mark live-entry" style={left(b.entry)} />
      {b.target !== null && <i className="live-mark live-target" style={left(b.target)} />}
      {b.price !== null && (
        <i className={`live-price ${p.stale ? 'stale' : good ? 'pos' : 'neg'}`} style={left(b.price)} />
      )}
    </div>
  );
}

function PositionCard({ p, now, ...rest }: { p: SimLivePosition; now: number } & CardProps) {
  const first = p.legs[0]!;
  const pair = isPair(p);
  const side = pair ? 'pair' : first.side === 1 ? 'long' : 'short';
  const age = p.pnl ? now - p.pnl.at : null;
  return (
    <Card
      {...rest}
      kind={`position ${p.stale ? 'is-stale' : ''}`}
      label={`${p.asset} ${side}, ${p.variantId}`}
    >
      <header>
        <span className={`live-side live-side-${side}`} title={side}>
          {side === 'pair' ? '⇄' : side === 'long' ? '▲' : '▼'}
        </span>
        <b>{p.asset}</b>
        <span className="live-note live-venue">
          {pair
            ? `${exName(p.legs.find((l) => l.side === 1)!.exchange)} / ${exName(p.legs.find((l) => l.side === -1)!.exchange)}`
            : `${side} ${exName(first.exchange)}${p.legs.length > 1 ? ' + BTC' : ''}`}
        </span>
        <span className={`live-pnl ${p.stale ? 'muted' : tone(p.pnl?.net ?? null)}`}>
          {p.pnl ? signed(p.pnl.net) : 'no price'}
        </span>
      </header>
      <LevelBarView p={p} />
      <footer className="live-note">
        <span>{p.variantId}</span>
        {p.stale && age !== null && <span className="warn">price {formatDuration(age)} old</span>}
        <span>
          {p.expiresAt === null ? 'no time limit' : `closes in ${formatCountdown(p.expiresAt, now)}`}
        </span>
      </footer>
    </Card>
  );
}

interface CardProps {
  anchor: string;
  dimmed: boolean;
  selected?: boolean;
  onHot: (on: boolean) => void;
  onOpen: () => void;
}

/** A glass card. The whole surface opens its panel; buttons inside stay above that surface. */
function Card({
  kind,
  label,
  anchor,
  dimmed,
  selected,
  onHot,
  onOpen,
  children,
}: CardProps & { kind: string; label: string; children: ReactNode }) {
  return (
    <article
      className={`live-card live-${kind} ${dimmed ? 'is-dim' : ''} ${selected ? 'is-on' : ''}`}
      data-anchor={anchor}
      onPointerEnter={() => onHot(true)}
      onPointerLeave={() => onHot(false)}
      onFocus={() => onHot(true)}
      onBlur={() => onHot(false)}
    >
      <button type="button" className="live-hit" aria-label={label} onClick={onOpen} />
      {children}
    </article>
  );
}

// --- Feed -----------------------------------------------------------------------------------------

const KINDS: Record<SimLiveEvent['kind'], { label: string; icon: string }> = {
  signal: { label: 'signal', icon: '◇' },
  entry: { label: 'entry', icon: '→' },
  skip: { label: 'skipped', icon: '·' },
  exit: { label: 'exit', icon: '✓' },
  failed: { label: 'failed', icon: '!' },
};

function Feed({ data }: { data: SimLiveDto }) {
  const [kind, setKind] = useState<SimLiveEvent['kind'] | ''>('');
  const [strategy, setStrategy] = useState('');
  const source = data.strategies.find((s) => s.id === strategy)?.source;
  const rows = data.events.filter(
    (e) =>
      (kind === '' || e.kind === kind) &&
      (strategy === '' ||
        (e.variantId === null ? e.source === source : e.variantId.split('-')[0] === strategy)),
  );
  return (
    <section className="live-feed live-glass" aria-label="Events">
      <header>
        <h2 className="live-cap">Events</h2>
        <div className="live-chips" role="group" aria-label="Kind of event">
          {(['', 'signal', 'entry', 'skip', 'exit', 'failed'] as const).map((k) => (
            <button key={k} type="button" aria-pressed={k === kind} onClick={() => setKind(k)}>
              {k === '' ? 'all' : KINDS[k].label}
            </button>
          ))}
        </div>
        <select aria-label="Strategy" value={strategy} onChange={(e) => setStrategy(e.target.value)}>
          <option value="">every strategy</option>
          {data.strategies.map((s) => (
            <option key={s.id} value={s.id}>
              {s.id} {s.name}
            </option>
          ))}
        </select>
      </header>
      <ol>
        {rows.map((e) => (
          <li key={e.id} className={`live-event live-event-${e.kind}`}>
            <time>{clock(e.at)}</time>
            <b>{e.variantId ?? shortName(data.sources.find((s) => s.id === e.source)?.name ?? '')}</b>
            <span className="live-kind">
              <i aria-hidden>{KINDS[e.kind].icon}</i> {KINDS[e.kind].label}
            </span>
            <b>{e.asset}</b>
            <span className="live-event-text" title={e.text}>
              {e.text}
            </span>
            <span className={`live-pnl ${tone(e.net)}`}>{e.net === null ? '' : signed(e.net)}</span>
          </li>
        ))}
        {rows.length === 0 && <li className="live-note live-nothing">No such event among the last ones.</li>}
      </ol>
    </section>
  );
}

// --- Page -----------------------------------------------------------------------------------------

export interface LivePageProps {
  data: SimLiveDto;
  /** The moment the page shows: the clock when live, the time of the recording in the preview. */
  now: number;
  onDelay: (d: SimDelaySec) => void;
  details: LiveDetails;
  /** Shown in the top strip, e.g. that this is a recording. */
  notice?: ReactNode;
  /** Something is wrong with the data as a whole: no connection, simulator stopped. */
  alert?: string | null;
}

/** Live tab (Stage 8, phase 3B): what the strategies are doing right now on their virtual accounts. */
export function LivePage({ data, now, onDelay, details, notice, alert }: LivePageProps) {
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const pulseCanvas = useRef<HTMLCanvasElement>(null);
  const pulses = useRef<PulseLayer | null>(null);
  const news = useRef(new NewEvents());
  const list = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  /** How many position cards fit below and beside each other. */
  const [fit, setFit] = useState({ rows: 1, columns: 1 });
  const [hot, setHot] = useState<Hot>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [selection, setSelection] = useState<Selection | null>(null);
  const [searching, setSearching] = useState(false);
  const scene = size.width >= SCENE_MIN_WIDTH;

  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const measure = () => {
      setSize({ width: el.clientWidth, height: el.clientHeight });
      const box = list.current;
      if (!box) return;
      setFit({
        rows: Math.max(1, Math.floor((box.clientHeight + GAP) / (CARD_HEIGHT + GAP))),
        columns: Math.max(1, Math.floor((box.clientWidth + GAP) / (CARD_MIN_WIDTH + GAP))),
      });
    };
    measure();
    const o = new ResizeObserver(measure);
    o.observe(el);
    return () => o.disconnect();
  }, []);

  useEffect(() => {
    if (!selection) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setSelection(null);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [selection]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.code === 'KeyK') {
        e.preventDefault();
        setSearching((s) => !s);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!scene || !pulseCanvas.current) return;
    const layer = new PulseLayer(pulseCanvas.current);
    pulses.current = layer;
    return () => {
      layer.stop();
      pulses.current = null;
    };
  }, [scene]);

  // Positions in the order of their strategies; what does not fit is counted in a "+N more" card.
  const groups = useMemo(() => {
    const all = data.strategies.map((s) => ({
      strategy: s,
      positions: data.positions.filter((p) => p.strategyId === s.id),
    }));
    const counts = all.map((g) => g.positions.length);
    const shown = scene ? shareSlots(counts, Math.max(fit.rows * fit.columns, counts.length)) : counts;
    return all.map((g, i) => ({
      ...g,
      shown: g.positions.slice(0, shown[i]),
      hidden: g.positions.slice(shown[i]),
    }));
  }, [data, fit, scene]);

  // The lines: measured from the cards, drawn under them.
  useLayoutEffect(() => {
    const el = stage.current;
    if (!el || !canvas.current || !scene) return;
    const o = el.getBoundingClientRect();
    const box = (anchor: string) => el.querySelector(`[data-anchor="${anchor}"]`)?.getBoundingClientRect();
    const left = (anchor: string): Point | null => {
      const r = box(anchor);
      return r ? { x: r.left - o.left, y: r.top - o.top + r.height / 2 } : null;
    };
    const right = (anchor: string): Point | null => {
      const r = box(anchor);
      return r ? { x: r.right - o.left, y: r.top - o.top + r.height / 2 } : null;
    };
    const core = box('core');
    if (!core) return;
    const radius = Math.min(core.width * 0.29, core.height / 2);
    const center = { x: core.left - o.left + core.width / 2, y: core.top - o.top + core.height / 2 };
    const age = (at: number) => Math.max(0, Math.min(1, 1 - (data.ts - at) / HOUR));
    const flows = new Map<string, Flow>();
    const add = (name: string, from: Point | null, to: Point | null, f: Omit<Flow, 'from' | 'to'>) => {
      if (from && to) flows.set(name, { ...f, from, to });
    };
    for (const s of data.sources)
      add(lineTo.source(s.id), { x: center.x + radius * 0.98, y: center.y }, left(`source-${s.id}`), {
        events: s.events.length,
        tone: 'ice',
        dots: s.events.slice(-MAX_DOTS).map((at): FlowDot => ({ t: age(at), outcome: 'signal' })),
        dimmed: hot !== null && hot.source !== s.id,
      });
    for (const { strategy: s, shown, hidden } of groups) {
      add(lineTo.strategy(s.id), right(`source-${s.source}`), left(`strategy-${s.id}`), {
        events: s.decisions.length,
        tone: 'ice',
        strands: strandTones(s.decisions.map((d) => d.outcome)),
        dots: s.decisions.slice(-MAX_DOTS).map((d): FlowDot => ({ t: age(d.at), outcome: d.outcome })),
        dimmed: hot !== null && !hot.strategies.has(s.id),
      });
      const link = (name: string, anchor: string, toneOf: FlowTone, events: number, dimmed: boolean) => {
        const r = box(anchor);
        const grid = list.current?.getBoundingClientRect();
        if (!r || !grid) return;
        const flow = { events, tone: toneOf, dots: [], dimmed };
        const start = right(`strategy-${s.id}`);
        if (r.left - grid.left < 4) add(name, start, left(anchor), flow);
        // Not in the first column: a straight line would cross the card before it.
        else
          add(
            name,
            start,
            { x: grid.left - o.left, y: r.top - o.top - 4 },
            { ...flow, lane: { x: r.left - o.left + 16, y: r.top - o.top } },
          );
      };
      for (const p of shown)
        link(
          lineTo.position(p.id),
          `position-${p.id}`,
          p.stale || !p.pnl ? 'none' : p.pnl.net >= 0 ? 'pos' : 'neg',
          1,
          hot !== null && !(hot.position === null ? hot.strategies.has(s.id) : hot.position === p.id),
        );
      if (hidden.length > 0)
        link(lineTo.more(s.id), `more-${s.id}`, 'none', 1, hot !== null && !hot.strategies.has(s.id));
    }
    drawScene(canvas.current, size, [...flows.values()], { center, radius, exchanges: data.exchanges });
    pulses.current?.setLines(flows, size);
  }, [data, groups, hot, open, scene, size, selection]);

  // After the lines: a new position's line must be known before a pulse runs along it.
  useEffect(() => {
    const fresh = news.current.take(data);
    pulses.current?.emit(fresh.map(pulseOf).filter((p) => p !== null));
  }, [data]);

  const strategiesOf = (source: string) =>
    new Set(data.strategies.filter((s) => s.source === source).map((s) => s.id));
  const sourceOf = (strategy: string) => data.strategies.find((s) => s.id === strategy)?.source ?? null;
  const card = (kind: 'source' | 'strategy' | 'position', id: string, strategy: string | null) => ({
    anchor: `${kind}-${id}`,
    dimmed:
      hot !== null &&
      (kind === 'source'
        ? hot.source !== id
        : hot.position !== null && kind === 'position'
          ? hot.position !== id
          : !hot.strategies.has(strategy!)),
    selected: selection?.kind === kind && selection.id === id,
    onHot: (on: boolean) =>
      setHot(
        on
          ? {
              strategies: kind === 'source' ? strategiesOf(id) : new Set([strategy!]),
              source: kind === 'source' ? id : sourceOf(strategy!),
              position: kind === 'position' ? id : null,
            }
          : null,
      ),
    onOpen: () => setSelection({ kind, id }),
  });
  const t = data.totals;
  // One column as long as everything fits below each other: its lines reach the cards directly.
  const columns = Math.min(fit.columns, Math.max(1, Math.ceil(data.positions.length / fit.rows)));

  return (
    <main className={`live ${selection ? 'has-panel' : ''}`}>
      <section className="live-strip live-glass" aria-label="Summary">
        <dl>
          <Metric
            label="Open trades"
            value={t.open}
            note={t.openStale > 0 ? <span className="warn">{t.openStale} without a fresh price</span> : 'now'}
          />
          <Metric label="Open result" value={signed(t.openNet)} note="if closed now" cls={tone(t.openNet)} />
          <Metric
            label="Closed today"
            value={t.closedToday === 0 ? dash : signed(t.netToday)}
            note={`${t.closedToday} trades since 00:00 UTC`}
            cls={t.closedToday === 0 ? '' : tone(t.netToday)}
          />
          <Metric label="Entries 24 h" value={t.trades24h} note="all strategies" />
          <Metric label="Costs today" value={usd(t.costsToday)} note="fees and slippage" />
          <Metric
            label="Simulator"
            value={
              data.simulator.running === null ? 'unknown' : data.simulator.running ? 'running' : 'stopped'
            }
            note={
              data.simulator.lastSeenAt === null
                ? 'never seen'
                : `seen ${formatDuration(Math.max(0, now - data.simulator.lastSeenAt))} ago`
            }
            cls={data.simulator.running === null ? 'muted' : data.simulator.running ? 'pos' : 'neg'}
          />
        </dl>
        <div className="live-strip-side">
          <div className="live-strip-tags">
            {notice}
            <span
              className="live-virtual"
              title="Simulated trades at real order-book prices. Nothing is ever sent to an exchange."
            >
              Virtual money
            </span>
          </div>
          <div className="live-chips" role="group" aria-label="Entry delay">
            <button
              type="button"
              className="live-find"
              aria-keyshortcuts="Control+K Meta+K"
              onClick={() => setSearching(true)}
            >
              Search <kbd>Ctrl K</kbd>
            </button>
            {SIM_DELAYS_SEC.map((d) => (
              <button key={d} type="button" aria-pressed={d === data.delaySec} onClick={() => onDelay(d)}>
                {delayName(d)}
              </button>
            ))}
          </div>
          <span className="live-note">sum of independent virtual accounts, not a portfolio</span>
        </div>
        {alert && (
          <p className="live-alert" role="status">
            {alert}
          </p>
        )}
      </section>

      <div className="live-stage" ref={stage} data-scene={scene} data-dense={data.strategies.length > 6}>
        {scene && <canvas ref={canvas} aria-hidden />}
        {scene && <canvas ref={pulseCanvas} className="live-pulses" aria-hidden />}

        <section className="live-col live-core" aria-label="Market">
          <div className="live-sphere" data-anchor="core" aria-hidden />
          <h2 className="live-cap">
            Market · {data.exchanges.filter((e) => e.state === 'ok').length} of 8 exchanges live
          </h2>
          <ul className="live-exchanges">
            {data.exchanges.map((e) => (
              <li key={e.exchange} className={`is-${e.state}`} title={e.detail ?? undefined}>
                <i aria-hidden />
                <span>{exName(e.exchange)}</span>
                <span className="live-note">
                  {e.state === 'down' ? 'no data' : `${e.fresh}/${e.tracked}`}
                </span>
              </li>
            ))}
          </ul>
        </section>
        <section className="live-col live-sources" aria-label="Sources">
          <h2 className="live-cap live-col-head">Sources</h2>
          {data.sources.map((s) => (
            <SourceCard key={s.id} s={s} now={now} {...card('source', s.id, null)} />
          ))}
        </section>
        <section className="live-col live-strategies" aria-label="Strategies">
          <h2 className="live-cap live-col-head">Strategies</h2>
          {data.strategies.map((s) => (
            <StrategyCard
              key={s.id}
              s={s}
              expanded={open.has(s.id)}
              onExpand={() => {
                const next = new Set(open);
                if (!next.delete(s.id)) next.add(s.id);
                setOpen(next);
              }}
              {...card('strategy', s.id, s.id)}
            />
          ))}
        </section>
        <section className="live-col live-positions" aria-label="Open positions">
          <h2 className="live-cap live-col-head">Open positions</h2>
          <div
            className="live-position-grid"
            ref={list}
            style={scene ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 420px))` } : undefined}
          >
            {groups.flatMap((g) => [
              ...g.shown.map((p) => (
                <PositionCard key={p.id} p={p} now={now} {...card('position', p.id, p.strategyId)} />
              )),
              ...(g.hidden.length > 0
                ? [
                    <Card
                      key={`more-${g.strategy.id}`}
                      {...card('strategy', g.strategy.id, g.strategy.id)}
                      anchor={`more-${g.strategy.id}`}
                      kind="more"
                      label={`${g.hidden.length} more positions of ${g.strategy.id}`}
                    >
                      <b>+{g.hidden.length}</b>
                      <span className="live-note">more of {g.strategy.id}</span>
                    </Card>,
                  ]
                : []),
            ])}
            {data.positions.length === 0 && (
              <p className="live-note live-nothing">
                No open position. The next signal may be declined, too.
              </p>
            )}
          </div>
        </section>
      </div>

      <Feed data={data} />
      {searching && (
        <LiveSearch
          data={data}
          recentTrades={details.recentTrades}
          onSelect={setSelection}
          onClose={() => setSearching(false)}
        />
      )}
      {selection && (
        <LivePanel
          key={`${selection.kind}-${selection.id}`}
          selection={selection}
          data={data}
          now={now}
          details={details}
          onSelect={setSelection}
        />
      )}
    </main>
  );
}
