import type { SimLiveExchange, SimLiveOutcome } from '@mip/core/types';
import type { View } from './board';

/**
 * The drawing under the cards of the Live tab: the market sphere and the lines between market, sources,
 * strategies and positions. Everything visible stands for data: a line is as wide as the number of
 * events of the last hour, a dot on it is one of those events (its place is its time, newest at the
 * right end), a position's line has the colour of its result. Nothing moves on its own.
 */

export interface Point {
  x: number;
  y: number;
}

export type FlowTone = 'ice' | 'pos' | 'neg' | 'warn' | 'none';

export interface FlowDot {
  /** 0 = an hour ago, 1 = now. */
  t: number;
  outcome: SimLiveOutcome | 'signal';
}

export interface Flow {
  from: Point;
  to: Point;
  /** For cards behind another column: the line runs along the gap above the row and ends here. */
  lane?: Point;
  /** Events in the last hour; sets the number of strands. */
  events: number;
  tone: FlowTone;
  /** Colour of each strand, when the bundle is a mix (see `strandTones`); else all have `tone`. */
  strands?: FlowTone[];
  dots: FlowDot[];
  dimmed: boolean;
}

export interface Sphere {
  center: Point;
  radius: number;
  exchanges: readonly Pick<SimLiveExchange, 'exchange' | 'state'>[];
}

const RGB: Record<FlowTone, string> = {
  ice: '168 199 255',
  pos: '22 199 132',
  neg: '246 82 92',
  warn: '240 185 11',
  none: '120 130 145',
};
const DOT_RGB: Record<FlowDot['outcome'], string> = {
  signal: '226 236 255',
  entered: '226 236 255',
  waiting: RGB.warn,
  skipped: RGB.none,
};
const rgba = (rgb: string, a: number) => `rgb(${rgb} / ${a})`;

/** One strand for a quiet link, up to 13 for a busy one: the eye compares widths, not exact numbers. */
export const strandsFor = (events: number): number =>
  events <= 0 ? 1 : Math.min(13, 1 + Math.ceil(Math.sqrt(events) * 1.8));

const OUTCOME_TONE: Record<SimLiveOutcome, FlowTone> = { entered: 'ice', waiting: 'warn', skipped: 'none' };

/**
 * Strands of a link between a source and a strategy, divided like the decisions of the hour: bright =
 * entered, amber = still waiting, grey = skipped. Every outcome that happened keeps at least one.
 */
export function strandTones(outcomes: readonly SimLiveOutcome[]): FlowTone[] {
  const n = strandsFor(outcomes.length);
  const present = (['entered', 'waiting', 'skipped'] as const)
    .map((o) => ({ tone: OUTCOME_TONE[o], count: outcomes.filter((x) => x === o).length }))
    .filter((x) => x.count > 0);
  if (present.length === 0) return ['ice'];
  const out = present.map((x) => ({
    tone: x.tone,
    strands: Math.max(1, Math.floor((x.count / outcomes.length) * n)),
    count: x.count,
  }));
  const biggest = out.reduce((a, b) => (b.count > a.count ? b : a));
  biggest.strands = Math.max(1, biggest.strands + n - out.reduce((k, x) => k + x.strands, 0));
  return out.flatMap((x) => Array.from({ length: x.strands }, () => x.tone));
}

/** Point on the S-shaped line between two cards; `bend` moves its middle up or down, pixels. */
export function pointOn(from: Point, to: Point, t: number, bend = 0): Point {
  const mid = (from.x + to.x) / 2;
  const u = 1 - t;
  const [a, b, c, d] = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
  return {
    x: a * from.x + b * mid + c * mid + d * to.x,
    y: a * from.y + b * (from.y + bend) + c * (to.y + bend) + d * to.y,
  };
}

/** Where a strand sits in its bundle, −1 … 1. */
const offsetOf = (i: number, n: number) => (n === 1 ? 0 : (i / (n - 1)) * 2 - 1);

