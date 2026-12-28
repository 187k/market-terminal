import {
  detectionHash,
  type CommonSettings,
  type ExchangeId,
  type Logger,
  type ScannerId,
  type SimTriggerKind,
} from '@mip/core';
import type { Prisma, PrismaClient } from '@mip/db';
import type { Candidate, ScannerDefinition } from './scanners/types.js';

/**
 * Stage 8: findings for the demo-trading strategies (`sim_triggers`), recorded before the signal
 * engine merges them by coin or reopens an old signal inside its cooldown. Those rules exist to keep
 * Telegram quiet; a strategy needs every separate occurrence, with the data as it was then.
 *
 * A finding fires once its strength has been at least 1 for the scanner's `confirmSec`, and may fire
 * again only after it has been below `resolveRatio` for `resolveAfterSec` ("ended"). Signals, Telegram
 * and outcome tracking are not involved.
 */
export interface TriggerRow {
  at: number;
  scanner: ScannerId;
  kind: SimTriggerKind;
  findingKey: string;
  asset: string;
  exchange: ExchangeId | null;
  symbol: string | null;
  direction: string | null;
  value: number;
  strength: number;
  ageKnown: boolean;
  settingsHash: string;
  /** JSON text taken at the evaluation, so later changes to the object cannot reach it. */
  data: string;
}

export interface TriggerStore {
  /** Inserts in order; returns the newest id. */
  insert(rows: readonly TriggerRow[]): Promise<string>;
  /** Findings whose newest row since `since` is not "ended". */
  open(since: number): Promise<{ scanner: ScannerId; findingKey: string }[]>;
}

/** One finding of a candidate that is tracked on its own (Open Interest: one per window). */
export interface TriggerPart {
  key: string;
  strength: number;
  direction?: string | null;
  value?: number;
}

/** Scanners no strategy uses: Funding (B6 runs on a schedule) and Lead-lag (seconds, not tradable). */
const NOT_RECORDED: ReadonlySet<ScannerId> = new Set(['funding', 'lead-lag']);

/** Findings that fired before a restart are looked up this far back. */
const RESTORE_MS = 24 * 3_600_000;
/**
 * A finding that begins this soon after a start may have begun long before it: baselines are still
 * loading and nothing was watched. It is recorded with `ageKnown` false.
 */
export const WARMUP_MS = 120_000;
/** No evaluation for this long counts as a new start. */
const PAUSE_MS = 60_000;
/** Rows kept in memory while the database is down; the oldest are dropped beyond it. */
const MAX_BUFFERED = 5_000;

interface Finding {
  /** Strength ≥ 1 without a break since then; null = not at the moment. */
  since: number | null;
  fired: boolean;
  lastAliveAt: number;
  state: string | null;
  last: Omit<TriggerRow, 'at' | 'kind'>;
}

export class TriggerRecorder {
  readonly #store: TriggerStore;
  readonly #log: Logger;
  readonly #onStored: (newestId: string) => void;
  readonly #findings = new Map<ScannerId, Map<string, Finding>>();
  /** First evaluation after a start or a pause (sleeping PC), and the newest one, per scanner. */
  readonly #runs = new Map<ScannerId, { startedAt: number; lastAt: number }>();
  #restored = new Map<ScannerId, Set<string>>();
  #buffer: TriggerRow[] = [];
  #writing: Promise<void> | null = null;
  #failing = false;
  #dropped = 0;

  constructor(store: TriggerStore, logger: Logger, onStored: (newestId: string) => void = () => undefined) {
    this.#store = store;
    this.#log = logger.child({ component: 'sim-triggers' });
    this.#onStored = onStored;
  }

  /** Findings still open before the restart do not fire again just because the engine restarted. */
  async restore(now: number): Promise<number> {
    const rows = await this.#store.open(now - RESTORE_MS);
    this.#restored = new Map();
    for (const r of rows) {
      const set = this.#restored.get(r.scanner) ?? new Set<string>();
      set.add(r.findingKey);
      this.#restored.set(r.scanner, set);
    }
    return rows.length;
  }

