import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  EXCHANGE_NAMES,
  type ExchangeId,
  type LiquidationHistoryResponse,
  type LiquidationLevelsResponse,
} from '@mip/core/types';
import { formatPrice, formatUsdCompact } from '../format';
import { useSize } from './Heatmap';

/**
 * Charts of the Liquidations page, drawn by hand (SVG, and canvas for the heatmap's many cells).
 * Colours: shorts liquidated = --pos (above the zero line), longs liquidated = --neg (below);
 * exchanges keep one fixed hue each; the heatmap uses a perceptual dark-to-yellow ramp.
 */

/** Fixed hue per exchange (validated categorical palette, dark steps); never reassigned by filters. */
export const EXCHANGE_COLORS: Readonly<Record<ExchangeId, string>> = {
  bybit: '#3987e5',
  binance: '#d95926',
  mexc: '#199e70',
  hyperliquid: '#c98500',
  bitget: '#d55181',
  bingx: '#0ca30c',
  gate: '#9085e9',
  okx: '#c9c9c9',
};
const POS = '#16c784';
const NEG = '#ea3943';
const GRID = '#232a35';
const MUTED = '#848e9c';
const TEXT = '#d1d4dc';
const PANEL = '#12161c';

/** 1, 2 or 5 × 10^k step giving about `target` ticks over `span`. */
function niceStep(span: number, target: number): number {
  const raw = span / Math.max(1, target);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return (n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10) * mag;
}

function ticks(min: number, max: number, target: number): number[] {
  if (!(max > min)) return [min];
  const step = niceStep(max - min, target);
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step)
    out.push(Number(v.toPrecision(12)));
  return out;
}

/** Axis time labels: clock time for short ranges, day and time otherwise (local time). */
export function timeLabel(ts: number, spanMs: number): string {
  const d = new Date(ts);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  if (spanMs <= 26 * 3_600_000) return hm;
  const day = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return spanMs > 8 * 86_400_000 ? day : `${day} ${hm}`;
}

function Tooltip({ x, y, width, children }: { x: number; y: number; width: number; children: ReactNode }) {
  // Keep the box inside the chart: flip to the left of the pointer near the right edge.
  const left = x > width - 230 ? Math.max(0, x - 220) : x + 14;
  return (
    <div className="liq-tip" style={{ left, top: Math.max(0, y - 10) }} role="status">
      {children}
    </div>
  );
}

// ------------------------------------------------------------------ reported liquidations over time