function drawFlow(c: CanvasRenderingContext2D, f: Flow): void {
  const n = strandsFor(f.events);
  const spread = n * 1.9;
  const quiet = f.events === 0;
  const k = f.dimmed ? 0.16 : 1;
  const mid = (f.from.x + f.to.x) / 2;
  const curve = (off: number) => {
    const ends = off * Math.min(5, n * 0.5);
    const bend = off * spread;
    c.beginPath();
    c.moveTo(f.from.x, f.from.y + ends);
    c.bezierCurveTo(mid, f.from.y + bend, mid, f.to.y + bend, f.to.x, f.to.y + ends);
    if (f.lane) {
      c.lineTo(f.lane.x - 8, f.to.y);
      c.quadraticCurveTo(f.lane.x, f.to.y, f.lane.x, f.lane.y);
    }
  };
  if (!quiet) {
    // The glow: two wide, faint strokes are far cheaper than a blur filter.
    for (const [w, a] of [
      [spread * 2 + 14, 0.035],
      [spread + 6, 0.07],
    ] as const) {
      c.lineWidth = w;
      c.strokeStyle = rgba(RGB[f.tone], a * k);
      curve(0);
      c.stroke();
    }
  }
  const paint = new Map<FlowTone, CanvasGradient>();
  const paintOf = (t: FlowTone) => {
    let g = paint.get(t);
    if (!g) {
      g = c.createLinearGradient(f.from.x, 0, f.to.x, 0);
      g.addColorStop(0, rgba(RGB[t], 0.55));
      g.addColorStop(0.5, rgba(RGB[t], 1));
      g.addColorStop(1, rgba(RGB[t], 0.8));
      paint.set(t, g);
    }
    return g;
  };
  for (let i = 0; i < n; i++) {
    const off = offsetOf(i, n);
    c.globalAlpha = (quiet ? 0.22 : 0.62 - Math.abs(off) * 0.34) * k;
    c.strokeStyle = paintOf(f.strands?.[i] ?? f.tone);
    c.lineWidth = Math.abs(off) < 0.3 ? 1.3 : 0.9;
    curve(off);
    c.stroke();
  }
  // Many dots with halos would melt into one white blob: a busy line gets small, plain ones.
  const plain = f.dots.length > MAX_GLOWING;
  for (const [i, d] of f.dots.entries()) {
    // Spread over the bundle in a fixed pattern, so a dot keeps its strand between drawings.
    const off = n === 1 ? 0 : offsetOf((i * 5) % n, n);
    const p = pointOn(f.from, f.to, 0.05 + d.t * 0.9, off * spread);
    const faint = d.outcome === 'skipped';
    c.globalAlpha = (faint ? 0.6 : plain ? 0.75 : 1) * k;
    c.drawImage(dotSprite(d.outcome, plain), p.x - DOT, p.y - DOT, DOT * 2, DOT * 2);
  }
  c.globalAlpha = 1;
}

const DOT = 7;
/** A line with more dots than this shows them without a halo. */
const MAX_GLOWING = 24;
const sprites = new Map<string, HTMLCanvasElement>();
/** A dot with its halo, drawn once: hundreds of radial gradients per drawing would be slow. */
function dotSprite(outcome: FlowDot['outcome'], plain: boolean): HTMLCanvasElement {
  const key = `${outcome}|${plain}`;
  const known = sprites.get(key);
  if (known) return known;
  const s = document.createElement('canvas');
  s.width = s.height = DOT * 6;
  const c = s.getContext('2d')!;
  const faint = outcome === 'skipped';
  c.scale(3, 3);
  if (!faint && !plain) {
    const halo = c.createRadialGradient(DOT, DOT, 0, DOT, DOT, DOT);
    halo.addColorStop(0, rgba(DOT_RGB[outcome], 0.5));
    halo.addColorStop(1, rgba(DOT_RGB[outcome], 0));
    c.fillStyle = halo;
    c.fillRect(0, 0, DOT * 2, DOT * 2);
  }
  c.beginPath();
  c.arc(DOT, DOT, plain ? 1.1 : faint ? 1.6 : 1.9, 0, Math.PI * 2);
  c.fillStyle = rgba(DOT_RGB[outcome], 1);
  c.fill();
  sprites.set(key, s);
  return s;
}

/** Evenly spread points on a unit sphere (golden-angle spiral), the same on every drawing. */
const SURFACE = Array.from({ length: 1400 }, (_, i) => {
  const y = 1 - ((i + 0.5) / 1400) * 2;
  const r = Math.sqrt(1 - y * y);
  const a = i * Math.PI * (3 - Math.sqrt(5));
  const [x, z] = [Math.cos(a) * r, Math.sin(a) * r];
  // A little structure, so the surface does not look like a plain ball.
  const texture =
    0.5 +
    0.28 * Math.sin(4.1 * x + 2.3 * y) * Math.cos(3.7 * z - 1.9 * y) +
    0.22 * Math.sin(9 * y + 5 * x * z);
  return { x, y, z, texture };
});
const LIGHT = { x: -0.52, y: -0.58, z: 0.63 };
const ORBIT = { a: 1.62, b: 0.5, tilt: -0.3 };

/** Place of exchange `i` of `n` on the orbit; `front` = in front of the sphere. */
export function orbitPoint(s: Pick<Sphere, 'center' | 'radius'>, i: number, n: number) {
  const t = (i / n) * Math.PI * 2 + 0.35;
  const x = Math.cos(t) * ORBIT.a * s.radius;
  const y = Math.sin(t) * ORBIT.b * s.radius;
  const [cos, sin] = [Math.cos(ORBIT.tilt), Math.sin(ORBIT.tilt)];
  return { x: s.center.x + x * cos - y * sin, y: s.center.y + x * sin + y * cos, front: Math.sin(t) > 0 };
}

