import type { ExchangeId } from '@mip/core';

/**
 * Runs history requests one at a time per exchange, with a pause between tasks, so a backfill of
 * a hundred instruments never bursts. The shared rate limiters still enforce the hard limits; this
 * keeps the background jobs from taking the whole budget the live connectors also use.
 */
export class RequestPacer {
  readonly #tails = new Map<ExchangeId, Promise<void>>();
  #stopped = false;

  constructor(
    private readonly gapsMs: Partial<Record<ExchangeId, number>>,
    private readonly defaultGapMs = 200,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms).unref()),
  ) {}

  /** Queues `task` behind the exchange's earlier tasks. Rejects without running after `stop()`. */
  run<T>(exchange: ExchangeId, task: () => Promise<T>): Promise<T> {
    const prev = this.#tails.get(exchange) ?? Promise.resolve();
    const result = prev.then(async () => {
      if (this.#stopped) throw new Error('history requests stopped');
      try {
        return await task();
      } finally {
        await this.sleep(this.gapsMs[exchange] ?? this.defaultGapMs);
      }
    });
    this.#tails.set(
      exchange,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }

  stop(): void {
    this.#stopped = true;
  }
}

/** Unix ms → key of one instrument in the history jobs. */
export const instrumentKey = (exchange: string, symbol: string) => `${exchange}:${symbol}`;
