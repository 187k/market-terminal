/** One round trip to an exchange's server-time endpoint. */
export interface ClockSample {
  /** Local clock when the request was sent, ms. */
  sentAt: number;
  /** Server time in the response, ms. */
  serverTime: number;
  /** Local clock when the response arrived, ms. */
  receivedAt: number;
}

export interface ClockOffsetEstimate {
  /**
   * Server time minus local time, ms, assuming the server stamped the response halfway through
   * the round trip (NTP-style). Positive: the local clock is behind the exchange.
   */
  offsetMs: number;
  /** Round-trip time, ms. The estimate is off by at most rttMs / 2. */
  rttMs: number;
  /** Local time of the sample the estimate comes from. */
  measuredAt: number;
}

/** Offset estimate from one round trip; null if the sample is inconsistent (negative RTT, NaN). */
export function clockOffset(s: ClockSample): ClockOffsetEstimate | null {
  const rtt = s.receivedAt - s.sentAt;
  if (!Number.isFinite(rtt) || !Number.isFinite(s.serverTime) || rtt < 0) return null;
  return { offsetMs: s.serverTime - (s.sentAt + s.receivedAt) / 2, rttMs: rtt, measuredAt: s.receivedAt };
}

/**
 * Best estimate from several round trips: the one with the shortest round trip, since its
 * error bound (rtt / 2) is the tightest. Null when no sample is usable.
 */
export function bestClockOffset(samples: readonly ClockSample[]): ClockOffsetEstimate | null {
  let best: ClockOffsetEstimate | null = null;
  for (const s of samples) {
    const e = clockOffset(s);
    if (e && (!best || e.rttMs < best.rttMs)) best = e;
  }
  return best;
}
