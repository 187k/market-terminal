import {
  SCANNERS,
  type CommonSettings,
  type Logger,
  type RelatedFinding,
  type ScannerId,
  type ScannerStatusDto,
  type SignalDto,
  type TelegramState,
} from '@mip/core';
import { esc, link, utcTime } from './format.js';
import type { Candidate, FormatStatus, ScannerDefinition } from './scanners/types.js';

/** Persistence of signals (PostgreSQL in production, memory in tests). */
export interface SignalStore {
  insert(s: SignalDto): Promise<string>;
  update(s: SignalDto): Promise<void>;
  /** Active signals and signals resolved after `resolvedSince`, to rebuild state after a restart. */
  loadOpen(resolvedSince: number): Promise<SignalDto[]>;
  /**
   * Opening times of signals that got their own Telegram message since `since`, per scanner,
   * to restore the daily budget after a restart. Optional: without it the budget starts empty.
   */
  sentSince?(since: number): Promise<{ scanner: ScannerId; at: number }[]>;
}

export interface SendOptions {
  /** Deliver without notification sound (normal importance, digests). */
  silent?: boolean;
}

/** Outbound notifications (Telegram in production). */
export interface SignalNotifier {
  /** Null when the scanner can send; otherwise why not (e.g. "no bot token configured"). */
  unavailableReason(scanner: ScannerId): string | null;
  send(scanner: ScannerId, html: string, options?: SendOptions): Promise<number>;
  edit(scanner: ScannerId, messageId: number, html: string): Promise<void>;
}

interface Pending {
  since: number;
}

interface Tracked {
  dto: SignalDto;
  /** Value at the last notification (open or edit), for significance checks. */
  notifiedValue: number;
  notifiedAt: number;
  persistedAt: number;
  /** Serialises DB writes and Telegram calls per signal (insert before update, send before edit). */
  chain: Promise<void>;
  /** Last candidate, for scanner-specific significance checks. */
  candidate: Candidate;
  /**
   * The signal has its own message that was announced with sound. Escalating it then edits that
   * message instead of sending another. Restored signals with a message count as loud: before
   * Stage 7 every message had sound, and a restart must never announce anything twice.
   */
  loud: boolean;
}

interface ScannerState {
  pending: Map<string, Pending>;
  active: Map<string, Tracked>;
  /** Resolved signals still inside their cooldown, by key. */
  cooling: Map<string, Tracked>;
  /** Recently resolved signals for the dashboard, newest first. */
  recent: SignalDto[];
  /** Normal signals waiting for the next digest. */
  digest: Tracked[];
  /** Start of the digest period in progress (aligned to the interval); null before the first run. */
  digestPeriodStart: number | null;
  digestIntervalMs: number;
  lastDigestAt: number | null;
  /** Times of individual Telegram messages (opens and escalations), for the daily budget. */
  sends: number[];
  budgetLimit: number;
  dirty: boolean;
}

const RECENT_LIMIT = 50;
/** Unchanged active signals are written to the database at most this often (last-seen time). */
const PERSIST_EVERY_MS = 30_000;
const DAY_MS = 86_400_000;
/** Telegram's limit is 4,096 characters; leave room for the header and footer. */
const DIGEST_MAX_CHARS = 3_600;

export interface SignalEngineOptions {
  store: SignalStore;
  notifier: SignalNotifier;
  logger: Logger;
  /**
   * Called synchronously when a signal opens (not on reopen), with the live DTO: `data` is the
   * opening state and `id` is filled in once the row is stored. Outcome tracking hooks in here.
   */
  onOpened?: (signal: SignalDto) => void;
}

/** A candidate after merging by cooldown scope. */
interface Merged extends Candidate {
  related: RelatedFinding[];
  /** Distinct exchanges among the merged findings. */
  exchanges: number;
}

/**
 * Turns per-evaluation candidates into signals with a lifecycle:
 * pending (must persist `confirmSec`) → active (edits on significant change, throttled) →
 * resolved (absent `resolveAfterSec`) → cooling (reappearing within `cooldownMinutes` reopens the
 * same signal and message instead of announcing it again).
 *
 * Stage 7 noise controls (all per scanner settings):
 * - candidates are merged by `cooldownScope` (one signal per coin and direction by default);
 * - hysteresis: a candidate with strength below 1 keeps an open signal alive but never opens one;
 * - importance: `high` from strength, agreeing exchanges or the scanner; high signals get their own
 *   message with a notification, normal ones go to the digest (or a silent message);
 * - a daily budget of individual messages (`maxSignalsPerDay`).
 */
