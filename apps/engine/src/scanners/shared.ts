import { flowWindow, median, pctDiff, sampleAt } from '@mip/analytics';
import type { FlowBook } from '../flow-book.js';
import type { HistoryPoint, SnapshotHistory } from '../history.js';
import { val, type ViewRow } from '../view.js';

/** Snapshots are written once a minute: a point within this of the target time counts. */
export const POINT_TOLERANCE_MS = 90_000;

/**
 * Percent change of a live field against the stored snapshot nearest `now − agoMs` (within
 * POINT_TOLERANCE_MS); null without a fresh live value or a stored point near that time.
 */
export function changeSince(
  history: Pick<SnapshotHistory, 'series'>,
  row: ViewRow,
  field: 'last' | 'openInterest' | 'mark',
  agoMs: number,
  now: number,
): { before: number; now: number; pct: number } | null {
  const live = val(row.fields[field]);
  if (live === null) return null;
  const pts = history
    .series(row.exchange, row.symbol)
    .map((p: HistoryPoint) => ({ ts: p.ts, value: p[field] }))
    .filter((p): p is { ts: number; value: number } => p.value !== null);
  const s = sampleAt(pts, now - agoMs, POINT_TOLERANCE_MS);
  if (!s) return null;
  const pct = pctDiff(live, s.value);
  return pct === null ? null : { before: s.value, now: live, pct };
}

/** Median change of a field across rows (each against its own history); count of rows behind it. */
export function medianChange(
  history: Pick<SnapshotHistory, 'series'>,
  rows: readonly ViewRow[],
  field: 'last' | 'openInterest' | 'mark',
  agoMs: number,
  now: number,
): { pct: number | null; n: number } {
  const xs = rows
    .map((r) => changeSince(history, r, field, agoMs, now)?.pct)
    .filter((v): v is number => v != null);
  return { pct: median(xs), n: xs.length };
}

/**
 * Taker buys minus sells in USD over the last `minutes` completed minutes, summed over rows from the
 * full trade flow (base units × the live last price ÷ multiplier is not needed: price and size are
 * both per contract base unit). Null with the reason when a row's window is not fully recorded.
 */
export function cvdUsd(
  flow: Pick<FlowBook, 'minutes'> | null,
  rows: readonly ViewRow[],
  minutes: number,
  now: number,
): { usd: number | null; note: string | null } {
  if (!flow) return { usd: null, note: 'trade flow loading' };
  const end = Math.floor(now / 60_000) * 60_000;
  const from = end - minutes * 60_000;
  let sum = 0;
  const gaps: string[] = [];
  for (const r of rows) {
    const last = val(r.fields.last);
    const w = flowWindow(flow.minutes(r.exchange, r.symbol), from, end);
    if (!w.complete || last === null) {
      gaps.push(r.exchange);
      continue;
    }
    sum += w.cvd * last;
  }
  if (gaps.length === rows.length) return { usd: null, note: 'trade flow not recorded for the whole window' };
  return {
    usd: sum,
    note: gaps.length ? `without ${gaps.join(', ')} (flow not recorded for the whole window)` : null,
  };
}
