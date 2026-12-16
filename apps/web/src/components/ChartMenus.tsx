import { useEffect, useRef, useState, type ReactNode } from 'react';
import { VWAP_ANCHORS } from '@mip/analytics';
import { EMA_COLORS, PANEL_IDS, PANEL_LABELS, VWAP_COLOR, type ChartSettings } from '../chartSettings';

/** A toolbar button with a small settings panel under it; closes on outside click or Escape. */
function Menu({ label, title, children }: { label: ReactNode; title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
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
  return (
    <div className="chart-menu" ref={root}>
      <button
        type="button"
        className={`chip ${open ? 'chip-on' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={title}
        onClick={() => setOpen(!open)}
      >
        {label} <span className="muted">▾</span>
      </button>
      {open && (
        <div className="chart-menu-pop" role="dialog" aria-label={title}>
          {children}
        </div>
      )}
    </div>
  );
}

function Check({
  checked,
  onChange,
  children,
  swatch,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  children: ReactNode;
  swatch?: string;
}) {
  return (
    <label className="menu-check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {swatch && <span className="swatch" style={{ background: swatch }} aria-hidden />}
      {children}
    </label>
  );
}

function NumberInput({
  value,
  min,
  max,
  onChange,
  label,
  step = 1,
}: {
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
  label: string;
  step?: number;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return (
    <input
      className="menu-num"
      type="number"
      inputMode="numeric"
      aria-label={label}
      min={min}
      max={max}
      step={step}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        const n = Math.round(Number(e.target.value));
        if (e.target.value !== '' && Number.isFinite(n) && n >= min && n <= max) onChange(n);
      }}
    />
  );
}

/** Indicators drawn from the candles: EMA, VWAP, RSI, volume. */
export function IndicatorMenu({
  settings: s,
  onChange,
}: {
  settings: ChartSettings;
  onChange: (s: ChartSettings) => void;
}) {
  const on = s.ema.filter((e) => e.on).length + (s.vwap.on ? 1 : 0) + (s.rsi.on ? 1 : 0);
  return (
    <Menu label={`Indicators${on ? ` · ${on}` : ''}`} title="Indicators">
      <p className="menu-head">On the price</p>
      {s.ema.map((e, i) => (
        <div className="menu-row" key={i}>
          <Check
            swatch={EMA_COLORS[i]}
            checked={e.on}
            onChange={(v) => onChange({ ...s, ema: s.ema.map((x, j) => (j === i ? { ...x, on: v } : x)) })}
          >
            EMA
          </Check>
          <NumberInput
            label={`EMA ${i + 1} period`}
            value={e.period}
            min={1}
            max={500}
            onChange={(v) =>
              onChange({ ...s, ema: s.ema.map((x, j) => (j === i ? { ...x, period: v } : x)) })
            }
          />
        </div>
      ))}
      <div className="menu-row">
        <Check
          swatch={VWAP_COLOR}
          checked={s.vwap.on}
          onChange={(v) => onChange({ ...s, vwap: { ...s.vwap, on: v } })}
        >
          VWAP
        </Check>
        <select
          aria-label="VWAP restarts each"
          value={s.vwap.anchor}
          onChange={(e) =>
            onChange({ ...s, vwap: { ...s.vwap, anchor: e.target.value as ChartSettings['vwap']['anchor'] } })
          }
        >
          {VWAP_ANCHORS.map((a) => (
            <option key={a} value={a}>
              each {a} (UTC)
            </option>
          ))}
        </select>
      </div>
      <p className="menu-head">Below the price</p>
      <div className="menu-row">
        <Check checked={s.volume.on} onChange={(v) => onChange({ ...s, volume: { ...s.volume, on: v } })}>
          Volume
        </Check>
      </div>
      <div className="menu-row">
        <Check checked={s.volume.maOn} onChange={(v) => onChange({ ...s, volume: { ...s.volume, maOn: v } })}>
          Volume SMA
        </Check>
        <NumberInput
          label="Volume SMA period"
          value={s.volume.maPeriod}
          min={2}
          max={500}
          onChange={(v) => onChange({ ...s, volume: { ...s.volume, maPeriod: v } })}
        />
      </div>
      <div className="menu-row">
        <Check checked={s.rsi.on} onChange={(v) => onChange({ ...s, rsi: { ...s.rsi, on: v } })}>
          RSI (own pane)
        </Check>
        <NumberInput
          label="RSI period"
          value={s.rsi.period}
          min={2}
          max={100}
          onChange={(v) => onChange({ ...s, rsi: { ...s.rsi, period: v } })}
        />
      </div>
      <p className="menu-note">
        Computed in the browser from the exchange&apos;s candles with the formulas in{' '}
        <code>@mip/analytics</code> (EMA seeded with an SMA, RSI with Wilder&apos;s smoothing, VWAP of
        (H+L+C)/3).
      </p>
    </Menu>
  );
}

/** Data panels under the chart and the markers on it. */
export function PanelMenu({
  settings: s,
  onChange,
}: {
  settings: ChartSettings;
  onChange: (s: ChartSettings) => void;
}) {
  const on = PANEL_IDS.filter((p) => s.panels[p]).length;
  return (
    <Menu label={`Panels${on ? ` · ${on}` : ''}`} title="Data panels and markers">
      <p className="menu-head">Data</p>
      <div className="menu-row" role="radiogroup" aria-label="Data of">
        {(['exchange', 'all'] as const).map((scope) => (
          <label key={scope} className="menu-check">
            <input
              type="radio"
              name="chart-scope"
              checked={s.scope === scope}
              onChange={() => onChange({ ...s, scope })}
            />
            {scope === 'exchange' ? 'This exchange' : 'All exchanges'}
          </label>
        ))}
      </div>
      <p className="menu-head">Panels</p>
      {PANEL_IDS.map((p) => (
        <div className="menu-row" key={p}>
          <Check checked={s.panels[p]} onChange={(v) => onChange({ ...s, panels: { ...s.panels, [p]: v } })}>
            {PANEL_LABELS[p]}
          </Check>
        </div>
      ))}
      <p className="menu-head">Markers</p>
      <div className="menu-row">
        <label className="menu-check">
          Bot signals
          <select
            aria-label="Bot signals"
            value={s.signals}
            onChange={(e) => onChange({ ...s, signals: e.target.value as ChartSettings['signals'] })}
          >
            <option value="all">all</option>
            <option value="telegram">posted to Telegram</option>
            <option value="off">off</option>
          </select>
        </label>
      </div>
      <div className="menu-row">
        <Check
          checked={s.liquidations.on}
          onChange={(v) => onChange({ ...s, liquidations: { ...s.liquidations, on: v } })}
        >
          Liquidations from $
        </Check>
        <NumberInput
          label="Smallest liquidation total per candle, USD"
          value={s.liquidations.minUsd}
          min={0}
          max={1e10}
          step={1000}
          onChange={(v) => onChange({ ...s, liquidations: { ...s.liquidations, minUsd: v } })}
        />
      </div>
      <p className="menu-note">
        Stored by the platform: open interest and funding once a minute, CVD from every trade received,
        long/short every 5 minutes where the exchange publishes it. Times before the platform recorded are
        empty.
      </p>
    </Menu>
  );
}
