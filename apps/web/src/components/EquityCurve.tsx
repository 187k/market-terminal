import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import type { SimVariantDetailDto } from '@mip/core/types';
import { formatWhen } from '../format';

type Point = SimVariantDetailDto['curve'][number];
const H = 220;
const PAD = { top: 14, right: 92, bottom: 24, left: 56 };

const usd = (v: number) => `${v < 0 ? '−' : ''}$${Math.abs(v).toFixed(2)}`;

/** Round steps for the value axis: 1, 2 or 5 times a power of ten. */
function ticks(min: number, max: number): number[] {
  const raw = (max - min) / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((k) => k * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-6; v += step) out.push(v);
  return out;
}

/**
 * Closed result of an account over time, and what random entries (or unselected carry) of the same
 * trades would have made. Steps, because the result changes only when a trade closes.
 */
export function EquityCurve({ curve, control }: { curve: readonly Point[]; control: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const o = new ResizeObserver(([e]) => e && setWidth(Math.max(260, e.contentRect.width)));
    o.observe(el);
    return () => o.disconnect();
  }, []);

  const g = useMemo(() => {
    const values = curve.flatMap((p) => (p.control === null ? [p.net] : [p.net, p.control]));
    const lo = Math.min(0, ...values);
    const hi = Math.max(0, ...values);
    const span = hi - lo || 1;
    const [min, max] = [lo - span * 0.06, hi + span * 0.06];
    const t0 = curve[0]?.at ?? 0;
    const t1 = curve.at(-1)?.at ?? 1;
    const x = (t: number) => PAD.left + ((t - t0) / Math.max(1, t1 - t0)) * (width - PAD.left - PAD.right);
    const y = (v: number) => PAD.top + ((max - v) / (max - min)) * (H - PAD.top - PAD.bottom);
    const path = (pick: (p: Point) => number | null) => {
      let d = '';
      let last: number | null = null;
      for (const p of curve) {
        const v = pick(p);
        if (v === null) {
          last = null;
          continue;
        }
        // The account starts at zero, so the first trade is a step as well.
        d += last === null ? `M${x(p.at)},${y(0)}V${y(v)}` : `H${x(p.at)}V${y(v)}`;
        last = v;
      }
      return d;
    };
    return { x, y, min, max, net: path((p) => p.net), control: path((p) => p.control) };
  }, [curve, width]);

  if (curve.length < 2)
    return (
      <div className="empty">The curve appears once two trades have closed ({curve.length} so far).</div>
    );

  const last = curve.at(-1)!;
  const lastControl = curve.findLast((p) => p.control !== null);
  const move = (e: PointerEvent<SVGSVGElement>) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
    let best = 0;
    curve.forEach((p, i) => {
      if (Math.abs(g.x(p.at) - px) < Math.abs(g.x(curve[best]!.at) - px)) best = i;
    });
    setHover(best);
  };
  const at = hover === null ? null : curve[hover]!;
  const endLabels = [
    { y: g.y(last.net), text: 'strategy' },
    ...(lastControl ? [{ y: g.y(lastControl.control!), text: control }] : []),
  ];
  // Labels closer than a line height would overlap: push the second one away.
  if (endLabels[1] && Math.abs(endLabels[0]!.y - endLabels[1].y) < 14)
    endLabels[1].y = endLabels[0]!.y + (endLabels[1].y >= endLabels[0]!.y ? 14 : -14);

  return (
    <div className="equity" ref={box}>
      <svg
        width={width}
        height={H}
        role="img"
        aria-label={`Closed result over time, now ${usd(last.net)}${lastControl ? `; ${control} ${usd(lastControl.control!)}` : ''}`}
        onPointerMove={move}
        onPointerLeave={() => setHover(null)}
      >
        {ticks(g.min, g.max).map((v) => (
          <g key={v}>
            <line
              x1={PAD.left}
              x2={width - PAD.right}
              y1={g.y(v)}
              y2={g.y(v)}
              className={Math.abs(v) < 1e-9 ? 'equity-zero' : 'equity-grid'}
            />
            <text x={PAD.left - 8} y={g.y(v) + 4} textAnchor="end">
              {usd(v).replace('.00', '')}
            </text>
          </g>
        ))}
        <text x={PAD.left} y={H - 6}>
          {formatWhen(curve[0]!.at)}
        </text>
        <text x={width - PAD.right} y={H - 6} textAnchor="end">
          {formatWhen(last.at)}
        </text>
        {lastControl && <path d={g.control} className="equity-control" />}
        <path d={g.net} className="equity-net" />
        {endLabels.map((l) => (
          <text key={l.text} x={width - PAD.right + 8} y={l.y + 4}>
            {l.text}
          </text>
        ))}
        {at && (
          <g>
            <line x1={g.x(at.at)} x2={g.x(at.at)} y1={PAD.top} y2={H - PAD.bottom} className="equity-cross" />
            <circle cx={g.x(at.at)} cy={g.y(at.net)} r={4} className="equity-dot" />
            {at.control !== null && (
              <circle cx={g.x(at.at)} cy={g.y(at.control)} r={4} className="equity-dot-control" />
            )}
          </g>
        )}
      </svg>
      <div className="equity-legend small">
        <span>
          <i className="equity-key" /> strategy {at ? usd(at.net) : usd(last.net)}
        </span>
        {lastControl ? (
          <span>
            <i className="equity-key equity-key-control" /> {control}{' '}
            {at ? (at.control === null ? '—' : usd(at.control)) : usd(lastControl.control!)}
          </span>
        ) : (
          <span className="muted">The control is computed after the calendar week closes.</span>
        )}
        <span className="muted">{at ? formatWhen(at.at) : 'closed trades, after all costs'}</span>
      </div>
    </div>
  );
}