export class SignalEngine {
  readonly #opts: SignalEngineOptions;
  readonly #log: Logger;
  readonly #defs = new Map<ScannerId, ScannerDefinition<any>>();
  readonly #states = new Map<ScannerId, ScannerState>();

  constructor(options: SignalEngineOptions) {
    this.#opts = options;
    this.#log = options.logger.child({ component: 'signals' });
  }

  register(def: ScannerDefinition<any>): void {
    this.#defs.set(def.id, def);
    this.#states.set(def.id, {
      pending: new Map(),
      active: new Map(),
      cooling: new Map(),
      recent: [],
      digest: [],
      digestPeriodStart: null,
      digestIntervalMs: 0,
      lastDigestAt: null,
      sends: [],
      budgetLimit: 0,
      dirty: true,
    });
  }

  /** Rebuilds active and cooling signals from the store, so a restart announces nothing twice. */
  async restore(now: number, maxCooldownMs: number): Promise<number> {
    const rows = await this.#opts.store.loadOpen(now - Math.max(maxCooldownMs, DAY_MS));
    let restored = 0;
    for (const dto of rows) {
      const st = this.#states.get(dto.scanner);
      if (!st) continue;
      const tracked: Tracked = {
        dto,
        notifiedValue: dto.value,
        notifiedAt: dto.lastSeenAt,
        persistedAt: dto.lastSeenAt,
        chain: Promise.resolve(),
        loud: dto.telegram.messageId !== null,
        candidate: {
          key: dto.key,
          exchange: dto.exchange,
          symbol: dto.symbol,
          asset: dto.asset,
          direction: dto.direction,
          value: dto.value,
          title: dto.title,
          data: dto.data,
          strength: 1,
        },
      };
      // Normal signals not yet listed in a digest go into the next one.
      if (dto.telegram.state === 'digest') st.digest.push(tracked);
      if (dto.status === 'active') st.active.set(dto.key, tracked);
      else if (dto.resolvedAt !== null && dto.resolvedAt >= now - maxCooldownMs) {
        st.cooling.set(dto.key, tracked);
        st.recent.push(dto);
      } else if (dto.telegram.state !== 'digest') continue;
      restored++;
      st.dirty = true;
    }
    for (const st of this.#states.values())
      st.recent.sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0));
    if (this.#opts.store.sentSince) {
      for (const { scanner, at } of await this.#opts.store.sentSince(now - DAY_MS))
        this.#states.get(scanner)?.sends.push(at);
    }
    return restored;
  }

  process(scanner: ScannerId, settings: CommonSettings, candidates: Candidate[], now: number): void {
    const def = this.#defs.get(scanner);
    const st = this.#states.get(scanner);
    if (!def || !st) throw new Error(`scanner ${scanner} not registered`);
    st.budgetLimit = settings.maxSignalsPerDay;
    const groupOf = def.scopeGroup?.bind(def);
    this.#adoptScope(st, settings.cooldownScope, groupOf);
    const seen = new Set<string>();
    for (const c of mergeByScope(candidates, settings.cooldownScope, groupOf)) {
      seen.add(c.key);
      const holdOnly = c.strength < 1;
      const active = st.active.get(c.key);
      if (active) {
        this.#update(def, settings, st, active, c, now);
        continue;
      }
      // Hysteresis: below the open threshold nothing opens or reopens.
      if (holdOnly) {
        st.pending.delete(c.key);
        continue;
      }
      const cooling = st.cooling.get(c.key);
      if (
        cooling &&
        cooling.dto.resolvedAt !== null &&
        now - cooling.dto.resolvedAt < settings.cooldownMinutes * 60_000
      ) {
        this.#reopen(def, settings, st, cooling, c, now);
        continue;
      }
      const pending = st.pending.get(c.key) ?? { since: now };
      st.pending.set(c.key, pending);
      if (now - pending.since >= settings.confirmSec * 1000) {
        st.pending.delete(c.key);
        this.#open(def, settings, st, c, now);
      }
    }
    for (const key of st.pending.keys()) if (!seen.has(key)) st.pending.delete(key);
    for (const [key, t] of st.active) {
      if (!seen.has(key) && now - t.dto.lastSeenAt >= settings.resolveAfterSec * 1000) {
        this.#resolve(def, settings, st, t, now);
      }
    }
    for (const [key, t] of st.cooling) {
      if (t.dto.resolvedAt !== null && now - t.dto.resolvedAt >= settings.cooldownMinutes * 60_000)
        st.cooling.delete(key);
    }
    this.#flushDigest(def, settings, st, now);
  }

  active(scanner: ScannerId): SignalDto[] {
    const st = this.#states.get(scanner);
    return st ? [...st.active.values()].map((t) => t.dto).sort((a, b) => b.firstSeenAt - a.firstSeenAt) : [];
  }

  recent(scanner: ScannerId): SignalDto[] {
    return this.#states.get(scanner)?.recent ?? [];
  }

  /** Daily budget and digest state for the scanner status. */
  delivery(scanner: ScannerId, now: number): Pick<ScannerStatusDto, 'budget' | 'digest'> {
    const st = this.#states.get(scanner);
    if (!st)
      return {
        budget: { used: 0, limit: 0, hit: false },
        digest: { pending: 0, nextAt: null, lastSentAt: null },
      };
    const used = this.#sendsInDay(st, now);
    return {
      budget: { used, limit: st.budgetLimit, hit: st.budgetLimit > 0 && used >= st.budgetLimit },
      digest: {
        pending: st.digest.length,
        nextAt:
          st.digestIntervalMs > 0 && st.digestPeriodStart !== null
            ? st.digestPeriodStart + st.digestIntervalMs
            : null,
        lastSentAt: st.lastDigestAt,
      },
    };
  }

  /** True once per change; the publisher uses it to write only what changed. */
  takeDirty(scanner: ScannerId): boolean {
    const st = this.#states.get(scanner);
    if (!st?.dirty) return false;
    st.dirty = false;
    return true;
  }

  /** Waits for every queued database write and notification (tests, shutdown). */
  async settle(): Promise<void> {
    const chains: Promise<void>[] = [];
    for (const st of this.#states.values()) {
      for (const t of [...st.active.values(), ...st.cooling.values(), ...st.digest]) chains.push(t.chain);
    }
    await Promise.all(chains);
  }

  // ---------------------------------------------------------------------------

  /**
   * Moves open and cooling signals whose key belongs to another cooldown scope (signals from
   * before Stage 7, or after the scope setting changed) to their key under the current scope, so
   * they continue instead of resolving and being announced again under the new key. When several
   * map to one key the oldest wins; the rest keep their key and resolve as usual.
   */
  #adoptScope(
    st: ScannerState,
    scope: CommonSettings['cooldownScope'],
    groupOf?: ScannerDefinition['scopeGroup'],
  ): void {
    if (scope === 'signal') return;
    for (const map of [st.active, st.cooling]) {
      const entries = [...map].sort(([, a], [, b]) => a.dto.firstSeenAt - b.dto.firstSeenAt);
      for (const [key, t] of entries) {
        const next = scopeKey(t.dto, scope, groupOf);
        if (next === key || st.active.has(next) || st.cooling.has(next)) continue;
        map.delete(key);
        t.dto.key = next;
        t.candidate = { ...t.candidate, key: next };
        map.set(next, t);
        st.dirty = true;
        this.#enqueue(t, () => this.#opts.store.update(t.dto));
      }
    }
  }

  #open(
    def: ScannerDefinition<any>,
    settings: CommonSettings,
    st: ScannerState,
    c: Merged,
    now: number,
  ): void {
    const { importance, reason } = importanceOf(c, settings);
    const dto: SignalDto = {
      id: '',
      scanner: def.id,
      key: c.key,
      exchange: c.exchange,
      symbol: c.symbol,
      asset: c.asset,
      direction: c.direction,
      title: c.title,
      value: c.value,
      peakValue: Math.abs(c.value),
      status: 'active',
      firstSeenAt: now,
      lastSeenAt: now,
      resolvedAt: null,
      updates: 0,
      reopens: 0,
      importance,
      importanceReason: reason,
      related: c.related,
      strength: c.strength,
      data: c.data,
      telegram: { state: 'queued', messageId: null, detail: null },
    };
    const t: Tracked = {
      dto,
      notifiedValue: c.value,
      notifiedAt: now,
      persistedAt: now,
      chain: Promise.resolve(),
      candidate: c,
      loud: false,
    };
    st.active.set(c.key, t);
    st.dirty = true;
    this.#log.info({ scanner: def.id, key: c.key, value: c.value, importance }, 'signal opened');
    try {
      this.#opts.onOpened?.(dto);
    } catch (err) {
      this.#log.error({ scanner: def.id, key: c.key, err: (err as Error).message }, 'onOpened hook failed');
    }
    this.#enqueue(t, async () => {
      dto.id = await this.#opts.store.insert(dto);
    });
    this.#deliver(def, settings, st, t, now);
  }

  /** Decides how a newly opened (or escalated) signal reaches Telegram, and queues it. */
  #deliver(
    def: ScannerDefinition<any>,
    settings: CommonSettings,
    st: ScannerState,
    t: Tracked,
    now: number,
  ): void {
    const dto = t.dto;
    const reason = settings.notifyTelegram
      ? this.#opts.notifier.unavailableReason(def.id)
      : 'Telegram notifications are switched off for this scanner';
    if (reason) {
      dto.telegram = { state: 'disabled', messageId: null, detail: reason };
      return;
    }
    const high = dto.importance === 'high';
    const budgetHit = st.budgetLimit > 0 && this.#sendsInDay(st, now) >= st.budgetLimit;
    if (high || (settings.normalDelivery === 'message' && !budgetHit)) {
      this.#sendMessage(def, st, t, now, !high);
      return;
    }
    if (settings.normalDelivery === 'none') {
      dto.telegram = {
        state: 'disabled',
        messageId: null,
        detail: 'normal importance: not sent (delivery setting)',
      };
      return;
    }
    if (settings.digestIntervalMinutes <= 0) {
      dto.telegram = {
        state: 'disabled',
        messageId: null,
        detail: budgetHit
          ? 'daily message budget reached and digest is off'
          : 'normal importance and digest is off',
      };
      return;
    }
    dto.telegram = {
      state: 'digest',
      messageId: null,
      detail: budgetHit && settings.normalDelivery === 'message' ? 'daily message budget reached' : null,
    };
    st.digest.push(t);
    this.#enqueue(t, () => this.#opts.store.update(dto));
  }

  #sendMessage(
    def: ScannerDefinition<any>,
    st: ScannerState,
    t: Tracked,
    now: number,
    silent: boolean,
  ): void {
    const dto = t.dto;
    dto.telegram = { state: 'queued', messageId: dto.telegram.messageId, detail: null };
    if (!silent) t.loud = true;
    st.sends.push(now);
    st.digest = st.digest.filter((x) => x !== t);
    const html = def.format(dto, this.#status(dto, now));
    this.#enqueue(t, async () => {
      try {
        const messageId = await this.#opts.notifier.send(def.id, html, { silent });
        this.#setTelegram(st, t, 'sent', messageId, null);
      } catch (err) {
        this.#setTelegram(st, t, 'failed', null, (err as Error).message);
      }
      await this.#opts.store.update(dto);
    });
  }

  #update(
    def: ScannerDefinition<any>,
    settings: CommonSettings,
    st: ScannerState,
    t: Tracked,
    c: Merged,
    now: number,
  ): void {
    const dto = t.dto;
    dto.lastSeenAt = now;
    dto.value = c.value;
    dto.title = c.title;
    dto.data = c.data;
    dto.exchange = c.exchange;
    dto.symbol = c.symbol;
    dto.direction = c.direction;
    dto.related = c.related;
    dto.peakValue = Math.max(dto.peakValue, Math.abs(c.value));
    const significant = def.significantChange
      ? def.significantChange(t.candidate, c, settings)
      : relativeChange(t.notifiedValue, c.value) >= settings.significantChangePct / 100;
    t.candidate = c;
    st.dirty = true;
    if (this.#escalate(def, settings, st, t, c, now)) return;
    if (significant && now - t.notifiedAt >= settings.minUpdateIntervalSec * 1000) {
      dto.updates++;
      t.notifiedValue = c.value;
      t.notifiedAt = now;
      t.persistedAt = now;
      this.#editMessage(def, st, t, now);
      this.#enqueue(t, () => this.#opts.store.update(dto));
    } else if (now - t.persistedAt >= PERSIST_EVERY_MS) {
      t.persistedAt = now;
      this.#enqueue(t, () => this.#opts.store.update(dto));
    }
  }

  /**
   * Normal → high while open (e.g. funding settlement is near, or more exchanges joined): a new
   * message with a notification, because an edit would not notify anyone. Importance never drops.
   */
  #escalate(
    def: ScannerDefinition<any>,
    settings: CommonSettings,
    st: ScannerState,
    t: Tracked,
    c: Merged,
    now: number,
  ): boolean {
    const dto = t.dto;
    if (dto.importance === 'high' || c.strength < 1) return false;
    const { importance, reason } = importanceOf(c, settings);
    if (importance !== 'high') return false;
    dto.importance = 'high';
    dto.importanceReason = reason;
    dto.updates++;
    t.notifiedValue = c.value;
    t.notifiedAt = now;
    t.persistedAt = now;
    this.#log.info({ scanner: def.id, key: dto.key, reason }, 'signal escalated to high');
    if (t.loud) this.#editMessage(def, st, t, now);
    else if (dto.telegram.state !== 'disabled') this.#sendMessage(def, st, t, now, false);
    else this.#deliver(def, settings, st, t, now);
    this.#enqueue(t, () => this.#opts.store.update(dto));
    return true;
  }

  #reopen(
    def: ScannerDefinition<any>,
    settings: CommonSettings,
    st: ScannerState,
    t: Tracked,
    c: Merged,
    now: number,
  ): void {
    st.cooling.delete(c.key);
    st.recent = st.recent.filter((r) => r !== t.dto);
    const dto = t.dto;
    Object.assign(dto, {
      status: 'active',
      resolvedAt: null,
      lastSeenAt: now,
      value: c.value,
      title: c.title,
      data: c.data,
      exchange: c.exchange,
      symbol: c.symbol,
      direction: c.direction,
      related: c.related,
    });
    dto.peakValue = Math.max(dto.peakValue, Math.abs(c.value));
    dto.reopens++;
    t.candidate = c;
    t.notifiedValue = c.value;
    t.notifiedAt = now;
    st.active.set(c.key, t);
    st.dirty = true;
    this.#log.info({ scanner: def.id, key: c.key }, 'signal reopened within cooldown');
    if (!this.#escalate(def, settings, st, t, c, now)) this.#editMessage(def, st, t, now);
    this.#enqueue(t, () => this.#opts.store.update(dto));
  }

  #resolve(
    def: ScannerDefinition<any>,
    settings: CommonSettings,
    st: ScannerState,
    t: Tracked,
    now: number,
  ): void {
    const dto = t.dto;
    dto.status = 'resolved';
    dto.resolvedAt = now;
    st.active.delete(dto.key);
    st.cooling.set(dto.key, t);
    st.recent.unshift(dto);
    if (st.recent.length > RECENT_LIMIT) st.recent.length = RECENT_LIMIT;
    st.dirty = true;
    this.#log.info({ scanner: def.id, key: dto.key }, 'signal resolved');
    if (settings.notifyResolved) this.#editMessage(def, st, t, now);
    this.#enqueue(t, () => this.#opts.store.update(dto));
  }

  /**
   * Sends the digest once per `digestIntervalMinutes`, aligned to the clock (e.g. on the hour):
   * one message listing the normal signals opened in the period, without notification sound.
   */
  #flushDigest(def: ScannerDefinition<any>, settings: CommonSettings, st: ScannerState, now: number): void {
    const interval = settings.digestIntervalMinutes * 60_000;
    st.digestIntervalMs = interval;
    if (interval <= 0) {
      st.digestPeriodStart = null;
      return;
    }
    const periodStart = Math.floor(now / interval) * interval;
    if (st.digestPeriodStart === null || st.digestPeriodStart > periodStart) {
      st.digestPeriodStart = periodStart;
      return;
    }
    if (periodStart === st.digestPeriodStart) return;
    const from = st.digestPeriodStart;
    st.digestPeriodStart = periodStart;
    const entries = st.digest.filter((t) => t.dto.telegram.state === 'digest');
    st.digest = [];
    if (entries.length === 0) return;
    st.lastDigestAt = now;
    st.dirty = true;
    const reason = settings.notifyTelegram ? this.#opts.notifier.unavailableReason(def.id) : 'switched off';
    if (reason) {
      for (const t of entries) {
        this.#setTelegram(st, t, 'disabled', null, `digest not sent: ${reason}`);
        this.#enqueue(t, () => this.#opts.store.update(t.dto));
      }
      return;
    }
    const html = formatDigest(
      def,
      entries.map((t) => t.dto),
      from,
      periodStart,
    );
    // Every entry's chain waits for its insert; the digest goes out once all are stored.
    const done = Promise.all(entries.map((t) => t.chain)).then(async () => {
      try {
        await this.#opts.notifier.send(def.id, html, { silent: true });
        for (const t of entries) this.#setTelegram(st, t, 'digested', null, null);
      } catch (err) {
        for (const t of entries)
          this.#setTelegram(st, t, 'failed', null, `digest: ${(err as Error).message}`);
      }
      await Promise.all(entries.map((t) => this.#opts.store.update(t.dto)));
    });
    for (const t of entries) {
      t.chain = done.catch((err: unknown) => {
        this.#log.error({ key: t.dto.key, err: (err as Error).message }, 'digest failed');
      });
    }
  }

  #sendsInDay(st: ScannerState, now: number): number {
    while (st.sends.length > 0 && st.sends[0]! <= now - DAY_MS) st.sends.shift();
    return st.sends.length;
  }

  #editMessage(def: ScannerDefinition<any>, st: ScannerState, t: Tracked, now: number): void {
    const dto = t.dto;
    if (dto.telegram.state !== 'sent' && dto.telegram.state !== 'queued') return;
    const html = def.format(dto, this.#status(dto, now));
    this.#enqueue(t, async () => {
      if (dto.telegram.messageId === null) return; // initial send failed or is not done
      try {
        await this.#opts.notifier.edit(def.id, dto.telegram.messageId, html);
      } catch (err) {
        this.#log.warn(
          { scanner: def.id, key: dto.key, err: (err as Error).message },
          'telegram edit failed',
        );
        this.#setTelegram(
          st,
          t,
          'sent',
          dto.telegram.messageId,
          `last edit failed: ${(err as Error).message}`,
        );
      }
    });
  }

  #setTelegram(
    st: ScannerState,
    t: Tracked,
    state: TelegramState,
    messageId: number | null,
    detail: string | null,
  ): void {
    t.dto.telegram = { state, messageId, detail };
    st.dirty = true;
  }

  #status(dto: SignalDto, now: number): FormatStatus {
    return {
      state: dto.status,
      firstSeenAt: dto.firstSeenAt,
      updatedAt: now,
      updates: dto.updates,
      importance: dto.importance,
      importanceReason: dto.importanceReason,
      related: dto.related,
    };
  }

  #enqueue(t: Tracked, task: () => Promise<void>): void {
    t.chain = t.chain.then(task).catch((err: unknown) => {
      this.#log.error({ key: t.dto.key, err: (err as Error).message }, 'signal task failed');
    });
  }
}

