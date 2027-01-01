import { fillFeeUsd, legGrossUsd } from '@mip/analytics';
import type { ExchangeId, QuoteRate, SimLiveValue, StoredSimLive } from '@mip/core';
import type { Trade } from './model.js';
import { fxOf, quoteKey, type Quotes } from './quotes.js';
import { B6_PARAMS } from './strategies/funding-time.js';

const usd = (money: bigint) => Number(money) / 1e8;

/**
 * What closing a position now would leave: price result at the bid (long) or ask (short), less both
 * fees, plus the funding booked so far. The same figure the closed trade would show. Null when a leg has
 * no fresh price or no USDC rate.
 */
export function valueNow(
  t: Trade,
  quotes: Quotes,
  rate: QuoteRate | null,
  takerFee: (exchange: ExchangeId) => number,
  now: number,
): SimLiveValue | null {
  const exits: SimLiveValue['exits'] = [];
  let gross = 0;
  let exitFees = 0;
  for (const l of t.legs) {
    const q = quotes.get(quoteKey(l.exchange, l.symbol));
    const fx = fxOf(l.quote, rate, now);
    if (!q || fx === null) return null;
    const exit = { price: l.side === 1 ? q.bid : q.ask, fx, feeRate: takerFee(l.exchange) };
    exits.push(exit);
    gross += legGrossUsd(l.side, l.qty, l.open.price, exit.price, fx);
    exitFees += fillFeeUsd(l.qty, exit.price, fx, exit.feeRate);
  }
  const first = quotes.get(quoteKey(t.legs[0]!.exchange, t.legs[0]!.symbol))!;
  const fees = usd(t.fees) + exitFees;
  const funding = usd(t.funding);
  return {
    price: { last: first.last, bid: first.bid, ask: first.ask, at: now },
    pnl: { net: gross - fees + funding, gross, fees, funding, at: now },
    exits,
  };
}

/** Coins with a funding rate that strategy B6 acts on, and the next settlement among them. */
export function expensiveFunding(quotes: Quotes): StoredSimLive['expensive'] {
  if (quotes.size === 0) return null;
  const coins = new Set<string>();
  let next: number | null = null;
  for (const q of quotes.values()) {
    if (q.nextFundingTime === null || Math.abs(q.fundingRate ?? 0) < B6_PARAMS.minRate) continue;
    coins.add(q.assetId);
    next = next === null ? q.nextFundingTime : Math.min(next, q.nextFundingTime);
  }
  return { coins: coins.size, nextSettlementAt: next };
}

/** Values of all open positions; one whose prices went missing keeps its last value and its old time. */
export class LiveValues {
  #last = new Map<string, SimLiveValue>();

  update(
    trades: readonly Trade[],
    quotes: Quotes,
    rate: QuoteRate | null,
    takerFee: (exchange: ExchangeId) => number,
    now: number,
  ): StoredSimLive {
    const next = new Map<string, SimLiveValue>();
    for (const t of trades) {
      const v = valueNow(t, quotes, rate, takerFee, now) ?? this.#last.get(t.id);
      if (v) next.set(t.id, v);
    }
    this.#last = next;
    return { ts: now, values: Object.fromEntries(next), expensive: expensiveFunding(quotes) };
  }
}
