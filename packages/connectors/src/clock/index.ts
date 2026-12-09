/**
 * Server time from Bybit `GET /v5/market/time` [D]: `result.timeMicro` (string, µs), with the
 * envelope's `time` (ms) as fallback. Microseconds fit a double exactly; `timeNano` does not.
 */
export function parseBybitServerTime(body: unknown): number {
  const b = body as { retCode?: number; retMsg?: string; time?: number; result?: { timeMicro?: string } };
  if (b?.retCode !== 0) throw new Error(`bybit server time: retCode ${b?.retCode} ${b?.retMsg ?? ''}`.trim());
  const micro = Number(b.result?.timeMicro);
  if (Number.isFinite(micro) && micro > 0) return micro / 1000;
  if (typeof b.time === 'number' && b.time > 0) return b.time;
  throw new Error('bybit server time: no time in response');
}