function drawSphere(c: CanvasRenderingContext2D, s: Sphere): void {
  const { center: o, radius: r } = s;
  const halo = c.createRadialGradient(o.x, o.y, r * 0.8, o.x, o.y, r * 2.1);
  halo.addColorStop(0, rgba(RGB.ice, 0.2));
  halo.addColorStop(0.35, rgba(RGB.ice, 0.06));
  halo.addColorStop(1, rgba(RGB.ice, 0));
  c.fillStyle = halo;
  c.fillRect(o.x - r * 2.1, o.y - r * 2.1, r * 4.2, r * 4.2);

  const orbit = (front: boolean) => {
    c.beginPath();
    c.ellipse(
      o.x,
      o.y,
      ORBIT.a * r,
      ORBIT.b * r,
      ORBIT.tilt,
      front ? 0 : Math.PI,
      front ? Math.PI : Math.PI * 2,
    );
    c.strokeStyle = rgba(RGB.ice, front ? 0.4 : 0.16);
    c.lineWidth = 1;
    c.stroke();
    s.exchanges.forEach((e, i) => {
      const p = orbitPoint(s, i, s.exchanges.length);
      if (p.front !== front) return;
      const bright = e.state === 'ok' ? 1 : e.state === 'degraded' ? 0.45 : 0;
      if (bright > 0) {
        const glow = c.createRadialGradient(p.x, p.y, 0, p.x, p.y, 10);
        glow.addColorStop(0, rgba('226 236 255', 0.55 * bright));
        glow.addColorStop(1, rgba('226 236 255', 0));
        c.fillStyle = glow;
        c.fillRect(p.x - 10, p.y - 10, 20, 20);
      }
      c.beginPath();
      c.arc(p.x, p.y, 3, 0, Math.PI * 2);
      if (bright > 0) {
        c.fillStyle = rgba('226 236 255', bright);
        c.fill();
      } else {
        // No data: an empty ring instead of a light.
        c.strokeStyle = rgba(RGB.none, 0.9);
        c.stroke();
      }
    });
  };

  orbit(false);
  const body = c.createRadialGradient(o.x - r * 0.4, o.y - r * 0.45, r * 0.05, o.x, o.y, r);
  body.addColorStop(0, '#5d7190');
  body.addColorStop(0.45, '#27344a');
  body.addColorStop(0.85, '#0e1521');
  body.addColorStop(1, '#1b2940');
  c.beginPath();
  c.arc(o.x, o.y, r, 0, Math.PI * 2);
  c.fillStyle = body;
  c.fill();
  for (const p of SURFACE) {
    if (p.z < 0.03) continue;
    const light = Math.max(0, p.x * LIGHT.x + p.y * LIGHT.y + p.z * LIGHT.z);
    const a = (0.1 + 0.9 * light ** 1.4) * p.texture * 0.95;
    c.fillStyle = `rgb(214 228 255 / ${a.toFixed(3)})`;
    const size = 0.7 + p.z * 1.0;
    c.fillRect(o.x + p.x * r * 0.985 - size / 2, o.y + p.y * r * 0.985 - size / 2, size, size);
  }
  c.beginPath();
  c.arc(o.x, o.y, r, 0, Math.PI * 2);
  c.strokeStyle = rgba(RGB.ice, 0.5);
  c.lineWidth = 1;
  c.stroke();
  orbit(true);
}

let sphereCache: { key: string; image: HTMLCanvasElement } | null = null;

/** The sphere changes only with its size or the state of an exchange, so it is kept as an image. */
function sphereImage(s: Sphere, dpr: number): { image: HTMLCanvasElement; half: number } {
  const half = Math.ceil(s.radius * 2.15);
  const key = `${s.radius.toFixed(1)}|${dpr}|${s.exchanges.map((e) => `${e.exchange}:${e.state}`).join()}`;
  if (sphereCache?.key !== key) {
    const image = document.createElement('canvas');
    image.width = image.height = Math.ceil(half * 2 * dpr);
    const c = image.getContext('2d')!;
    c.scale(dpr, dpr);
    drawSphere(c, { ...s, center: { x: half, y: half } });
    sphereCache = { key, image };
  }
  return { image: sphereCache.image, half };
}

/**
 * Redraws the whole picture; called only when the data, the layout, the highlight or the view changes.
 * Lines and sphere are given in the board's coordinates and drawn through the view, so they stay sharp.
 */
export function drawScene(
  canvas: HTMLCanvasElement,
  size: { width: number; height: number },
  view: View,
  flows: readonly Flow[],
  sphere: Sphere | null,
): void {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const [w, h] = [Math.round(size.width * dpr), Math.round(size.height * dpr)];
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const c = canvas.getContext('2d');
  if (!c) return;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, size.width, size.height);
  c.setTransform(dpr * view.k, 0, 0, dpr * view.k, dpr * view.x, dpr * view.y);
  c.lineCap = 'round';
  c.globalCompositeOperation = 'lighter';
  // Dimmed lines first, so the highlighted chain lies on top.
  for (const f of flows) if (f.dimmed) drawFlow(c, f);
  for (const f of flows) if (!f.dimmed) drawFlow(c, f);
  c.globalCompositeOperation = 'source-over';
  if (sphere && sphere.radius > 0) {
    // In steps, so that zooming does not draw the sphere anew on every frame.
    const { image, half } = sphereImage(sphere, dpr * Math.max(1, Math.ceil(view.k * 2) / 2));
    c.drawImage(image, sphere.center.x - half, sphere.center.y - half, half * 2, half * 2);
  }
}