/** |next − previous| / max(|previous|, ε). */
export function relativeChange(previous: number, next: number): number {
  return Math.abs(next - previous) / Math.max(Math.abs(previous), 1e-9);
}

/** The signal key a candidate belongs to under a cooldown scope. */
export function scopeKey(
  c: Pick<Candidate, 'key' | 'asset' | 'exchange' | 'direction' | 'data'>,
  scope: CommonSettings['cooldownScope'],
  groupOf?: ScannerDefinition['scopeGroup'],
): string {
  if (scope === 'signal') return c.key;
  // A scanner that names the kind of finding keeps kinds apart (cascade vs exhausting, crowded
  // longs vs top traders leaning short); these are cross-exchange, so no exchange in the key.
  const group = groupOf?.(c) ?? null;
  if (group !== null) return `asset:${c.asset}:${group}`;
  // Cross-exchange findings (spread, funding arbitrage) carry the venue pair in their direction,
  // and the scanner reports one best pair per coin: a change of pair continues the same signal.
  if (c.exchange === null) return `asset:${c.asset}:pair`;
  const dir = c.direction ?? '';
  return scope === 'asset' ? `asset:${c.asset}:${dir}` : `asset:${c.asset}:${c.exchange ?? '-'}:${dir}`;
}

/**
 * Merges candidates that share a scope key into one: the strongest finding (one that can open
 * before one that only holds) is the primary; the others are listed as related findings.
 */
