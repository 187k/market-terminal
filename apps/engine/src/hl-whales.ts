import { positionChanges, type PositionChange } from '@mip/analytics';
import { isZeroHash, parseClearinghouseState, type HlAccountState, type HlPosition } from '@mip/connectors';
import type { Logger, TradeEvent } from '@mip/core';
import type { HlInfoClient } from './hl-twap.js';

/** Weight of `clearinghouseState` (Hyperliquid's documented info-request weight: 2). */
export const CLEARINGHOUSE_WEIGHT = 2;

/** A position change of a watched wallet between two polls (Stage 7, Phase 4.3). */
export interface WhaleEvent extends PositionChange {
  wallet: string;
  coin: string;
  before: HlPosition | null;
  now: HlPosition | null;
  /** Price the change is valued at: the position's value ÷ size at the newer poll (or the older for a close). */
  price: number;
  polledAt: number;
  previousPollAt: number;
  accountValue: number | null;
}

interface Wallet {
  discoveredBy: 'trade' | 'twap';
  /** Last time the wallet was seen in a large trade or a TWAP slice. */
  activeAt: number;
  state: (HlAccountState & { at: number }) | null;
}

export interface WhaleWatchOptions {
  discoverTradeUsd: number;
  discoverTwapWallets: boolean;
  maxWallets: number;
}

const priceOf = (p: HlPosition | null): number | null =>
  p && p.szi !== 0 && p.positionValue > 0 ? p.positionValue / Math.abs(p.szi) : null;

/**
 * Public Hyperliquid wallets worth following and their positions. Wallets come from the trade stream
 * (both addresses of every trade of at least `discoverTradeUsd`, and the taker of TWAP slices, whose
 * hash is all zeros); positions from `clearinghouseState`, one wallet per request (the batch method
 * returns null on the public API), least recently polled first. A wallet's first poll is only its
 * baseline: changes are reported from the second poll on, so a restart never reports old positions
 * as new. Addresses are public on-chain identifiers; nothing here tries to tie one to a person.
 */
export class WhaleWatcher {
  readonly #wallets = new Map<string, Wallet>();
  readonly #scannedTo = new Map<string, number>();
  #events: WhaleEvent[] = [];
  #busy = false;
  #failing = false;
  #timer: NodeJS.Timeout | null = null;
  #intervalMs = 0;

  constructor(
    private readonly client: HlInfoClient,
    private readonly logger: Logger,
    private readonly eventKeepMs = 30 * 60_000,
  ) {}

