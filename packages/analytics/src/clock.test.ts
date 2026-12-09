import { describe, expect, it } from 'vitest';
import { bestClockOffset, clockOffset } from './clock.js';

describe('clock offset', () => {
  it('assumes the server stamped the response halfway through the round trip', () => {
    // Local clock 250 ms behind: sent at 1000 local (= 1250 server), 40 ms round trip.
    expect(clockOffset({ sentAt: 1000, serverTime: 1270, receivedAt: 1040 })).toEqual({
      offsetMs: 250,
      rttMs: 40,
      measuredAt: 1040,
    });
    // Local clock ahead → negative offset.
    expect(clockOffset({ sentAt: 1000, serverTime: 900, receivedAt: 1020 })?.offsetMs).toBe(-110);
  });

  it('rejects inconsistent samples', () => {
    expect(clockOffset({ sentAt: 1000, serverTime: 1000, receivedAt: 999 })).toBeNull();
    expect(clockOffset({ sentAt: 1000, serverTime: Number.NaN, receivedAt: 1001 })).toBeNull();
  });

  it('prefers the sample with the shortest round trip', () => {
    const best = bestClockOffset([
      { sentAt: 0, serverTime: 400, receivedAt: 300 }, // rtt 300, offset 250
      { sentAt: 1000, serverTime: 1260, receivedAt: 1020 }, // rtt 20, offset 250
      { sentAt: 2000, serverTime: 2000, receivedAt: 1990 }, // invalid
    ]);
    expect(best).toEqual({ offsetMs: 250, rttMs: 20, measuredAt: 1020 });
    expect(bestClockOffset([])).toBeNull();
  });
});
