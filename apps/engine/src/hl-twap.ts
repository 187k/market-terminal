import { SubscriptionManager } from '@mip/connectors';
import type { Logger } from '@mip/core';

/** One TWAP order of a wallet, as reported by Hyperliquid's userTwapHistory subscription. */
export interface TwapOrder {
  coin: string;
  user: string;
  /** "B" buy, "A" sell. */
  side: string;
  /** Total order size, base units. */
  sz: number;
  executedSz: number;
  executedNtl: number;
  minutes: number;
  randomize: boolean;
  reduceOnly: boolean;
  startedAt: number;
  status: 'activated' | 'terminated' | 'finished' | 'error' | string;
  statusAt: number;
}

interface HistoryEntry {
  state?: Record<string, unknown>;
  status?: { status?: string };
  time?: number;
}

export function parseTwapHistory(history: unknown): TwapOrder[] {
  if (!Array.isArray(history)) return [];
  const out: TwapOrder[] = [];
  for (const h of history as HistoryEntry[]) {
    const s = h.state;
    if (!s || typeof s.coin !== 'string' || typeof s.user !== 'string') continue;
    out.push({
      coin: s.coin,
      user: s.user,
      side: String(s.side),
      sz: Number(s.sz),
      executedSz: Number(s.executedSz),
      executedNtl: Number(s.executedNtl),
      minutes: Number(s.minutes),
      randomize: Boolean(s.randomize),
      reduceOnly: Boolean(s.reduceOnly),
      startedAt: Number(s.timestamp),
      status: h.status?.status ?? 'unknown',
      statusAt: Number(h.time ?? s.timestamp),
    });
  }
  return out;
}

/**
 * Follows the TWAP orders of wallets seen executing TWAP slices on Hyperliquid, through the
 * documented `userTwapHistory` subscription. Hyperliquid allows 10 unique users across
 * user-specific subscriptions per IP, so the least recently needed wallet is dropped first.
 */
export class HlTwapWatcher {
  readonly #orders = new Map<string, TwapOrder[]>();
  readonly #lastNeeded = new Map<string, number>();
  readonly #stream: SubscriptionManager;
  readonly #maxUsers: number;

