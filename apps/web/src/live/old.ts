import type { SimLiveDto } from '@mip/core/types';

/**
 * The last answer after the connection broke: positions keep their last value, shown grey with its age,
 * but no sum of them, and no state of the simulator or an exchange, is presented as current any more.
 */
export function asOld(d: SimLiveDto): SimLiveDto {
  return {
    ...d,
    simulator: { ...d.simulator, running: null },
    exchanges: d.exchanges.map((e) => ({ ...e, state: 'down', detail: 'No connection to the server.' })),
    totals: { ...d.totals, openNet: null, openStale: d.totals.open },
    strategies: d.strategies.map((s) => ({ ...s, openNet: null, openStale: s.open })),
    positions: d.positions.map((p) => ({ ...p, stale: true })),
  };
}