/** Diverging bars: shorts liquidated above the zero line, longs below, one shared scale. */
export function HistoryChart({
  data,
  height = 240,
}: {
  data: LiquidationHistoryResponse | null;
  height?: number;
}) {
  const [ref, size] = useSize<HTMLDivElement>();
  const [hover, setHover] = useState<{ i: number; x: number; y: number } | null>(null);
  const buckets = data?.buckets ?? [];
  const width = Math.max(0, size.w);
  const pad = { l: 58, r: 8, t: 10, b: 22 };
  const plotW = Math.max(0, width - pad.l - pad.r);
  const plotH = height - pad.t - pad.b;
  const max = Math.max(1, ...buckets.map((b) => Math.max(b.long, b.short)));
  const y = (v: number) => pad.t + plotH / 2 - (v / max) * (plotH / 2);
  const slot = buckets.length > 0 ? plotW / buckets.length : 0;
  const gap = slot > 6 ? 2 : slot > 3 ? 1 : 0;
  const now = Date.now();
  const span = data ? buckets.length * data.bucketMs : 0;
  const labelEvery = Math.max(1, Math.ceil(buckets.length / Math.max(1, Math.floor(plotW / 90))));
  const yTicks = ticks(0, max, 2).filter((t) => t > 0);
  const h = hover ? buckets[hover.i] : undefined;

  return (
    <div className="liq-chart" ref={ref} style={{ height }} onMouseLeave={() => setHover(null)}>
      {width > 0 && data && (
        <svg
          width={width}
          height={height}
          role="img"
          aria-label="Liquidations over time, shorts above and longs below the zero line"
        >
          <defs>
            <pattern
              id="liq-hatch"
              width="6"
              height="6"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <line x1="0" y1="0" x2="0" y2="6" stroke={MUTED} strokeOpacity="0.35" strokeWidth="2" />
            </pattern>
          </defs>
          {yTicks
            .flatMap((t) => [t, -t])
            .map((t) => (
              <g key={t}>
                <line x1={pad.l} x2={width - pad.r} y1={y(t)} y2={y(t)} stroke={GRID} strokeWidth="1" />
                <text x={pad.l - 6} y={y(t) + 4} textAnchor="end" fill={MUTED} fontSize="11">
                  {formatUsdCompact(Math.abs(t))}
                </text>
              </g>
            ))}
          {buckets.map((b, i) => {
            const x = pad.l + i * slot;
            const done = b.ts + data.bucketMs <= now;
            return (
              <g key={b.ts}>
                {b.coverage < 0.5 && (done || b.coverage === 0) && (
                  <rect x={x} y={pad.t} width={Math.max(1, slot)} height={plotH} fill="url(#liq-hatch)" />
                )}
                {b.short > 0 && (
                  <rect
                    x={x + gap / 2}
                    y={y(b.short)}
                    width={Math.max(1, slot - gap)}
                    height={Math.max(1, y(0) - y(b.short))}
                    rx={1.5}
                    fill={POS}
                  />
                )}
                {b.long > 0 && (
                  <rect
                    x={x + gap / 2}
                    y={y(0)}
                    width={Math.max(1, slot - gap)}
                    height={Math.max(1, y(-b.long) - y(0))}
                    rx={1.5}
                    fill={NEG}
                  />
                )}
                {i % labelEvery === 0 && (
                  <text x={x + slot / 2} y={height - 6} textAnchor="middle" fill={MUTED} fontSize="11">
                    {timeLabel(b.ts, span)}
                  </text>
                )}
                <rect
                  x={x}
                  y={pad.t}
                  width={Math.max(1, slot)}
                  height={plotH}
                  fill="transparent"
                  onMouseMove={(e) => {
                    const box = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
                    setHover({ i, x: e.clientX - box.left, y: e.clientY - box.top });
                  }}
                />
              </g>
            );
          })}
          <line x1={pad.l} x2={width - pad.r} y1={y(0)} y2={y(0)} stroke={MUTED} strokeWidth="1" />
          {hover && (
            <rect
              x={pad.l + hover.i * slot}
              y={pad.t}
              width={Math.max(1, slot)}
              height={plotH}
              fill="#fff"
              fillOpacity="0.06"
              pointerEvents="none"
            />
          )}
        </svg>
      )}
      {hover && h && data && (
        <Tooltip x={hover.x} y={hover.y} width={width}>
          <div className="liq-tip-title">
            {new Date(h.ts).toLocaleString([], {
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
              hour12: false,
            })}
            {' – '}
            {new Date(h.ts + data.bucketMs).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
              hour12: false,
            })}
          </div>
          {h.coverage === 0 ? (
            <div className="warn">Not recorded: totals unknown</div>
          ) : (
            <>
              <div>
                <span className="sw" style={{ background: POS }} /> Shorts liquidated{' '}
                <b>{formatUsdCompact(h.short)}</b>
              </div>
              <div>
                <span className="sw" style={{ background: NEG }} /> Longs liquidated{' '}
                <b>{formatUsdCompact(h.long)}</b>
              </div>
              <div className="muted">
                {h.count} liquidation{h.count === 1 ? '' : 's'} · recorded {Math.round(h.coverage * 100)} % of
                the time
              </div>
            </>
          )}
        </Tooltip>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ estimated heatmap

/** Heat ramp from the panel colour to bright yellow (perceptual, viridis-like stops). */
const HEAT_STOPS: [number, [number, number, number]][] = [
  [0, [0x12, 0x16, 0x1c]],
  [0.12, [0x3b, 0x1f, 0x63]],
  [0.35, [0x3b, 0x52, 0x8b]],
  [0.58, [0x21, 0x91, 0x8c]],
  [0.8, [0x5e, 0xc9, 0x62]],
  [1, [0xfd, 0xe7, 0x25]],
];
/** Square-root scale so smaller clusters stay visible next to the largest. */
const HEAT_LUT: Uint8ClampedArray = (() => {
  const lut = new Uint8ClampedArray(256 * 3);
  for (let v = 0; v < 256; v++) {
    const t = Math.sqrt(v / 255);
    let i = 0;
    while (i < HEAT_STOPS.length - 2 && t > HEAT_STOPS[i + 1]![0]) i++;
    const [t0, c0] = HEAT_STOPS[i]!;
    const [t1, c1] = HEAT_STOPS[i + 1]!;
    const k = (t - t0) / (t1 - t0);
    for (let ch = 0; ch < 3; ch++) lut[v * 3 + ch] = c0[ch]! + (c1[ch]! - c0[ch]!) * k;
  }
  return lut;
})();
export const HEAT_GRADIENT = `linear-gradient(to right, ${HEAT_STOPS.map(([t, c]) => `rgb(${c.join(' ')}) ${Math.round(t * t * 100)}%`).join(', ')})`;

function decodeCells(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Sum of the exchanges' level arrays per bucket. */
export function levelTotals(data: LiquidationLevelsResponse): { long: number[]; short: number[] } {
  const long = new Array<number>(data.buckets).fill(0);
  const short = new Array<number>(data.buckets).fill(0);
  for (const e of data.exchanges)
    for (let b = 0; b < data.buckets; b++) {
      long[b]! += e.long[b] ?? 0;
      short[b]! += e.short[b] ?? 0;
    }
  return { long, short };
}

/**
 * Heatmap of estimated open liquidation value by time (x) and price (y), with the reference
 * price line, a price axis, and on the right the current estimated levels as horizontal bars.
 */
export function LiquidationHeatmap({
  data,
  height = 460,
}: {
  data: LiquidationLevelsResponse;
  height?: number;
}) {
  const [ref, size] = useSize<HTMLDivElement>();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const cells = useMemo(() => decodeCells(data.heatmap.cells), [data.heatmap.cells]);
  const totals = useMemo(() => levelTotals(data), [data]);
  const width = size.w;
  const narrow = width < 640;
  const profileW = narrow ? 64 : 130;
  const axisW = narrow ? 58 : 72;
  const xAxisH = 22;
  const heatW = Math.max(0, width - profileW - axisW);
  const plotH = height - xAxisH;
  const cols = data.heatmap.columns.length;
  const B = data.buckets;
  const pMin = data.priceMin;
  const pMax = data.priceMin + data.priceStep * B;
  const yOf = (p: number) => plotH - ((p - pMin) / (pMax - pMin)) * plotH;
  const span = cols * data.heatmap.columnMs;

  useEffect(() => {
    const c = canvas.current;
    if (!c || width <= 0 || cols === 0 || B === 0) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(width * dpr);
    c.height = Math.round(height * dpr);
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    // Cells at one pixel each, then scaled up without smoothing.
    const off = document.createElement('canvas');
    off.width = cols;
    off.height = B;
    const octx = off.getContext('2d')!;
    const img = octx.createImageData(cols, B);
    for (let col = 0; col < cols; col++) {
      const seen = data.heatmap.observed[col];
      for (let b = 0; b < B; b++) {
        const v = cells[col * B + b] ?? 0;
        const p = ((B - 1 - b) * cols + col) * 4;
        // Nothing was observed in this column: show it as such, never as levels.
        if (!seen) {
          img.data[p] = 0x23;
          img.data[p + 1] = 0x2a;
          img.data[p + 2] = 0x35;
        } else {
          img.data[p] = HEAT_LUT[v * 3]!;
          img.data[p + 1] = HEAT_LUT[v * 3 + 1]!;
          img.data[p + 2] = HEAT_LUT[v * 3 + 2]!;
        }
        img.data[p + 3] = 255;
      }
    }
    octx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, 0, 0, heatW, plotH);

    // Columns without any snapshot: hatched, so they never read as "no levels".
    ctx.strokeStyle = 'rgba(132,142,156,0.25)';
    ctx.lineWidth = 1;
    const colW = heatW / cols;
    for (let col = 0; col < cols; col++) {
      if (data.heatmap.observed[col]) continue;
      ctx.save();
      ctx.beginPath();
      ctx.rect(col * colW, 0, Math.ceil(colW), plotH);
      ctx.clip();
      for (let k = -plotH; k < colW + plotH; k += 6) {
        ctx.beginPath();
        ctx.moveTo(col * colW + k, 0);
        ctx.lineTo(col * colW + k + plotH, plotH);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Reference price line.
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let drawing = false;
    data.price.forEach((p, col) => {
      if (p === null) {
        drawing = false;
        return;
      }
      const x = (col + 0.5) * colW;
      if (drawing) ctx.lineTo(x, yOf(p));
      else ctx.moveTo(x, yOf(p));
      drawing = true;
    });
    ctx.stroke();

    // Price axis.
    ctx.fillStyle = MUTED;
    ctx.font = '11px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    for (const t of ticks(pMin, pMax, Math.max(3, Math.floor(plotH / 48)))) {
      const yy = yOf(t);
      if (yy < 6 || yy > plotH - 6) continue;
      ctx.fillStyle = GRID;
      ctx.fillRect(heatW, yy, 4, 1);
      ctx.fillStyle = MUTED;
      ctx.fillText(formatPrice(t), heatW + 7, yy);
    }

    // Current levels (sum of exchanges) on the right; longs below the price, shorts above.
    const cp = data.currentPrice;
    const px = heatW + axisW;
    const maxLevel = Math.max(1, ...totals.long, ...totals.short);
    const rowH = plotH / B;
    for (let b = 0; b < B; b++) {
      const v = totals.long[b]! + totals.short[b]!;
      if (v <= 0) continue;
      const len = (v / maxLevel) * (profileW - 6);
      ctx.fillStyle = totals.short[b]! >= totals.long[b]! ? POS : NEG;
      ctx.fillRect(
        px,
        plotH - (b + 1) * rowH + (rowH > 3 ? 0.5 : 0),
        Math.max(1, len),
        Math.max(1, rowH - (rowH > 3 ? 1 : 0)),
      );
    }
    ctx.fillStyle = GRID;
    ctx.fillRect(px - 1, 0, 1, plotH);

    // Current price across the profile, labelled on the axis.
    if (cp !== null) {
      const yy = yOf(cp);
      ctx.fillStyle = TEXT;
      ctx.fillRect(px, yy, profileW, 1);
      const label = formatPrice(cp);
      const w = ctx.measureText(label).width + 8;
      ctx.fillStyle = TEXT;
      ctx.fillRect(heatW + 2, yy - 8, Math.min(axisW - 4, w), 16);
      ctx.fillStyle = PANEL;
      ctx.fillText(label, heatW + 6, yy);
    }

    // Time axis.
    ctx.fillStyle = MUTED;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'center';
    const every = Math.max(1, Math.ceil(cols / Math.max(1, Math.floor(heatW / 90))));
    for (let col = 0; col < cols; col += every) {
      const x = col * colW;
      if (x < 20 || x > heatW - 20) continue;
      ctx.fillText(timeLabel(data.heatmap.columns[col]!, span), x, height - 6);
    }
    ctx.textAlign = 'start';
  }, [data, cells, totals, width, height, heatW, plotH, profileW, axisW, cols, B, pMin, pMax, span]);

  // Tooltip content for the pointer position.
  let tip: ReactNode = null;
  if (hover && cols > 0 && B > 0) {
    const b = Math.min(B - 1, Math.max(0, Math.floor(((plotH - hover.y) / plotH) * B)));
    const lo = pMin + b * data.priceStep;
    const hi = lo + data.priceStep;
    if (hover.x < heatW) {
      const col = Math.min(cols - 1, Math.max(0, Math.floor((hover.x / heatW) * cols)));
      const v = cells[col * B + b] ?? 0;
      const start = data.heatmap.columns[col]!;
      tip = (
        <>
          <div className="liq-tip-title">
            {new Date(start).toLocaleString([], {
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
              hour12: false,
            })}
          </div>
          <div>
            Price {formatPrice(lo)} – {formatPrice(hi)}
          </div>
          {data.heatmap.observed[col] ? (
            <div>
              Estimated open liquidations{' '}
              <b>
                {v === 0
                  ? 'none'
                  : v >= 255
                    ? `≥ ${formatUsdCompact(data.heatmap.cellMax)}`
                    : `≈ ${formatUsdCompact((v / 255) * data.heatmap.cellMax)}`}
              </b>
            </div>
          ) : (
            <div className="warn">No snapshots in this period</div>
          )}
          {data.price[col] != null && (
            <div className="muted">Reference price {formatPrice(data.price[col]!)}</div>
          )}
        </>
      );
    } else if (hover.x >= heatW + axisW) {
      const long = totals.long[b]!;
      const short = totals.short[b]!;
      tip = (
        <>
          <div className="liq-tip-title">
            Now, price {formatPrice(lo)} – {formatPrice(hi)}
          </div>
          {short > 0 && (
            <div>
              <span className="sw" style={{ background: POS }} /> Shorts liquidated here{' '}
              <b>{formatUsdCompact(short)}</b>
            </div>
          )}
          {long > 0 && (
            <div>
              <span className="sw" style={{ background: NEG }} /> Longs liquidated here{' '}
              <b>{formatUsdCompact(long)}</b>
            </div>
          )}
          {short === 0 && long === 0 && <div className="muted">No estimated levels</div>}
        </>
      );
    }
  }

  return (
    <div
      className="liq-chart"
      ref={ref}
      style={{ height }}
      onMouseMove={(e) => {
        const box = e.currentTarget.getBoundingClientRect();
        const y = e.clientY - box.top;
        setHover(y < plotH ? { x: e.clientX - box.left, y } : null);
      }}
      onMouseLeave={() => setHover(null)}
    >
      <canvas
        ref={canvas}
        style={{ width, height, display: 'block' }}
        role="img"
        aria-label={`Estimated liquidation heatmap for ${data.asset}: time across, price up; brighter = more estimated liquidations`}
      />
      {tip && hover && (
        <Tooltip x={hover.x} y={hover.y} width={width}>
          {tip}
        </Tooltip>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ estimated level map

interface MapBucket {
  i: number;
  lo: number;
  values: { exchange: ExchangeId; value: number }[];
  total: number;
  long: number;
  short: number;
}

/**
 * Level map: estimated liquidation value per price bucket around the current price, stacked by
 * exchange, and below it the cumulative value from the current price outwards (separate chart,
 * own scale).
 */
export function LevelMap({
  data,
  zoomPct,
  height = 300,
}: {
  data: LiquidationLevelsResponse;
  zoomPct: number | null;
  height?: number;
}) {
  const [ref, size] = useSize<HTMLDivElement>();
  const [hover, setHover] = useState<{ i: number; x: number; y: number } | null>(null);
  const cp = data.currentPrice;
  const buckets: MapBucket[] = useMemo(() => {
    if (cp === null) return [];
    const lo = zoomPct === null ? -Infinity : cp * (1 - zoomPct / 100);
    const hi = zoomPct === null ? Infinity : cp * (1 + zoomPct / 100);
    const out: MapBucket[] = [];
    for (let i = 0; i < data.buckets; i++) {
      const pLo = data.priceMin + i * data.priceStep;
      if (pLo + data.priceStep < lo || pLo > hi) continue;
      const values = data.exchanges.map((e) => ({
        exchange: e.exchange,
        value: (e.long[i] ?? 0) + (e.short[i] ?? 0),
      }));
      const long = data.exchanges.reduce((s, e) => s + (e.long[i] ?? 0), 0);
      const short = data.exchanges.reduce((s, e) => s + (e.short[i] ?? 0), 0);
      out.push({ i, lo: pLo, values, total: long + short, long, short });
    }
    return out;
  }, [data, cp, zoomPct]);

  // Cumulative from the current price outwards: longs leftwards (price falling), shorts rightwards.
  const cumulative = useMemo(() => {
    const c = new Array<number>(buckets.length).fill(0);
    if (cp === null) return c;
    const mid = buckets.findIndex((b) => b.lo + data.priceStep > cp);
    let run = 0;
    for (let k = (mid < 0 ? buckets.length : mid) - 1; k >= 0; k--) c[k] = run += buckets[k]!.long;
    run = 0;
    for (let k = Math.max(0, mid); k < buckets.length; k++) c[k] = run += buckets[k]!.short;
    return c;
  }, [buckets, cp, data.priceStep]);

  const width = size.w;
  const pad = { l: 58, r: 8, t: 10, b: 22 };
  const cumH = Math.round(height * 0.45);
  const plotW = Math.max(0, width - pad.l - pad.r);
  const barH = height - pad.t - pad.b;
  const max = Math.max(1, ...buckets.map((b) => b.total));
  const cmax = Math.max(1, ...cumulative);
  const slot = buckets.length > 0 ? plotW / buckets.length : 0;
  const gap = slot > 5 ? 1 : 0;
  const xOfPrice = (p: number) =>
    buckets.length === 0 ? 0 : pad.l + ((p - buckets[0]!.lo) / (data.priceStep * buckets.length)) * plotW;
  const yBar = (v: number) => pad.t + barH - (v / max) * barH;
  const cumPlot = cumH - pad.t - pad.b;
  const yCum = (v: number) => pad.t + cumPlot - (v / cmax) * cumPlot;
  const priceTicks =
    buckets.length > 0
      ? ticks(buckets[0]!.lo, buckets.at(-1)!.lo + data.priceStep, Math.max(3, Math.floor(plotW / 100)))
      : [];
  const order = data.exchanges.map((e) => e.exchange);
  const h = hover ? buckets[hover.i] : undefined;
  const onMove = (i: number) => (e: React.MouseEvent<SVGRectElement>) => {
    const box = ref.current!.getBoundingClientRect();
    setHover({ i, x: e.clientX - box.left, y: e.clientY - box.top });
  };

  const xAxis = (chartH: number) =>
    priceTicks.map((t) => (
      <text key={t} x={xOfPrice(t)} y={chartH - 6} textAnchor="middle" fill={MUTED} fontSize="11">
        {formatPrice(t)}
      </text>
    ));
  const priceLine = (chartH: number) =>
    cp !== null && buckets.length > 0 ? (
      <line
        x1={xOfPrice(cp)}
        x2={xOfPrice(cp)}
        y1={pad.t}
        y2={chartH - pad.b}
        stroke={TEXT}
        strokeWidth="1"
      />
    ) : null;

  return (
    <div className="liq-chart" ref={ref} onMouseLeave={() => setHover(null)}>
      {width > 0 && buckets.length > 0 && (
        <>
          <svg
            width={width}
            height={height}
            role="img"
            aria-label={`Estimated liquidation levels for ${data.asset} by price, stacked by exchange`}
          >
            {ticks(0, max, 3)
              .filter((t) => t > 0)
              .map((t) => (
                <g key={t}>
                  <line x1={pad.l} x2={width - pad.r} y1={yBar(t)} y2={yBar(t)} stroke={GRID} />
                  <text x={pad.l - 6} y={yBar(t) + 4} textAnchor="end" fill={MUTED} fontSize="11">
                    {formatUsdCompact(t)}
                  </text>
                </g>
              ))}
            {buckets.map((b, k) => {
              let acc = 0;
              return (
                <g key={b.i}>
                  {order.map((ex) => {
                    const v = b.values.find((x) => x.exchange === ex)?.value ?? 0;
                    if (v <= 0) return null;
                    const y0 = yBar(acc);
                    acc += v;
                    const y1 = yBar(acc);
                    return (
                      <rect
                        key={ex}
                        x={pad.l + k * slot + gap / 2}
                        y={y1}
                        width={Math.max(1, slot - gap)}
                        height={Math.max(0.5, y0 - y1)}
                        fill={EXCHANGE_COLORS[ex]}
                      />
                    );
                  })}
                  <rect
                    x={pad.l + k * slot}
                    y={pad.t}
                    width={Math.max(1, slot)}
                    height={barH}
                    fill="transparent"
                    onMouseMove={onMove(k)}
                  />
                </g>
              );
            })}
            <line x1={pad.l} x2={width - pad.r} y1={yBar(0)} y2={yBar(0)} stroke={MUTED} />
            {priceLine(height)}
            {xAxis(height)}
            {hover && (
              <rect
                x={pad.l + hover.i * slot}
                y={pad.t}
                width={Math.max(1, slot)}
                height={barH}
                fill="#fff"
                fillOpacity="0.08"
                pointerEvents="none"
              />
            )}
          </svg>
          <div className="liq-subtitle muted small">
            Cumulative from the current price: longs liquidated as the price falls (left), shorts as it rises
            (right)
          </div>
          <svg
            width={width}
            height={cumH}
            role="img"
            aria-label="Cumulative estimated liquidations from the current price outwards"
          >
            {ticks(0, cmax, 2)
              .filter((t) => t > 0)
              .map((t) => (
                <g key={t}>
                  <line x1={pad.l} x2={width - pad.r} y1={yCum(t)} y2={yCum(t)} stroke={GRID} />
                  <text x={pad.l - 6} y={yCum(t) + 4} textAnchor="end" fill={MUTED} fontSize="11">
                    {formatUsdCompact(t)}
                  </text>
                </g>
              ))}
            {(['long', 'short'] as const).map((side) => {
              const pts = buckets
                .map((b, k) => ({ k, b, v: cumulative[k]! }))
                .filter(({ b }) =>
                  cp === null
                    ? false
                    : side === 'long'
                      ? b.lo + data.priceStep <= cp
                      : b.lo + data.priceStep > cp,
                );
              if (pts.length === 0) return null;
              const path = pts
                .map(({ k, v }, n) => `${n === 0 ? 'M' : 'L'}${pad.l + (k + 0.5) * slot},${yCum(v)}`)
                .join(' ');
              const first = pts[0]!;
              const last = pts.at(-1)!;
              const area = `${path} L${pad.l + (last.k + 0.5) * slot},${yCum(0)} L${pad.l + (first.k + 0.5) * slot},${yCum(0)} Z`;
              const c = side === 'long' ? NEG : POS;
              return (
                <g key={side}>
                  <path d={area} fill={c} fillOpacity="0.15" />
                  <path d={path} fill="none" stroke={c} strokeWidth="2" />
                </g>
              );
            })}
            <line x1={pad.l} x2={width - pad.r} y1={yCum(0)} y2={yCum(0)} stroke={MUTED} />
            {priceLine(cumH)}
            {xAxis(cumH)}
            {buckets.map((b, k) => (
              <rect
                key={b.i}
                x={pad.l + k * slot}
                y={pad.t}
                width={Math.max(1, slot)}
                height={cumPlot}
                fill="transparent"
                onMouseMove={onMove(k)}
              />
            ))}
            {hover && (
              <line
                x1={pad.l + (hover.i + 0.5) * slot}
                x2={pad.l + (hover.i + 0.5) * slot}
                y1={pad.t}
                y2={pad.t + cumPlot}
                stroke="#fff"
                strokeOpacity="0.3"
                pointerEvents="none"
              />
            )}
          </svg>
        </>
      )}
      {hover && h && (
        <Tooltip x={hover.x} y={hover.y} width={width}>
          <div className="liq-tip-title">
            Price {formatPrice(h.lo)} – {formatPrice(h.lo + data.priceStep)}
            {cp !== null && (
              <span className="muted"> ({(((h.lo + data.priceStep / 2) / cp - 1) * 100).toFixed(1)} %)</span>
            )}
          </div>
          {h.total === 0 ? (
            <div className="muted">No estimated levels</div>
          ) : (
            <>
              {h.values
                .filter((v) => v.value > 0)
                .map((v) => (
                  <div key={v.exchange}>
                    <span className="sw" style={{ background: EXCHANGE_COLORS[v.exchange] }} />{' '}
                    {EXCHANGE_NAMES[v.exchange]} <b>{formatUsdCompact(v.value)}</b>
                  </div>
                ))}
              <div>
                {h.long >= h.short ? 'Longs' : 'Shorts'} liquidated here: <b>{formatUsdCompact(h.total)}</b>
              </div>
            </>
          )}
          <div className="muted">Cumulative to here {formatUsdCompact(cumulative[hover!.i] ?? 0)}</div>
        </Tooltip>
      )}
    </div>
  );
}

/** Legend of exchange colours for the included exchanges (always shown with two or more). */
export function ExchangeLegend({ exchanges }: { exchanges: ExchangeId[] }) {
  return (
    <ul className="liq-legend small" aria-label="Exchanges">
      {exchanges.map((e) => (
        <li key={e}>
          <span className="sw" style={{ background: EXCHANGE_COLORS[e] }} />
          {EXCHANGE_NAMES[e]}
        </li>
      ))}
    </ul>
  );
}