export function mergeByScope(
  candidates: readonly Candidate[],
  scope: CommonSettings['cooldownScope'],
  groupOf?: ScannerDefinition['scopeGroup'],
): Merged[] {
  const groups = new Map<string, Candidate[]>();
  for (const c of candidates) {
    const k = scopeKey(c, scope, groupOf);
    const g = groups.get(k);
    if (g) {
      if (!g.some((x) => x.key === c.key)) g.push(c);
    } else groups.set(k, [c]);
  }
  const out: Merged[] = [];
  for (const [key, group] of groups) {
    group.sort((a, b) => b.strength - a.strength);
    const primary = group[0]!;
    const forced = group.find((c) => c.forceHigh)?.forceHigh ?? null;
    // Capped at normal only when every merged finding is (one uncapped finding can make it high).
    const capped = group.every((c) => c.normalOnly) ? (primary.normalOnly ?? null) : null;
    out.push({
      ...primary,
      key,
      // A forced reason from any finding applies to the merged signal (e.g. one exchange's
      // funding settles soon).
      forceHigh: forced,
      normalOnly: capped,
      related: group.slice(1).map((c) => ({
        key: c.key,
        exchange: c.exchange,
        symbol: c.symbol,
        title: c.title,
        value: c.value,
      })),
      exchanges: new Set(group.map((c) => c.exchange).filter((e) => e !== null)).size,
    });
  }
  return out;
}

