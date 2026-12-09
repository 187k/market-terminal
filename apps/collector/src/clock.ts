import { bestClockOffset, type ClockSample } from '@mip/analytics';
import { createPublicRestClient, parseBybitServerTime, type RestClient } from '@mip/connectors';
import type { ClockOffsetHealth, ExchangeId, Logger, Now } from '@mip/core';

/** Samples kept; the estimate uses the one with the shortest round trip. */
const KEEP_SAMPLES = 5;
/** Samples older than this are not used (the local clock may have been corrected since). */
const SAMPLE_MAX_AGE_MS = 10 * 60_000;

/**
 * Measures the local clock's offset to Bybit server time (Stage 7, task 0.2). One light
 * public request per `probe()`, through the shared `bybit/rest` limiter; skipped while Bybit
 * REST is paused (ban or rate limit), never retried.
 */
export class ClockProbe {
  readonly reference: ExchangeId = 'bybit';
  readonly #client: RestClient;
  readonly #now: Now;
  readonly #samples: ClockSample[] = [];
  #error: string | null = null;

  constructor(logger: Logger, options: { client?: RestClient; now?: Now } = {}) {
    this.#client = options.client ?? createPublicRestClient('bybit', logger.child({ component: 'clock' }));
    this.#now = options.now ?? Date.now;
  }

  async probe(): Promise<void> {
    const paused = this.#client.health().pausedUntil;
    if (paused) {
      this.#error = `Bybit REST paused until ${new Date(paused).toISOString()}`;
      return;
    }
    try {
      const sentAt = this.#now();
      const body = await this.#client.get('/v5/market/time', undefined, { priority: 'low', retry: false });
      const receivedAt = this.#now();
      this.#samples.push({ sentAt, serverTime: parseBybitServerTime(body), receivedAt });
      if (this.#samples.length > KEEP_SAMPLES) this.#samples.shift();
      this.#error = null;
    } catch (err) {
      this.#error = (err as Error).message;
    }
  }

  health(): ClockOffsetHealth {
    const now = this.#now();
    const best = bestClockOffset(this.#samples.filter((s) => now - s.receivedAt <= SAMPLE_MAX_AGE_MS));
    return {
      reference: this.reference,
      offsetMs: best ? Math.round(best.offsetMs) : null,
      rttMs: best ? Math.round(best.rttMs) : null,
      measuredAt: best?.measuredAt ?? null,
      error: this.#error,
    };
  }
}
