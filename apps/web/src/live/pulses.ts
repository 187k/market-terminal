import type { SimLiveDto, SimLiveEvent } from '@mip/core/types';
import type { View } from './board';
import { pointOn, type Flow, type FlowTone, type Point } from './flow';

/**
 * Pulses on the lines of the Live tab. One runs only for a real event that has just arrived: a signal
 * to its source, a decision to its strategy, an entry on to its position, an exit back from it. Without
 * events there is no animation frame at all.
 */

/** Names of the lines, shared by the drawing and the pulses. */
export const lineTo = {
  source: (id: string) => `source:${id}`,
  strategy: (id: string) => `strategy:${id}`,
  position: (id: string) => `position:${id}`,
};

export interface Pulse {
  /** Lines it runs along, one after the other. */
  lines: string[];
  reversed: boolean;
  tone: FlowTone;
}

export function pulseOf(e: SimLiveEvent): Pulse | null {
  if (e.kind === 'signal')
    return e.source === null ? null : { lines: [lineTo.source(e.source)], reversed: false, tone: 'ice' };
  const strategy = e.variantId?.split('-')[0];
  if (!strategy) return null;
  const position = lineTo.position(e.id.slice(1));
  if (e.kind === 'skip') return { lines: [lineTo.strategy(strategy)], reversed: false, tone: 'none' };
  if (e.kind === 'entry')
    return { lines: [lineTo.strategy(strategy), position], reversed: false, tone: 'ice' };
  return {
    lines: [position],
    reversed: true,
    tone: e.kind === 'failed' ? 'warn' : e.net === null ? 'none' : e.net >= 0 ? 'pos' : 'neg',
  };
}

/** Older than this, an event is history (a reconnect, a tab that was hidden), not news. */
const NEWS_MS = 15_000;

/**
 * Finds the events that are new since the last answer. The first answer, and the first of another entry
 * delay, only sets the starting point: its events happened before anyone looked.
 */
export class NewEvents {
  #delay: number | null = null;
  #seen = new Set<string>();

  take(data: Pick<SimLiveDto, 'ts' | 'delaySec' | 'events'>): SimLiveEvent[] {
    const first = this.#delay !== data.delaySec;
    const fresh = first ? [] : data.events.filter((e) => !this.#seen.has(e.id) && data.ts - e.at <= NEWS_MS);
    this.#delay = data.delaySec;
    // Only what the answer still holds, so the set cannot grow.
    this.#seen = new Set(data.events.map((e) => e.id));
    return fresh.reverse();
  }
}

/** A line as points, its horizontal part to a card in a second column included. */
export function pathOf(f: Pick<Flow, 'from' | 'to' | 'lane'>): Point[] {
  const path = Array.from({ length: 41 }, (_, i) => pointOn(f.from, f.to, i / 40));
  if (f.lane) path.push({ x: f.lane.x - 4, y: f.to.y }, f.lane);
  return path;
}

/** Point at a share of a path's length. */
export function along(path: readonly Point[], share: number): Point {
  const lengths = path.slice(1).map((p, i) => Math.hypot(p.x - path[i]!.x, p.y - path[i]!.y));
  let left = Math.max(0, Math.min(1, share)) * lengths.reduce((a, b) => a + b, 0);
  for (const [i, l] of lengths.entries()) {
    if (left <= l && l > 0) {
      const [a, b] = [path[i]!, path[i + 1]!];
      return { x: a.x + ((b.x - a.x) * left) / l, y: a.y + ((b.y - a.y) * left) / l };
    }
    left -= l;
  }
  return path.at(-1)!;
}

const RGB: Record<FlowTone, string> = {
  ice: '226 236 255',
  pos: '60 230 165',
  neg: '255 110 118',
  warn: '240 185 11',
  none: '150 160 176',
};
const MS_PER_LINE = 950;
const STAGGER_MS = 120;
/** A flood of signals at once shows as many, not as hundreds. */
const MAX_RUNNING = 40;
/** A closed position's line is gone from the picture; its pulse still needs to know where it was. */
const KEEP_MS = 5_000;

export class PulseLayer {
  #canvas: HTMLCanvasElement;
  #size = { width: 0, height: 0 };
  /** Read anew on every frame, so a running pulse follows the board. */
  view: View = { x: 0, y: 0, k: 1 };
  #lines = new Map<string, { flow: Flow; at: number }>();
  #running: { paths: Point[][]; tone: FlowTone; start: number }[] = [];
  #frame: number | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.#canvas = canvas;
  }

