import { crowdedSide, funding24h, latestZ, medianMad, shareDivergence, type ZScore } from '@mip/analytics';
import {
  LONG_SHORT_SOURCES,
  type CrowdData,
  type CrowdExchangeData,
  type CrowdSettings,
  type CrowdShareData,
  type LongShortKind,
} from '@mip/core';
import { esc, exchangeName, footer, link, pct } from '../format.js';
import type { SnapshotHistory } from '../history.js';
import type { LongShortBook } from '../long-short-book.js';
import { val, type MarketView, type ViewRow } from '../view.js';
import { changeSince } from './shared.js';
import {
  passesCommonFilters,
  type Candidate,
  type EvaluationResult,
  type ScannerDefinition,
} from './types.js';

export interface CrowdDeps {
  book: Pick<LongShortBook, 'series' | 'loadedAt'>;
  history: Pick<SnapshotHistory, 'series'>;
}

const note = (z: ZScore): 'warming_up' | 'no_variation' | null => (z.available ? null : z.reason);

function share(
  book: CrowdDeps['book'],
  row: ViewRow,
  kind: LongShortKind,
  s: CrowdSettings,
  now: number,
): CrowdShareData | null {
  const pts = book.series(row.exchange, row.symbol, kind);
  const last = pts[pts.length - 1];
  if (!last || now - last.ts > s.maxDataAgeMinutes * 60_000) return null;
  const z = latestZ(
    pts.map((p) => p.longShare),
    s.minBaselineHours,
  );
  return {
    longShare: last.longShare,
    ratio: last.ratio,
    ts: last.ts,
    z: z.available ? z.z : null,
    zNote: note(z),
    median: medianMad(pts.slice(0, -1).map((p) => p.longShare))?.median ?? null,
  };
}

interface Row {
  data: CrowdExchangeData;
  crowded: 'long' | 'short' | null;
  crowdStrength: number;
  divSide: 'long' | 'short' | null;
  divStrength: number;
}

function exchangeRow(row: ViewRow, s: CrowdSettings, deps: CrowdDeps, now: number): Row | null {
  if (!LONG_SHORT_SOURCES[row.exchange]) return null;
  const accounts = share(deps.book, row, 'accounts', s, now);
  const topAccounts = share(deps.book, row, 'top_accounts', s, now);
  const topPositions = share(deps.book, row, 'top_positions', s, now);
  if (!accounts && !topPositions) return null;
  const r = val(row.fields.fundingRate);
  const iv = val(row.fields.fundingIntervalHours);
  const f24 = r === null || iv === null ? null : funding24h(r, iv);
  const oi = changeSince(deps.history, row, 'openInterest', s.oiWindowHours * 3_600_000, now)?.pct ?? null;
  let divergence: CrowdExchangeData['divergence'] = null;
  let divSide: Row['divSide'] = null;
  let divStrength = 0;
  if (accounts && topPositions) {
    const d = shareDivergence(
      deps.book.series(row.exchange, row.symbol, 'top_positions'),
      deps.book.series(row.exchange, row.symbol, 'accounts'),
    );
    const z = latestZ(
      d.map((x) => x.value),
      s.minBaselineHours,
    );
    const value = topPositions.longShare - accounts.longShare;
    divergence = { value, z: z.available ? z.z : null, zNote: note(z) };
    if (z.available && Math.sign(z.z) === Math.sign(value) && s.minDivergencePct > 0) {
      divSide = value > 0 ? 'long' : 'short';
      divStrength = Math.min(
        Math.abs(z.z) / s.divergenceZThreshold,
        (Math.abs(value) * 100) / s.minDivergencePct,
      );
    }
  }
  let crowded: Row['crowded'] = null;
  let crowdStrength = 0;
  if (accounts?.z != null) {
    // For hysteresis the side is judged at the resolve ratio; ≥ 1 opens.
    const side = crowdedSide({
      z: accounts.z,
      zThreshold: s.zThreshold * s.resolveRatio,
      funding24h: f24,
      minFunding24h: s.minFunding24hPct / 100,
      oiChangePct: oi,
      minOiRisePct: s.minOiRisePct,
    });
    if (side) {
      crowded = side;
      crowdStrength = Math.abs(accounts.z) / s.zThreshold;
    }
  }
  return {
    data: {
      exchange: row.exchange,
      symbol: row.symbol,
      url: row.instrument?.url ?? null,
      accounts,
      topAccounts,
      topPositions,
      divergence,
      funding24hPct: f24 === null ? null : f24 * 100,
      oiChangePct: oi,
      agrees: false,
    },
    crowded,
    crowdStrength,
    divSide,
    divStrength,
  };
}