  constructor(logger: Logger, options: { maxUsers?: number; url?: string } = {}) {
    this.#maxUsers = options.maxUsers ?? 10;
    const encode = (method: string) => (users: readonly string[]) =>
      users.map((user) => JSON.stringify({ method, subscription: { type: 'userTwapHistory', user } }));
    this.#stream = new SubscriptionManager({
      name: 'hyperliquid/twap-users',
      url: options.url ?? 'wss://api.hyperliquid.xyz/ws',
      maxTopicsPerConnection: this.#maxUsers,
      maxConnections: 1,
      logger,
      protocol: { subscribe: encode('subscribe'), unsubscribe: encode('unsubscribe') },
      sendRate: { limit: 5, windowMs: 1_000 },
      socket: { heartbeat: { intervalMs: 30_000, message: () => '{"method":"ping"}' } },
    });
    this.#stream.on('message', (m) => {
      let msg: { channel?: string; data?: { user?: string; history?: unknown; isSnapshot?: boolean } };
      try {
        msg = JSON.parse(m.text);
      } catch {
        return;
      }
      if (msg.channel !== 'userTwapHistory' || !msg.data?.user) return;
      const user = msg.data.user.toLowerCase();
      const incoming = parseTwapHistory(msg.data.history);
      const current = msg.data.isSnapshot ? [] : (this.#orders.get(user) ?? []);
      // Later entries for the same order (coin, side, start) replace earlier ones.
      const byKey = new Map(current.map((o) => [`${o.coin}:${o.side}:${o.startedAt}`, o]));
      for (const o of incoming) byKey.set(`${o.coin}:${o.side}:${o.startedAt}`, o);
      this.#orders.set(user, [...byKey.values()]);
    });
  }

  start(): void {
    this.#stream.start();
  }

  async stop(): Promise<void> {
    await this.#stream.stop();
  }

  /** Makes sure the wallet is followed (evicting the least recently needed one if full). */
  watch(user: string, now: number): void {
    const u = user.toLowerCase();
    this.#lastNeeded.set(u, now);
    const subscribed = new Set(this.#stream.topics());
    if (subscribed.has(u)) return;
    if (subscribed.size >= this.#maxUsers) {
      const oldest = [...subscribed].sort(
        (a, b) => (this.#lastNeeded.get(a) ?? 0) - (this.#lastNeeded.get(b) ?? 0),
      )[0];
      if (oldest) {
        this.#stream.remove([oldest]);
        this.#orders.delete(oldest);
      }
    }
    this.#stream.add([u]);
  }

  /** TWAP orders of a wallet; null while no snapshot has arrived yet. */
  orders(user: string): TwapOrder[] | null {
    return this.#orders.get(user.toLowerCase()) ?? null;
  }

  watched(): number {
    return this.#stream.topics().length;
  }
}

// --- Stage 7, Phase 2D: TWAP fill history over REST ----------------------------------------------

/** Executed slices of one TWAP order, from Hyperliquid's `userTwapSliceFills` ([D]). */
export interface TwapFillSummary {
  twapId: number;
  coin: string;
  /** "B" buy, "A" sell. */
  side: string;
  executedSz: number;
  executedNtl: number;
  fills: number;
  firstTs: number;
  lastTs: number;
  /**
   * False when the response was full (2000 fills, the documented maximum) and this order's
   * oldest fill is the oldest returned: earlier slices may be missing, so the sums are lower bounds.
   */
  complete: boolean;
}

/** The documented maximum of userTwapSliceFills. */
export const TWAP_FILLS_MAX = 2000;

export function summarizeTwapFills(body: unknown): TwapFillSummary[] {
  if (!Array.isArray(body)) return [];
  const by = new Map<number, TwapFillSummary>();
  let oldest = Infinity;
  for (const e of body as { fill?: Record<string, unknown>; twapId?: unknown }[]) {
    const f = e.fill;
    const id = Number(e.twapId);
    if (!f || !Number.isFinite(id) || typeof f.coin !== 'string') continue;
    const px = Number(f.px);
    const sz = Number(f.sz);
    const ts = Number(f.time);
    if (!(px > 0) || !(sz > 0) || !Number.isFinite(ts)) continue;
    oldest = Math.min(oldest, ts);
    const s = by.get(id) ?? {
      twapId: id,
      coin: f.coin,
      side: String(f.side),
      executedSz: 0,
      executedNtl: 0,
      fills: 0,
      firstTs: ts,
      lastTs: ts,
      complete: true,
    };
    s.executedSz += sz;
    s.executedNtl += px * sz;
    s.fills++;
    s.firstTs = Math.min(s.firstTs, ts);
    s.lastTs = Math.max(s.lastTs, ts);
    by.set(id, s);
  }
  const full = body.length >= TWAP_FILLS_MAX;
  return [...by.values()].map((s) => ({ ...s, complete: !(full && s.firstTs <= oldest) }));
}

/** POST /info on Hyperliquid's REST API (the engine's shared, rate-limited client). */
export interface HlInfoClient {
  request(req: {
    method: 'POST';
    path: string;
    body: unknown;
    weight: number;
    priority: 'low';
  }): Promise<unknown>;
}

/**
 * Stage 7, 2D: fills of TWAP wallets beyond the 10 the WebSocket can follow, fetched through
 * `userTwapSliceFills` one wallet at a time. Each request may weigh up to ~120 of the 1,200 per
 * minute an IP has (20 plus extra per 20 fills returned), so the queue sends at most one request a
 * minute and refreshes a wallet at most every 10 minutes. Paused limiters fail fast (the scanner
 * never waits for it).
 */
export class TwapFillQueue {
  readonly #queue: string[] = [];
  readonly #fills = new Map<string, { at: number; orders: TwapFillSummary[] }>();
  readonly #requestedAt = new Map<string, number>();
  #timer: NodeJS.Timeout | null = null;
  #busy = false;
  #failing = false;

  constructor(
    private readonly client: HlInfoClient,
    private readonly logger: Logger,
    private readonly options: { intervalMs?: number; refreshMs?: number; maxWallets?: number } = {},
  ) {}

  start(): void {
    this.#timer = setInterval(() => void this.next(Date.now()), this.options.intervalMs ?? 60_000);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
  }

  /** Asks for the wallet's fills (no-op while it is queued or fresh). */
  request(wallet: string, now: number): void {
    const w = wallet.toLowerCase();
    if (this.#queue.includes(w)) return;
    if (now - (this.#requestedAt.get(w) ?? 0) < (this.options.refreshMs ?? 600_000)) return;
    this.#queue.push(w);
    // Bounded: the oldest requests give way.
    const max = this.options.maxWallets ?? 50;
    if (this.#queue.length > max) this.#queue.splice(0, this.#queue.length - max);
  }

  /** Sends the next queued request; resolves when it is done. */
  async next(now: number): Promise<void> {
    if (this.#busy) return;
    const wallet = this.#queue.shift();
    if (!wallet) return;
    this.#busy = true;
    this.#requestedAt.set(wallet, now);
    try {
      const body = await this.client.request({
        method: 'POST',
        path: '/info',
        body: { type: 'userTwapSliceFills', user: wallet },
        weight: 120,
        priority: 'low',
      });
      this.#fills.set(wallet, { at: now, orders: summarizeTwapFills(body) });
      if (this.#fills.size > 200) this.#fills.delete(this.#fills.keys().next().value!);
      this.#failing = false;
    } catch (err) {
      if (!this.#failing) this.logger.warn({ err: (err as Error).message }, 'TWAP fill history unavailable');
      this.#failing = true;
    } finally {
      this.#busy = false;
    }
  }

  /** The wallet's TWAP orders from its fill history, with the fetch time; null if not fetched. */
  orders(wallet: string): { at: number; orders: TwapFillSummary[] } | null {
    return this.#fills.get(wallet.toLowerCase()) ?? null;
  }

  queued(): number {
    return this.#queue.length;
  }
}
