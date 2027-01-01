import type { CandleInterval, SimLivePosition } from '@mip/core/types';

/** Long and short of the same coin, on two exchanges or spot against perpetual; a hedged trade has BTC as its second leg. */
export const isPair = (p: Pick<SimLivePosition, 'legs'>): boolean =>
  p.legs.length === 2 && p.legs[0]!.asset === p.legs[1]!.asset;

/** Candle length that shows the planned holding time in a readable number of candles. */
export function candleInterval(p: Pick<SimLivePosition, 'openedAt' | 'expiresAt'>): CandleInterval {
  const hours = ((p.expiresAt ?? p.openedAt) - p.openedAt) / 3_600_000;
  return hours <= 5 ? '1m' : hours <= 30 ? '5m' : hours <= 75 ? '15m' : '1h';
}

/** (short − long) ÷ long in percent, only where both markets have a candle. */
export function gapSeries(
  long: readonly { openTime: number; close: number }[],
  short: readonly { openTime: number; close: number }[],
): { at: number; pct: number }[] {
  const other = new Map(short.map((c) => [c.openTime, c.close]));
  return long.flatMap((c) => {
    const s = other.get(c.openTime);
    return s === undefined || !(c.close > 0)
      ? []
      : [{ at: c.openTime, pct: ((s - c.close) / c.close) * 100 }];
  });
}
