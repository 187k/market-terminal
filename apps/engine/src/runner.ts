import type { Logger, ScannerId, ScannerStatusDto } from '@mip/core';
import type { EvaluationResult, ScannerDefinition } from './scanners/types.js';
import type { SettingsStore } from './settings.js';
import type { SignalEngine } from './signals.js';
import { viewForTiers, type MarketView } from './view.js';

interface RunState {
  lastRunAt: number | null;
  lastRunMs: number | null;
  evaluated: number;
  candidates: number;
  warnings: string[];
  error: string | null;
}

export interface RunnerOptions {
  scanners: ScannerDefinition<any>[];
  engine: SignalEngine;
  settings: SettingsStore;
  telegramStatus: (id: ScannerId) => { state: 'ok' | 'disabled' | 'error'; detail: string | null };
  logger: Logger;
  /** Every finished evaluation, before the signal engine merges the candidates (Stage 8 triggers). */
  onEvaluated?: (
    def: ScannerDefinition<any>,
    settings: ReturnType<SettingsStore['get']>['settings'],
    candidates: EvaluationResult['candidates'],
    now: number,
  ) => void;
}

/**
 * Runs each enabled scanner on its own interval against the current market view and feeds
 * the results to the signal engine. A scanner that throws is reported, never stops the others.
 */
export class ScannerRunner {
  readonly #opts: RunnerOptions;
  readonly #log: Logger;
  readonly #state = new Map<ScannerId, RunState>();
  readonly #inFlight = new Map<ScannerId, Promise<void>>();
  #viewProblem: string | null = null;

  constructor(options: RunnerOptions) {
    this.#opts = options;
    this.#log = options.logger.child({ component: 'runner' });
    for (const s of options.scanners) {
      this.#state.set(s.id, {
        lastRunAt: null,
        lastRunMs: null,
        evaluated: 0,
        candidates: 0,
        warnings: [],
        error: null,
      });
    }
  }

  get scanners(): ScannerDefinition<any>[] {
    return this.#opts.scanners;
  }

  /**
   * Starts every scanner that is due. A scanner whose evaluation waits for I/O (order books for
   * Spread and Carry, database reads for Open Interest) finishes in the background: the 1-second
   * scanners (Fair Price, Lead-lag) must not wait seconds behind an order-book request (seen live
   * after the Phase 4 universe doubled: Spread runs of 1–5 s stretched every tick). Each scanner has
   * at most one evaluation in flight, so its results reach the signal engine in order.
   */
  async tick(view: MarketView, now: number): Promise<void> {
    // Nothing is evaluated (and open signals are left as they are) until the view is complete.
    this.#viewProblem = view.unusable ?? null;
    if (this.#viewProblem) return;
    for (const def of this.#opts.scanners) {
      if (this.#inFlight.has(def.id)) continue;
      const st = this.#state.get(def.id)!;
      const cfg = this.#opts.settings.get(def.id);
      if (st.lastRunAt !== null && now - st.lastRunAt < def.intervalMs) continue;
      if (!cfg.enabled) {
        // A switched-off scanner finds nothing, so its open signals resolve after the usual
        // resolveAfterSec instead of staying "active" until it is switched back on.
        if (this.#opts.engine.active(def.id).length > 0)
          this.#opts.engine.process(def.id, cfg.settings, [], now);
        st.lastRunAt = now;
        continue;
      }
      const started = performance.now();
      st.lastRunAt = now;
      let result: EvaluationResult | Promise<EvaluationResult>;
      try {
        result = def.evaluate(viewForTiers(view, cfg.settings.tiers), cfg.settings, now);
      } catch (err) {
        this.#fail(def, st, err, started);
        continue;
      }
      if (result instanceof Promise) {
        const run = result
          .then(
            (r) => this.#apply(def, cfg, st, r, now, started),
            (err: unknown) => this.#fail(def, st, err, started),
          )
          .finally(() => this.#inFlight.delete(def.id));
        this.#inFlight.set(def.id, run);
      } else this.#apply(def, cfg, st, result, now, started);
    }
  }

  /** Resolves when no evaluation is running in the background (shutdown, tests). */
  async settle(): Promise<void> {
    while (this.#inFlight.size > 0) await Promise.all(this.#inFlight.values());
  }

  #apply(
    def: ScannerDefinition<any>,
    cfg: ReturnType<SettingsStore['get']>,
    st: RunState,
    result: EvaluationResult,
    now: number,
    started: number,
  ): void {
    try {
      this.#opts.onEvaluated?.(def, cfg.settings, result.candidates, now);
    } catch (err) {
      // The demo-trading record must never hold up a signal.
      this.#log.error({ scanner: def.id, err }, 'recording triggers failed');
    }
    try {
      this.#opts.engine.process(def.id, cfg.settings, result.candidates, now);
      Object.assign(st, {
        evaluated: result.evaluated,
        candidates: result.candidates.length,
        warnings: [
          ...cfg.problems.map((p) => `invalid stored setting, default used: ${p}`),
          ...result.warnings,
        ],
        error: null,
      });
    } catch (err) {
      this.#fail(def, st, err, started);
      return;
    }
    st.lastRunMs = Math.round((performance.now() - started) * 10) / 10;
  }

  #fail(def: ScannerDefinition<any>, st: RunState, err: unknown, started: number): void {
    st.error = (err as Error).message;
    st.lastRunMs = Math.round((performance.now() - started) * 10) / 10;
    this.#log.error({ scanner: def.id, err }, 'scanner failed');
  }

  statuses(
    counts: Map<string, { count: number; last: number | null }>,
    now = Date.now(),
  ): ScannerStatusDto[] {
    return this.#opts.scanners.map((def) => {
      const st = this.#state.get(def.id)!;
      const cfg = this.#opts.settings.get(def.id);
      const delivery = this.#opts.engine.delivery(def.id, now);
      const telegram = cfg.settings.notifyTelegram
        ? this.#opts.telegramStatus(def.id)
        : { state: 'disabled' as const, detail: 'switched off in the scanner settings' };
      return {
        id: def.id,
        enabled: cfg.enabled,
        lastRunAt: st.lastRunAt,
        lastRunMs: st.lastRunMs,
        evaluated: st.evaluated,
        candidates: st.candidates,
        active: this.#opts.engine.active(def.id).length,
        signals24h: counts.get(def.id)?.count ?? 0,
        lastSignalAt: counts.get(def.id)?.last ?? null,
        telegram,
        ...delivery,
        warnings: [
          ...(this.#viewProblem ? [`not running: ${this.#viewProblem}`] : []),
          ...st.warnings,
          ...(delivery.budget.hit
            ? [
                `daily Telegram budget reached (${delivery.budget.used}/${delivery.budget.limit} messages in 24 h): normal signals go to the digest`,
              ]
            : []),
        ],
        error: st.error,
      };
    });
  }
}