  /** Called with every finished evaluation, before the signal engine sees the candidates. */
  record(
    def: ScannerDefinition<any>,
    settings: CommonSettings,
    candidates: readonly Candidate[],
    now: number,
  ): void {
    if (NOT_RECORDED.has(def.id)) return;
    let findings = this.#findings.get(def.id);
    if (!findings) this.#findings.set(def.id, (findings = new Map()));
    const confirmMs = settings.confirmSec * 1000;
    const run = this.#runs.get(def.id);
    const paused = !run || now - run.lastAt > Math.max(PAUSE_MS, 5 * def.intervalMs);
    const startedAt = paused ? now : run.startedAt;
    this.#runs.set(def.id, { startedAt, lastAt: now });
    let hash: string | null = null;
    const seen = new Set<string>();
    for (const c of candidates) {
      const parts = def.triggerParts?.(c, settings) ?? [{ key: c.key, strength: c.strength }];
      for (const p of parts) {
        if (p.strength < settings.resolveRatio || seen.has(p.key)) continue;
        seen.add(p.key);
        hash ??= detectionHash(settings as CommonSettings & Record<string, unknown>);
        const last: Finding['last'] = {
          scanner: def.id,
          findingKey: p.key,
          asset: c.asset,
          exchange: c.exchange,
          symbol: c.symbol,
          direction: p.direction === undefined ? c.direction : p.direction,
          value: p.value ?? c.value,
          strength: Number.isFinite(p.strength) ? p.strength : 1,
          ageKnown: true,
          settingsHash: hash,
          data: '',
        };
        const state = def.triggerState?.(c) ?? null;
        let f = findings.get(p.key);
        if (!f) {
          const before = this.#restored.get(def.id)?.delete(p.key) ?? false;
          f = { since: null, fired: before, lastAliveAt: now, state, last };
          findings.set(p.key, f);
        }
        f.lastAliveAt = now;
        const ageKnown = f.last.ageKnown;
        f.last = { ...last, ageKnown };
        if (p.strength < 1) {
          f.since = null;
          continue;
        }
        if (f.since === null) {
          f.since = now;
          if (!f.fired) f.last.ageKnown = now - startedAt >= WARMUP_MS;
        }
        if (!f.fired) {
          if (now - f.since >= confirmMs) {
            f.fired = true;
            f.state = state;
            this.#push({ ...f.last, at: now, kind: 'fired', data: JSON.stringify(c.data) });
          }
        } else if (state !== null && state !== f.state) {
          // Null = unknown right now (e.g. a TWAP wallet that is not followed): not a change.
          f.state = state;
          this.#push({ ...f.last, at: now, kind: 'updated', data: JSON.stringify(c.data) });
        }
      }
    }
    for (const [key, f] of findings) {
      if (seen.has(key)) continue;
      f.since = null;
      if (now - f.lastAliveAt < settings.resolveAfterSec * 1000) continue;
      if (f.fired) this.#push({ ...f.last, at: now, kind: 'ended', data: '{}' });
      findings.delete(key);
    }
    this.#flush();
  }

  async settle(): Promise<void> {
    while (this.#writing) await this.#writing;
  }

  #push(row: TriggerRow): void {
    this.#buffer.push(row);
    if (this.#buffer.length > MAX_BUFFERED) {
      this.#dropped += this.#buffer.length - MAX_BUFFERED;
      this.#buffer.splice(0, this.#buffer.length - MAX_BUFFERED);
    }
  }

  /** One write at a time, so ids are committed in order and a reader's cursor never skips a row. */
  #flush(): void {
    if (this.#writing || this.#buffer.length === 0) return;
    const rows = this.#buffer;
    this.#buffer = [];
    let ok = false;
    this.#writing = this.#store
      .insert(rows)
      .then((id) => {
        ok = true;
        if (this.#failing)
          this.#log.info({ dropped: this.#dropped }, 'writing simulator triggers works again');
        this.#failing = false;
        this.#dropped = 0;
        this.#onStored(id);
      })
      .catch((err: Error) => {
        if (!this.#failing) this.#log.warn({ err: err.message }, 'writing simulator triggers failed');
        this.#failing = true;
        this.#buffer = [...rows, ...this.#buffer].slice(-MAX_BUFFERED);
      })
      .finally(() => {
        this.#writing = null;
        // Rows that arrived meanwhile; after a failure the next evaluation tries again.
        if (ok) this.#flush();
      });
  }
}

export function prismaTriggerStore(prisma: PrismaClient): TriggerStore {
  return {
    async insert(rows) {
      // One INSERT gives ids in row order.
      const created = await prisma.simTrigger.createManyAndReturn({
        data: rows.map((r) => ({
          ...r,
          at: new Date(r.at),
          data: JSON.parse(r.data) as Prisma.InputJsonValue,
        })),
        select: { id: true },
      });
      return created.reduce((m, r) => (r.id > m ? r.id : m), 0n).toString();
    },
    async open(since) {
      const rows = await prisma.$queryRaw<{ scanner: string; findingKey: string; kind: string }[]>`
        SELECT DISTINCT ON ("scanner", "findingKey") "scanner", "findingKey", "kind"
        FROM "sim_triggers" WHERE "at" >= ${new Date(since)}
        ORDER BY "scanner", "findingKey", "id" DESC`;
      return rows
        .filter((r) => r.kind !== 'ended')
        .map((r) => ({ scanner: r.scanner as ScannerId, findingKey: r.findingKey }));
    },
  };
}
