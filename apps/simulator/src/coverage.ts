const MINUTE = 60_000;

export interface CoverageStore {
  addCoverage(minute: number, ticks: number, freshExchanges: number): Promise<void>;
}

/** Counts the one-second checks of each minute: the share of time in which results could be trusted. */
export class Coverage {
  #minute: number | null = null;
  #ticks = 0;
  #fresh = 0;

  constructor(private readonly store: CoverageStore) {}

  /** Returns the write of a finished minute, if there is one. */
  tick(now: number, freshExchanges: number): Promise<void> | null {
    const minute = Math.floor(now / MINUTE) * MINUTE;
    let write: Promise<void> | null = null;
    if (this.#minute !== null && minute !== this.#minute && this.#ticks > 0)
      write = this.store.addCoverage(this.#minute, this.#ticks, this.#fresh / this.#ticks);
    if (minute !== this.#minute) {
      this.#minute = minute;
      this.#ticks = 0;
      this.#fresh = 0;
    }
    this.#ticks++;
    this.#fresh += freshExchanges;
    return write;
  }
}