  /** Lines of the newest drawing. */
  setLines(lines: ReadonlyMap<string, Flow>, size: { width: number; height: number }): void {
    const now = performance.now();
    for (const [k, v] of this.#lines) if (!lines.has(k) && now - v.at > KEEP_MS) this.#lines.delete(k);
    for (const [k, flow] of lines) this.#lines.set(k, { flow, at: now });
    this.#size = size;
  }

  emit(pulses: readonly Pulse[]): void {
    if (document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const now = performance.now();
    for (const [i, p] of pulses.entries()) {
      if (this.#running.length >= MAX_RUNNING) break;
      const paths = p.lines.flatMap((name) => {
        const line = this.#lines.get(name);
        if (!line) return [];
        const path = pathOf(line.flow);
        return [p.reversed ? path.reverse() : path];
      });
      if (paths.length > 0) this.#running.push({ paths, tone: p.tone, start: now + i * STAGGER_MS });
    }
    if (this.#frame === null && this.#running.length > 0) this.#frame = requestAnimationFrame(this.#draw);
  }

  stop(): void {
    if (this.#frame !== null) cancelAnimationFrame(this.#frame);
    this.#frame = null;
    this.#running = [];
    this.#clear();
  }

  #clear(): void {
    const c = this.#canvas.getContext('2d');
    c?.setTransform(1, 0, 0, 1, 0, 0);
    c?.clearRect(0, 0, this.#canvas.width, this.#canvas.height);
  }

  readonly #draw = (now: number): void => {
    this.#frame = null;
    if (document.hidden) return this.stop();
    const c = this.#canvas.getContext('2d');
    if (!c) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const [w, h] = [Math.round(this.#size.width * dpr), Math.round(this.#size.height * dpr)];
    if (this.#canvas.width !== w) this.#canvas.width = w;
    if (this.#canvas.height !== h) this.#canvas.height = h;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, this.#size.width, this.#size.height);
    const v = this.view;
    c.setTransform(dpr * v.k, 0, 0, dpr * v.k, dpr * v.x, dpr * v.y);
    c.globalCompositeOperation = 'lighter';
    this.#running = this.#running.filter((r) => now - r.start < r.paths.length * MS_PER_LINE);
    for (const r of this.#running) {
      const t = (now - r.start) / MS_PER_LINE;
      if (t < 0) continue;
      const path = r.paths[Math.floor(t)]!;
      const share = t % 1;
      const eased = share * share * (3 - 2 * share);
      // A short tail of fading dots behind a bright head.
      for (let i = 10; i >= 0; i--) {
        const p = along(path, eased - i * 0.016);
        const k = 1 - i / 11;
        c.fillStyle = `rgb(${RGB[r.tone]} / ${(0.16 * k).toFixed(3)})`;
        c.beginPath();
        c.arc(p.x, p.y, 2 + 6 * k, 0, Math.PI * 2);
        c.fill();
      }
      const head = along(path, eased);
      c.fillStyle = `rgb(${RGB[r.tone]})`;
      c.beginPath();
      c.arc(head.x, head.y, 2.6, 0, Math.PI * 2);
      c.fill();
    }
    if (this.#running.length > 0) this.#frame = requestAnimationFrame(this.#draw);
    else this.#clear();
  };
}