export function evaluateCrowd(
  view: MarketView,
  s: CrowdSettings,
  deps: CrowdDeps,
  now: number,
): EvaluationResult {
  const candidates: Candidate[] = [];
  if (deps.book.loadedAt === 0) return { candidates, evaluated: 0, warnings: ['long/short ratios loading'] };
  let evaluated = 0;
  for (const [assetId, all] of view.byAsset) {
    const asset = all[0]?.asset?.symbol ?? assetId;
    if (!passesCommonFilters(s, null, asset)) continue;
    const rows = all
      .filter((r) => s.exchanges.length === 0 || s.exchanges.includes(r.exchange))
      .filter((r) => {
        const t = val(r.fields.turnover24h);
        return s.minTurnover24hUsd <= 0 || (t !== null && t >= s.minTurnover24hUsd);
      })
      .map((r) => ({ view: r, x: exchangeRow(r, s, deps, now) }))
      .filter((r): r is { view: ViewRow; x: Row } => r.x !== null);
    if (rows.length === 0) continue;
    evaluated++;
    const emit = (
      kind: CrowdData['kind'],
      side: 'long' | 'short',
      agreeing: typeof rows,
      strength: number,
    ) => {
      const ref = agreeing[0]!;
      const exchanges = rows.map((r) => ({ ...r.x.data, agrees: agreeing.includes(r) }));
      const data: CrowdData = {
        kind,
        asset,
        side,
        exchange: ref.view.exchange,
        symbol: ref.view.symbol,
        exchanges,
        oiWindowHours: s.oiWindowHours,
        turnover24h: val(ref.view.fields.turnover24h),
      };
      const a = ref.x.data.accounts;
      const t = ref.x.data.topPositions;
      candidates.push({
        key: `${kind}:${assetId}:${side}`,
        exchange: null,
        symbol: null,
        asset,
        direction: kind === 'crowded' ? `CROWDED_${side.toUpperCase()}` : `TOP_${side.toUpperCase()}`,
        value: kind === 'crowded' ? (a?.z ?? 0) : (ref.x.data.divergence?.value ?? 0) * 100,
        title:
          kind === 'crowded'
            ? `${asset}: crowded ${side}s on ${agreeing.length} exchange${agreeing.length > 1 ? 's' : ''} · ${a ? `${(a.longShare * 100).toFixed(1)} % of accounts long (z ${a.z?.toFixed(1)})` : ''} · funding and OI the same way`
            : `${asset}: top traders lean ${side} vs everyone on ${exchangeName(ref.view.exchange)} · ${t && a ? `${(t.longShare * 100).toFixed(1)} % vs ${(a.longShare * 100).toFixed(1)} % long` : ''}`,
        data,
        strength,
      });
    };
    if (s.signalCrowded)
      for (const side of ['long', 'short'] as const) {
        const agreeing = rows
          .filter((r) => r.x.crowded === side)
          .sort((a, b) => b.x.crowdStrength - a.x.crowdStrength);
        if (agreeing.length < s.minExchanges) continue;
        const strength = agreeing[s.minExchanges - 1]!.x.crowdStrength;
        if (strength >= s.resolveRatio) emit('crowded', side, agreeing, strength);
      }
    if (s.signalDivergence)
      for (const side of ['long', 'short'] as const) {
        const agreeing = rows
          .filter((r) => r.x.divSide === side)
          .sort((a, b) => b.x.divStrength - a.x.divStrength);
        const strength = agreeing[0]?.x.divStrength ?? 0;
        if (strength >= s.resolveRatio) emit('divergence', side, agreeing, strength);
      }
  }
  const warnings =
    evaluated === 0 ? ['no fresh long/short ratios stored yet (the collector polls every 5 minutes)'] : [];
  return { candidates, evaluated, warnings };
}

const shareText = (label: string, x: CrowdShareData | null) =>
  x
    ? `${label} ${(x.longShare * 100).toFixed(1)} % long${x.z !== null ? ` (z ${x.z.toFixed(1)}, usual ${x.median !== null ? (x.median * 100).toFixed(1) : '—'} %)` : x.zNote ? ` (z ${x.zNote === 'warming_up' ? 'warming up' : 'no variation'})` : ''}`
    : `${label} —`;

export function formatCrowd(
  signal: { data: Record<string, unknown> },
  status: Parameters<typeof footer>[0],
): string {
  const d = signal.data as CrowdData;
  const lines = [
    d.kind === 'crowded'
      ? `👥 <b>Crowded ${d.side}s</b> · ${esc(d.asset)} · positioning far from normal, funding and OI the same way`
      : `🧭 <b>Top traders vs everyone</b> · ${esc(d.asset)} · top traders lean <b>${d.side}</b>`,
    ...d.exchanges.map(
      (e) =>
        `${e.agrees ? '• ' : '  '}${link(exchangeName(e.exchange), e.url)}: ${shareText('accounts', e.accounts)} · ${shareText('top positions', e.topPositions)}${e.divergence ? ` · gap ${pct(e.divergence.value * 100, 1)}` : ''} · funding ${pct(e.funding24hPct, 3)}/24h · OI ${pct(e.oiChangePct)} in ${d.oiWindowHours} h`,
    ),
    d.kind === 'crowded'
      ? '<i>A crowded side pays funding and is exposed to a squeeze; horizon hours to days.</i>'
      : "<i>Top traders = the exchange's largest accounts by position size.</i>",
    footer(status),
  ];
  return lines.filter(Boolean).join('\n');
}

/** Crowded side and top-trader divergence, long and short: separate signals per coin. */
export function crowdScopeGroup(c: { data: Record<string, unknown> }): string | null {
  const { kind, side } = c.data as Partial<CrowdData>;
  return kind && side ? `${kind}:${side}` : null;
}

export function createCrowdScanner(deps: CrowdDeps): ScannerDefinition<CrowdSettings> {
  return {
    id: 'crowd',
    intervalMs: 60_000,
    evaluate: (view, settings, now) => evaluateCrowd(view, settings, deps, now),
    format: formatCrowd,
    scopeGroup: crowdScopeGroup,
  };
}
