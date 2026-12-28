import type { ExchangeId, Logger, ScannerId, SimTriggerKind } from '@mip/core';

/** One row of `sim_triggers`. */
export interface Trigger {
  id: string;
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
  data: Record<string, unknown>;
}

export interface TriggerSource {
  after(id: string, limit: number): Promise<Trigger[]>;
  newestId(): Promise<string>;
  loadCursor(): Promise<string | null>;
  saveCursor(id: string): Promise<void>;
}

const BATCH = 500;

/**
 * Reads the engine's triggers in id order from a stored position, so nothing is lost or handled twice
 * across restarts. Redis only wakes it up; it also looks once a second by itself.
 */
export class TriggerFeed {
  readonly #log: Logger;
  #cursor: string | null = null;
  #busy = false;
  #failing = false;

  constructor(
    private readonly source: TriggerSource,
    private readonly handle: (batch: readonly Trigger[]) => Promise<void>,
    logger: Logger,
  ) {
    this.#log = logger.child({ component: 'trigger-feed' });
  }

  /** First start ever: begin with new triggers, the past was not tradable. */
  async start(): Promise<void> {
    this.#cursor = await this.source.loadCursor();
    if (this.#cursor === null) {
      this.#cursor = await this.source.newestId();
      await this.source.saveCursor(this.#cursor);
    }
  }

  get cursor(): string | null {
    return this.#cursor;
  }

  async poll(): Promise<void> {
    if (this.#busy || this.#cursor === null) return;
    this.#busy = true;
    try {
      for (;;) {
        const batch = await this.source.after(this.#cursor, BATCH);
        if (batch.length === 0) break;
        // The position moves only after the intents are stored; a repeated batch creates none twice.
        await this.handle(batch);
        this.#cursor = batch[batch.length - 1]!.id;
        await this.source.saveCursor(this.#cursor);
        if (batch.length < BATCH) break;
      }
      if (this.#failing) this.#log.info('reading triggers works again');
      this.#failing = false;
    } catch (err) {
      if (!this.#failing) this.#log.warn({ err: (err as Error).message }, 'reading triggers failed');
      this.#failing = true;
    } finally {
      this.#busy = false;
    }
  }
}
