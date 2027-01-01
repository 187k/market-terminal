/**
 * The Live tab's scene as a board: cards lie at fixed places on a sheet of their natural size, and the
 * stage is a window on it that can be moved and zoomed. Nothing is squeezed to fit, so cards never
 * overlap, whatever the number of strategies and the size of the browser window.
 */

export interface Size {
  width: number;
  height: number;
}
export interface Box extends Size {
  x: number;
  y: number;
}
/** A point of the board at `p` is drawn on the stage at `p × k + (x, y)`. */
export interface View {
  x: number;
  y: number;
  k: number;
}

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 2;
/**
 * On its own the board never gets smaller than this. It is small, but shows where everything is; a turn of
 * the wheel makes a part readable. Below it even the card names are lost.
 */
export const SMALLEST_FIT = 0.5;
/** A board smaller than the stage is enlarged a little, not blown up. */
const MAX_FIT = 1.25;
const PAD = 14;
/** So much of the board always stays on the stage: it cannot be lost by dragging. */
const KEEP = 120;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * The whole board, centred. With `floor`, it is not made smaller than that; what does not fit then starts
 * at the left and the top, where the chain from the market to the positions begins.
 */
export function fitView(board: Size, stage: Size, floor = MIN_ZOOM): View {
  const fit = Math.min(
    (stage.width - 2 * PAD) / board.width,
    (stage.height - 2 * PAD) / board.height,
    MAX_FIT,
  );
  const k = clamp(fit, floor, MAX_ZOOM);
  const place = (have: number, need: number) => (need + 2 * PAD <= have ? (have - need) / 2 : PAD);
  return { k, x: place(stage.width, board.width * k), y: place(stage.height, board.height * k) };
}

/** Zooms by a factor; the board's point under `at` stays there. */
export function zoomAt(v: View, factor: number, at: { x: number; y: number }): View {
  const k = clamp(v.k * factor, MIN_ZOOM, MAX_ZOOM);
  const f = k / v.k;
  return { k, x: at.x - (at.x - v.x) * f, y: at.y - (at.y - v.y) * f };
}

/** Keeps part of the board on the stage. */
export function clampView(v: View, board: Size, stage: Size): View {
  const one = (at: number, need: number, have: number) => {
    const keep = Math.min(KEEP, need, have);
    return clamp(at, keep - need, have - keep);
  };
  return {
    k: v.k,
    x: one(v.x, board.width * v.k, stage.width),
    y: one(v.y, board.height * v.k, stage.height),
  };
}

/** Moves the board as little as needed to show a card whole. */
export function revealView(v: View, card: Box, stage: Size): View {
  const one = (at: number, from: number, length: number, have: number) => {
    const start = at + from * v.k;
    const end = start + length * v.k;
    if (start < PAD || length * v.k + 2 * PAD > have) return at + PAD - start;
    return end > have - PAD ? at - (end - have + PAD) : at;
  };
  return {
    k: v.k,
    x: one(v.x, card.x, card.width, stage.width),
    y: one(v.y, card.y, card.height, stage.height),
  };
}

/**
 * Columns of position cards: one as long as it is not much taller than the strategies beside it. It
 * depends on the data alone, so a card keeps its place when the window changes.
 */
export function positionColumns(positions: number, strategies: number): number {
  const rows = Math.max(8, Math.ceil(strategies * 1.2));
  return Math.max(1, Math.ceil(positions / rows));
}

/** Place of a card on the board, whatever the zoom: layout offsets ignore the transform. */
export function boxOn(board: HTMLElement, el: HTMLElement): Box {
  let x = 0;
  let y = 0;
  for (let e: HTMLElement | null = el; e && e !== board; e = e.offsetParent as HTMLElement | null) {
    x += e.offsetLeft;
    y += e.offsetTop;
  }
  return { x, y, width: el.offsetWidth, height: el.offsetHeight };
}

/** Less movement than this is a click on a card, not a drag of the board. */
const DRAG_PX = 5;
const GLIDE_MS = 220;
/** Without movement for this long the board is at rest. */
const SETTLE_MS = 140;
const STEP = 1.25;
const ARROW_PX = 80;

/**
 * Moves the board: drag, wheel, pinch, keys and buttons. Everything happens outside React, which would
 * otherwise render a hundred cards on every frame.
 */
