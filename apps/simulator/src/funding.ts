import { fundingUsd, toMoney } from '@mip/analytics';
import type { Logger, QuoteRate } from '@mip/core';
import type { PendingFunding, SimStore } from './model.js';
import { fxOf } from './quotes.js';

const MINUTE = 60_000;
/** Settlement times are rounded to the second in the history; the live schedule may differ slightly. */
const TOLERANCE_MS = MINUTE;
/** The collector publishes a settlement 2–10 minutes after it, and retries every 30 minutes. */
const FINAL_AFTER_MS = 10 * MINUTE;
/** A settlement still unknown after this stays out of the result, and the trade says so. */
const MISSING_AFTER_MS = 48 * 3_600_000;

export interface FundingOptions {
  store: SimStore;
  rate: () => QuoteRate | null;
  onBooked: (accountId: number, tradeId: string, legId: string, amount: bigint) => void;
  logger: Logger;
}

/**
 * Books funding from the exchanges' settled rates (`funding_settlements`), never from the live
 * estimate: until a settlement is published it stays pending and the trade's result provisional.
 */
export class FundingBooker {
  readonly #log: Logger;

  constructor(private readonly o: FundingOptions) {
    this.#log = o.logger.child({ component: 'funding' });
  }

  async run(now: number): Promise<void> {
    for (const p of await this.o.store.pendingFunding()) await this.#book(p, now);
    await this.#finalize(now);
  }

  async #book(p: PendingFunding, now: number): Promise<void> {
    const { store } = this.o;
    const found = (
      await store.settlements(p.exchange, p.symbol, p.settleAt - TOLERANCE_MS, p.settleAt + TOLERANCE_MS)
    ).sort((a, b) => Math.abs(a.at - p.settleAt) - Math.abs(b.at - p.settleAt))[0];
    if (!found) {
      // A later settlement is known and this one is not: the exchange changed its schedule.
      const last = await store.lastSettlement(p.exchange, p.symbol);
      if (last !== null && last > p.settleAt + TOLERANCE_MS) await store.dropFunding(p.id);
      else if (now - p.settleAt > MISSING_AFTER_MS) await store.missFunding(p);
      return;
    }
    const fx = fxOf(p.quote, this.o.rate(), now);
    if (fx === null) return;
    const before = found.mark === null ? await store.markBefore(p.exchange, p.symbol, p.settleAt) : null;
    const mark = found.mark ?? before?.mark ?? null;
    if (mark === null) {
      if (now - p.settleAt > MISSING_AFTER_MS) await store.missFunding(p);
      return;
    }
    const amount = toMoney(fundingUsd(p.side, p.qty, p.multiplier, found.rate, mark, fx));
    const booked = await store.bookFunding(p, {
      rate: found.rate,
      mark,
      markSource: found.mark !== null ? 'exchange' : before!.source,
      fx,
      amount,
    });
    if (booked) this.o.onBooked(p.accountId, p.tradeId, p.legId, amount);
  }

  /** A closed trade is final once every settlement in its holding period is booked. */
  async #finalize(now: number): Promise<void> {
    const { store } = this.o;
    for (const t of await store.provisionalTrades()) {
      if (t.pending > 0 || now - t.closedAt < FINAL_AFTER_MS) continue;
      // Settlements the live schedule did not announce (the interval got shorter meanwhile).
      const extra: { legId: string; settleAt: number }[] = [];
      for (const l of t.legs) {
        // Spot has no funding; its symbol may be the one of the perpetual.
        if (l.market === 'spot') continue;
        const all = await store.settlements(l.exchange, l.symbol, t.openedAt + 1, t.closedAt);
        for (const s of all)
          if (!l.known.some((k) => Math.abs(k - s.at) <= TOLERANCE_MS))
            extra.push({ legId: l.id, settleAt: s.at });
      }
      if (extra.length > 0) {
        await store.addFunding(extra);
        continue;
      }
      await store.finalize(t.id, t.missing > 0);
      this.#log.debug({ trade: t.id }, 'virtual trade final');
    }
  }
}