/** Importance of a merged candidate under the scanner's settings. */
export function importanceOf(
  c: Merged,
  s: Pick<CommonSettings, 'highStrength' | 'highMinExchanges'>,
): { importance: 'normal' | 'high'; reason: string | null } {
  if (c.forceHigh) return { importance: 'high', reason: c.forceHigh };
  if (c.normalOnly) return { importance: 'normal', reason: c.normalOnly };
  if (c.strength >= s.highStrength)
    return { importance: 'high', reason: `${c.strength.toFixed(1)}× the threshold` };
  if (s.highMinExchanges > 0 && c.exchanges >= s.highMinExchanges)
    return { importance: 'high', reason: `on ${c.exchanges} exchanges at once` };
  return { importance: 'normal', reason: null };
}

/** The digest message: normal signals opened in [from, to), newest last. */
export function formatDigest(
  def: ScannerDefinition<any>,
  signals: SignalDto[],
  from: number,
  to: number,
): string {
  const name = SCANNERS.find((s) => s.id === def.id)?.name ?? def.id;
  const head = `🗒 <b>${esc(name)} — digest</b> · ${utcTime(from).slice(0, 5)}–${utcTime(to).slice(0, 5)} UTC · ${signals.length} signal${signals.length === 1 ? '' : 's'} of normal importance`;
  const lines: string[] = [];
  let used = head.length;
  let shown = 0;
  for (const s of [...signals].sort((a, b) => a.firstSeenAt - b.firstSeenAt)) {
    const url = typeof s.data.url === 'string' ? s.data.url : null;
    const body = def.digestLine ? def.digestLine(s) : esc(s.title);
    const line = `• ${utcTime(s.firstSeenAt).slice(0, 5)} ${body}${url ? ` · ${link('open', url)}` : ''}${s.status === 'resolved' ? ' · <i>resolved</i>' : ''}`;
    if (used + line.length > DIGEST_MAX_CHARS) break;
    lines.push(line);
    used += line.length + 1;
    shown++;
  }
  if (shown < signals.length) lines.push(`… and ${signals.length - shown} more in the dashboard.`);
  return [head, ...lines, '<i>Analytical signals, not trading recommendations.</i>'].join('\n');
}