export class BoardControl {
  view: View = { x: 0, y: 0, k: 1 };
  /** True until someone moves the board: then it follows the size of the window. */
  auto = true;
  #stage: HTMLElement;
  #board: HTMLElement;
  #onView: (v: View) => void;
  #onMoved: () => void;
  #pointers = new Map<number, { x: number; y: number }>();
  #start: { x: number; y: number } | null = null;
  #dragged = false;
  #frame: number | null = null;
  #glide: number | null = null;
  /** Card of the open panel: kept in sight until someone moves the board. */
  #follow: HTMLElement | null = null;
  #held = false;
  #settle: ReturnType<typeof setTimeout> | undefined;
  #abort = new AbortController();

  constructor(o: {
    stage: HTMLElement;
    board: HTMLElement;
    onView: (v: View) => void;
    /** Someone moved the board by hand. */
    onMoved: () => void;
  }) {
    this.#stage = o.stage;
    this.#board = o.board;
    this.#onView = o.onView;
    this.#onMoved = o.onMoved;
    const on = <K extends keyof HTMLElementEventMap>(
      type: K,
      f: (e: HTMLElementEventMap[K]) => void,
      options: AddEventListenerOptions = {},
    ) => this.#stage.addEventListener(type, f, { ...options, signal: this.#abort.signal });
    on('pointerdown', this.#down);
    on('pointermove', this.#move);
    on('pointerup', this.#up);
    on('pointercancel', this.#up);
    on('wheel', this.#wheel, { passive: false });
    on('keydown', this.#key);
    // Tab may reach a card that is off the stage.
    on('focusin', (e) => {
      const el = e.target as HTMLElement;
      const card = el.closest<HTMLElement>('.live-card');
      if (card && el.matches(':focus-visible')) this.#reveal(card);
    });
    // The click that ends a drag must not open the card it ended on.
    on(
      'click',
      (e) => {
        if (!this.#dragged) return;
        e.stopPropagation();
        e.preventDefault();
      },
      { capture: true },
    );
  }

  destroy(): void {
    this.#abort.abort();
    if (this.#frame !== null) cancelAnimationFrame(this.#frame);
    this.#stop();
    clearTimeout(this.#settle);
    this.#board.style.transform = this.#board.style.willChange = '';
  }

  get stageSize(): Size {
    return { width: this.#stage.clientWidth, height: this.#stage.clientHeight };
  }
  get boardSize(): Size {
    return { width: this.#board.offsetWidth, height: this.#board.offsetHeight };
  }

  /** The window or the number of cards changed. */
  resized(): void {
    if (this.#follow) this.#reveal(this.#follow);
    else if (this.auto && !this.#held) this.#set(fitView(this.boardSize, this.stageSize, SMALLEST_FIT));
    else this.#set(clampView(this.view, this.boardSize, this.stageSize));
  }

  /** Everything at once, however small. The board follows the window again. */
  showAll(): void {
    this.auto = true;
    this.#follow = null;
    this.#to(fitView(this.boardSize, this.stageSize));
  }

  zoom(direction: 1 | -1): void {
    const { width, height } = this.stageSize;
    this.#byHand();
    this.#to(zoomAt(this.view, direction === 1 ? STEP : 1 / STEP, { x: width / 2, y: height / 2 }));
  }

  /**
   * A panel opened beside the board: the zoom stays and its card moves into sight. Without a card the panel
   * is closed, and an untouched board goes back to its place.
   */
  hold(card: HTMLElement | null): void {
    this.#held = card !== null;
    this.#follow = card;
    if (card) this.#reveal(card);
    else if (this.auto) this.#to(fitView(this.boardSize, this.stageSize, SMALLEST_FIT));
  }

  #reveal(el: HTMLElement): void {
    const next = revealView(this.view, boxOn(this.#board, el), this.stageSize);
    if (next.x !== this.view.x || next.y !== this.view.y) this.#to(next);
  }

  #byHand(): void {
    this.auto = false;
    this.#follow = null;
    this.#onMoved();
  }

  #set(v: View): void {
    this.#stop();
    this.#apply(v);
  }

  #apply(v: View): void {
    this.view = v;
    // While it moves the board is one picture for the graphics card; at rest the text is drawn sharp again.
    this.#board.style.willChange = 'transform';
    clearTimeout(this.#settle);
    this.#settle = setTimeout(() => (this.#board.style.willChange = ''), SETTLE_MS);
    // One drawing per frame, however many events arrive.
    this.#frame ??= requestAnimationFrame(() => {
      this.#frame = null;
      const { x, y, k } = this.view;
      this.#board.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
      this.#onView(this.view);
    });
  }

  #to(v: View): void {
    const end = clampView(v, this.boardSize, this.stageSize);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return this.#set(end);
    this.#stop();
    const from = this.view;
    const began = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - began) / GLIDE_MS));
      const e = 1 - (1 - t) ** 3;
      const mix = (a: number, b: number) => a + (b - a) * e;
      this.#apply({ x: mix(from.x, end.x), y: mix(from.y, end.y), k: mix(from.k, end.k) });
      this.#glide = t < 1 ? requestAnimationFrame(step) : null;
    };
    this.#glide = requestAnimationFrame(step);
  }

  #stop(): void {
    if (this.#glide !== null) cancelAnimationFrame(this.#glide);
    this.#glide = null;
  }

  #at(e: MouseEvent): { x: number; y: number } {
    const r = this.#stage.getBoundingClientRect();
    return { x: e.clientX - r.left - this.#stage.clientLeft, y: e.clientY - r.top - this.#stage.clientTop };
  }

  readonly #down = (e: PointerEvent): void => {
    if (e.pointerType === 'mouse' && e.button > 1) return;
    // The first finger or the mouse: whatever was pressed before has been released out of sight.
    if (e.isPrimary) this.#pointers.clear();
    if (this.#pointers.size === 0) this.#dragged = false;
    const p = this.#at(e);
    this.#pointers.set(e.pointerId, p);
    this.#start = p;
    // The middle button would start the browser's own scrolling.
    if (e.button === 1) e.preventDefault();
  };

  readonly #move = (e: PointerEvent): void => {
    const before = this.#pointers.get(e.pointerId);
    if (!before || !this.#start) return;
    if (e.buttons === 0) return this.#up(e);
    const p = this.#at(e);
    if (!this.#dragged) {
      if (Math.hypot(p.x - this.#start.x, p.y - this.#start.y) < DRAG_PX) return;
      this.#dragged = true;
      this.#byHand();
      this.#stage.dataset.dragging = 'true';
      for (const id of this.#pointers.keys()) this.#stage.setPointerCapture(id);
    }
    let v = this.view;
    const other = [...this.#pointers].find(([id]) => id !== e.pointerId)?.[1];
    if (other) {
      // Two fingers: the point between them leads, their distance zooms.
      const mid = (a: typeof p) => ({ x: (a.x + other.x) / 2, y: (a.y + other.y) / 2 });
      const far = (a: typeof p) => Math.max(20, Math.hypot(a.x - other.x, a.y - other.y));
      const [m0, m1] = [mid(before), mid(p)];
      v = zoomAt({ ...v, x: v.x + m1.x - m0.x, y: v.y + m1.y - m0.y }, far(p) / far(before), m1);
    } else v = { ...v, x: v.x + p.x - before.x, y: v.y + p.y - before.y };
    this.#pointers.set(e.pointerId, p);
    this.#set(clampView(v, this.boardSize, this.stageSize));
  };

  readonly #up = (e: PointerEvent): void => {
    this.#pointers.delete(e.pointerId);
    if (this.#pointers.size === 0) delete this.#stage.dataset.dragging;
  };

  readonly #wheel = (e: WheelEvent): void => {
    e.preventDefault();
    this.#byHand();
    const px = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
    const sideways = e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY);
    const next = sideways
      ? { ...this.view, x: this.view.x - (e.deltaX || e.deltaY) * px }
      : // A pinch on a touchpad arrives as small steps with Ctrl.
        zoomAt(
          this.view,
          Math.exp(-clamp(e.deltaY * px, -200, 200) * (e.ctrlKey ? 0.01 : 0.0015)),
          this.#at(e),
        );
    this.#set(clampView(next, this.boardSize, this.stageSize));
  };

  readonly #key = (e: KeyboardEvent): void => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const arrows: Record<string, [number, number]> = {
      ArrowLeft: [1, 0],
      ArrowRight: [-1, 0],
      ArrowUp: [0, 1],
      ArrowDown: [0, -1],
    };
    const arrow = arrows[e.key];
    if (arrow) {
      this.#byHand();
      this.#to({
        ...this.view,
        x: this.view.x + arrow[0] * ARROW_PX,
        y: this.view.y + arrow[1] * ARROW_PX,
      });
    } else if (e.key === '+' || e.key === '=') this.zoom(1);
    else if (e.key === '-') this.zoom(-1);
    else if (e.key === '0') this.showAll();
    else return;
    e.preventDefault();
  };
}