  /** (Re)starts polling every `intervalMs`; a request still running is never overlapped. */
  start(intervalMs: number): void {
    if (this.#timer && intervalMs === this.#intervalMs) return;
    this.stop();
    this.#intervalMs = intervalMs;
    this.#timer = setInterval(() => void this.pollNext(Date.now()), intervalMs);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Adds wallets from Hyperliquid trades newer than the last scan of each instrument. */
  discover(
    buffer: { instruments(): string[]; get(exchange: string, symbol: string): TradeEvent[] },
    o: WhaleWatchOptions,
    now: number,
  ): void {
    for (const key of buffer.instruments()) {
      if (!key.startsWith('hyperliquid:')) continue;
      const symbol = key.slice('hyperliquid:'.length);
      const from = this.#scannedTo.get(key) ?? 0;
      let to = from;
      // The list is sorted by time: walk back from the newest trade to the last one scanned.
      const list = buffer.get('hyperliquid', symbol);
      for (let i = list.length - 1; i >= 0 && list[i]!.ts > from; i--) {
        const t = list[i]!;
        to = Math.max(to, t.ts);
        if (!t.users) continue;
        if (o.discoverTwapWallets && isZeroHash(t.hash))
          this.#add(t.side === 'buy' ? t.users[0] : t.users[1], 'twap', t.ts);
        if (t.price * t.size >= o.discoverTradeUsd) {
          this.#add(t.users[0], 'trade', t.ts);
          this.#add(t.users[1], 'trade', t.ts);
        }
      }
      this.#scannedTo.set(key, to);
    }
    this.#evict(o.maxWallets);
    this.#events = this.#events.filter((e) => now - e.polledAt <= this.eventKeepMs);
  }

  #add(wallet: string, by: Wallet['discoveredBy'], ts: number): void {
    const w = wallet.toLowerCase();
    const known = this.#wallets.get(w);
    if (known) {
      known.activeAt = Math.max(known.activeAt, ts);
      if (by === 'twap') known.discoveredBy = 'twap';
    } else this.#wallets.set(w, { discoveredBy: by, activeAt: ts, state: null });
  }

  #evict(max: number): void {
    if (this.#wallets.size <= max) return;
    const order = [...this.#wallets].sort((a, b) => a[1].activeAt - b[1].activeAt);
    for (const [w] of order.slice(0, this.#wallets.size - max)) this.#wallets.delete(w);
  }

  /** Polls the wallet polled longest ago (never-polled first); resolves when done. */
  async pollNext(now: number): Promise<void> {
    if (this.#busy || this.#wallets.size === 0) return;
    let next: string | null = null;
    let oldest = Infinity;
    for (const [w, x] of this.#wallets) {
      const at = x.state?.at ?? -1;
      if (at < oldest) [next, oldest] = [w, at];
    }
    if (!next) return;
    this.#busy = true;
    try {
      const body = await this.client.request({
        method: 'POST',
        path: '/info',
        body: { type: 'clearinghouseState', user: next },
        weight: CLEARINGHOUSE_WEIGHT,
        priority: 'low',
      });
      const state = parseClearinghouseState(body);
      if (state) this.record(next, state, now);
      this.#failing = false;
    } catch (err) {
      if (!this.#failing) this.logger.warn({ err: (err as Error).message }, 'whale position polling failing');
      this.#failing = true;
    } finally {
      this.#busy = false;
    }
  }

  /** Stores a poll and derives the changes since the previous one (none on the first poll). */
  record(wallet: string, state: HlAccountState, now: number): WhaleEvent[] {
    const w = this.#wallets.get(wallet);
    if (!w) return [];
    const prev = w.state;
    w.state = { ...state, at: now };
    if (!prev) return [];
    const before = new Map(prev.positions.map((p) => [p.coin, p]));
    const after = new Map(state.positions.map((p) => [p.coin, p]));
    const out: WhaleEvent[] = [];
    for (const coin of new Set([...before.keys(), ...after.keys()])) {
      const a = before.get(coin) ?? null;
      const b = after.get(coin) ?? null;
      const price = priceOf(b) ?? priceOf(a);
      if (price === null) continue;
      for (const c of positionChanges(a, b, price))
        out.push({
          ...c,
          wallet,
          coin,
          before: a,
          now: b,
          price,
          polledAt: now,
          previousPollAt: prev.at,
          accountValue: state.accountValue,
        });
    }
    this.#events.push(...out);
    return out;
  }

  events(): readonly WhaleEvent[] {
    return this.#events;
  }

  /** Latest positions of every polled wallet. */
  states(): {
    wallet: string;
    discoveredBy: Wallet['discoveredBy'];
    state: HlAccountState & { at: number };
  }[] {
    const out = [];
    for (const [wallet, w] of this.#wallets)
      if (w.state) out.push({ wallet, discoveredBy: w.discoveredBy, state: w.state });
    return out;
  }

  discoveredBy(wallet: string): Wallet['discoveredBy'] {
    return this.#wallets.get(wallet)?.discoveredBy ?? 'trade';
  }

  /** Wallets watched, and how many have been polled at least once. */
  counts(): { watched: number; polled: number } {
    let polled = 0;
    for (const w of this.#wallets.values()) if (w.state) polled++;
    return { watched: this.#wallets.size, polled };
  }
}
