import { describe, expect, it } from 'vitest';
import { basisPct, spotCarry } from './spot-carry.js';

const H = 3_600_000;
const perp = { rate: 0.001, intervalHours: 8, nextFundingTime: 2 * H, persistence: 1 as number | null };
const x = {
  perp,
  spotBid: 99.9,
  spotAsk: 100,
  perpBid: 100.5,
  perpAsk: 100.6,
  spotFee: 0.001,
  perpFee: 0.0005,
  horizons: [3, 9],
  now: 0,
};

describe('spotCarry', () => {
  it('takes the better horizon and subtracts four fees and both spreads', () => {
    const r = spotCarry(x)!;
    expect(r.settlements).toBe(9);
    expect(r.endsAt).toBe(2 * H + 8 * 8 * H);
    expect(r.expectedPct).toBeCloseTo(0.9, 9);
    expect(r.costs.feesPct).toBeCloseTo(0.3, 9);
    // The premium of the perpetual is earned on entry and given back on exit: only the spreads remain.
    expect(r.costs.entryPct + r.costs.exitPct).toBeCloseTo(-0.2, 9);
    expect(r.netPct).toBeCloseTo(0.9 - 0.3 - 0.2, 9);
  });

  it('counts later settlements only as often as the sign held before', () => {
    expect(spotCarry({ ...x, perp: { ...perp, persistence: 0.5 } })!.expectedPct).toBeCloseTo(0.5, 9);
    expect(spotCarry({ ...x, perp: { ...perp, persistence: null } })!.expectedPct).toBeCloseTo(0.1, 9);
  });

  it('is no trade with zero or negative funding, or without prices', () => {
    for (const rate of [0, -0.001]) expect(spotCarry({ ...x, perp: { ...perp, rate } })).toBeNull();
    expect(spotCarry({ ...x, spotAsk: 0 })).toBeNull();
  });
});

describe('basisPct', () => {
  it('is relative to spot and unknown without it', () => {
    expect(basisPct(101, 100)).toBeCloseTo(1, 9);
    expect(basisPct(101, 0)).toBeNull();
  });
});
