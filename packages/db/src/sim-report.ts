import {
  clusterIds,
  clusterMean,
  holm,
  judge,
  summarizeTrades,
  thirdsOf,
  type StatTrade,
} from '@mip/analytics';
import {
  EXCHANGE_IDS,
  SIM_DELAYS_SEC,
  SIM_MAIN_DELAY_SEC,
  SIM_OWN_SOURCES,
  SIM_RULES,
  type SimBreakdownRow,
  type SimControlDto,
  type SimDelayDto,
  type SimOwnSource,
  type SimSkipReason,
  type SimVariantDetailDto,
  type SimVariantDto,
} from '@mip/core';
import type { PrismaClient } from './generated/prisma/client.js';

/** One finished trade with what the statistics need. USD. */
export interface ReportTrade extends StatTrade {
  id: string;
  accountId: number;
  asset: string;
  side: number;
  /** Exchange of the first leg, or "long / short" for a pair. */
  venue: string;
  exitReason: string | null;
  provisional: boolean;
  assumedFees: boolean;
  btc24hPct: number | null;
  controlsDone: boolean;
  replay: number | null;
  /** Mean of the random entries, or of the unselected carry trades (group A). */
  control: number | null;
  late: number | null;
  flipped: number | null;
}

export interface ReportVariant {
  id: string;
  version: number;
  stage: 'exploration' | 'confirmation';
  stageSince: number;
  enabled: boolean;
  wave: number;
  params: Record<string, unknown>;
  hypothesis: string;
  meta: {
    name?: string;
    description?: string[];
    scanner?: string | null;
    /** Without a scanner: what the strategy looks at; absent = the funding schedule. */
    source?: SimOwnSource;
    hedged?: boolean;
    horizonMs?: number;
    /** Compared with unselected carry (group A) instead of random entries. */
    carry?: boolean;
  };
  accounts: {
    id: number;
    delaySec: number;
    balance: number;
    open: number;
    failed: number;
    skipped: Partial<Record<SimSkipReason, number>>;
    trades: ReportTrade[];
  }[];
}

const HOUR = 3_600_000;
const placeOf = (l: { exchange: string; market: string }) =>
  l.market === 'spot' ? `${l.exchange} spot` : l.exchange;
const START = SIM_RULES.startBalanceUsd;
const horizonOf = (v: ReportVariant) => v.meta.horizonMs ?? HOUR;
const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

function delayDto(v: ReportVariant, a: ReportVariant['accounts'][number]): SimDelayDto {
  return {
    delaySec: a.delaySec,
    accountId: a.id,
    balance: a.balance,
    open: a.open,
    failed: a.failed,
    provisional: a.trades.filter((t) => t.provisional).length,
    assumedFees: a.trades.filter((t) => t.assumedFees).length,
    skipped: a.skipped,
    summary: summarizeTrades(a.trades, horizonOf(v), START, a.id),
  };
}

/** The trades against their controls, trade by trade, with the uncertainty over clusters. */
function controlDto(v: ReportVariant, trades: readonly ReportTrade[], seed: number): SimControlDto {
  const pairs = trades.filter((t) => t.replay !== null && t.control !== null);
  const ids = clusterIds(
    pairs.map((t) => t.openedAt),
    horizonOf(v),
  );
  const late = trades.filter((t) => t.replay !== null && t.late !== null);
  return {
    kind: v.meta.carry ? 'carry' : 'random',
    compared: pairs.length,
    waiting: trades.filter((t) => !t.controlsDone).length,
    replayMean: mean(pairs.map((t) => t.replay!)),
    controlMean: mean(pairs.map((t) => t.control!)),
    difference: clusterMean(
      pairs.map((t) => t.replay! - t.control!),
      ids,
      { seed },
    ),
    lateMean: mean(late.map((t) => t.late!)),
    flippedMean: mean(trades.filter((t) => t.flipped !== null).map((t) => t.flipped!)),
  };
}

/**
 * Statistics and verdicts of all variants. The Holm adjustment runs over the variants in confirmation,
 * so they have to be judged together.
 */
export function buildSimReport(variants: readonly ReportVariant[], now: number): SimVariantDto[] {
  const main = (v: ReportVariant) => v.accounts.find((a) => a.delaySec === SIM_MAIN_DELAY_SEC);
  const rows = variants.map((v) => {
    const delays = [...v.accounts].sort((a, b) => a.delaySec - b.delaySec).map((a) => delayDto(v, a));
    const trades = main(v)?.trades ?? [];
    return { v, delays, trades, control: controlDto(v, trades, main(v)?.id ?? 1) };
  });
  const adjusted = holm(
    rows.map((r) =>
      r.v.stage === 'confirmation'
        ? (r.delays.find((d) => d.delaySec === SIM_MAIN_DELAY_SEC)?.summary.mean?.pValue ?? null)
        : null,
    ),
  );
  return rows.map(({ v, delays, trades, control }, i) => {
    const m = delays.find((d) => d.delaySec === SIM_MAIN_DELAY_SEC);
    const slow = delays.find((d) => d.delaySec === Math.max(...SIM_DELAYS_SEC));
    const final = trades.filter((t) => !t.provisional);
    const s = m?.summary;
    const finished = trades.length + (m?.failed ?? 0);
    const lateTrades = trades.filter((t) => t.replay !== null && t.late !== null);
    const { verdict, checks } = judge({
      stage: v.stage,
      trades: final.length,
      clusters: new Set(
        clusterIds(
          final.map((t) => t.openedAt),
          horizonOf(v),
        ),
      ).size,
      adjustedP: adjusted[i] ?? null,
      controlLow: control.difference?.low ?? null,
      needsLate: !v.meta.carry,
      lateDiff: lateTrades.length ? mean(lateTrades.map((t) => t.replay! - t.late!)) : null,
      thirds: thirdsOf(trades, v.stageSince, now),
      slowMean: slow?.summary.mean?.mean ?? null,
      drawdownPct: s?.drawdownPct ?? 0,
      failedShare: finished > 0 ? (m?.failed ?? 0) / finished : 0,
      assumedFees: m?.assumedFees ?? 0,
    });
    return {
      id: v.id,
      version: v.version,
      name: v.meta.name ?? v.id,
      hypothesis: v.hypothesis,
      description: v.meta.description ?? [],
      scanner: v.meta.scanner ?? null,
      source: v.meta.source ?? null,
      hedged: v.meta.hedged ?? false,
      wave: v.wave,
      stage: v.stage,
      stageSince: v.stageSince,
      enabled: v.enabled,
      params: v.params,
      verdict,
      checks,
      delays,
      control,
    };
  });
}

const REGIME_PCT = 2;
/** BTC's 24 h change at the decision. */
export const regimeOf = (btc24hPct: number | null): string =>
  btc24hPct === null
    ? 'unknown'
    : btc24hPct > REGIME_PCT
      ? 'BTC rising (over +2 % in 24 h)'
      : btc24hPct < -REGIME_PCT
        ? 'BTC falling (under −2 % in 24 h)'
        : 'BTC quiet (within ±2 % in 24 h)';

const timeOfDay = (at: number) => {
  const h = Math.floor(new Date(at).getUTCHours() / 6) * 6;
  return `${String(h).padStart(2, '0')}:00–${String(h + 6).padStart(2, '0')}:00 UTC`;
};

/** Curve, breakdowns and reasons of one variant at one delay. */
export function buildSimDetail(
  v: ReportVariant,
  variant: SimVariantDto,
  delaySec: number,
  declined: SimVariantDetailDto['declined'],
): SimVariantDetailDto {
  const trades = v.accounts.find((a) => a.delaySec === delaySec)?.trades ?? [];
  const byTime = [...trades].sort((a, b) => a.closedAt - b.closedAt);
  let net = 0;
  let control = 0;
  let compared = false;
  const curve = byTime.map((t) => {
    net += t.net;
    if (t.control !== null) {
      control += t.control;
      compared = true;
    }
    return { at: t.closedAt, net, control: compared && t.controlsDone ? control : null };
  });
  const table = (id: string, label: string, key: (t: ReportTrade) => string) => {
    const groups = new Map<string, ReportTrade[]>();
    for (const t of trades) groups.set(key(t), [...(groups.get(key(t)) ?? []), t]);
    const rows: SimBreakdownRow[] = [...groups].map(([group, ts]) => ({
      group,
      trades: ts.length,
      clusters: new Set(
        clusterIds(
          ts.map((t) => t.openedAt),
          horizonOf(v),
        ),
      ).size,
      net: ts.reduce((n, t) => n + t.net, 0),
      mean: mean(ts.map((t) => t.net)),
      winRate: ts.filter((t) => t.net > 0).length / ts.length,
    }));
    // By size of the group, not by result: a good-looking small group is mostly luck.
    return { id, label, rows: rows.sort((a, b) => b.trades - a.trades || a.group.localeCompare(b.group)) };
  };
  return {
    variant,
    delaySec,
    curve,
    declined,
    breakdowns: [
      table('exchange', 'Exchange', (t) => t.venue),
      table('asset', 'Coin', (t) => t.asset),
      table('side', 'Side', (t) => (t.venue.includes('/') ? 'pair' : t.side === 1 ? 'long' : 'short')),
      table('time', 'Time of day', (t) => timeOfDay(t.openedAt)),
      table('regime', 'Market regime', (t) => regimeOf(t.btc24hPct)),
      table('exit', 'Exit', (t) => t.exitReason ?? 'unknown'),
      table('bot', 'Source', () => v.meta.scanner ?? SIM_OWN_SOURCES[v.meta.source ?? 'funding-time']),
    ],
  };
}

/** Current versions of all variants with their trades since the stage began. Read-only. */
export async function loadSimReport(prisma: PrismaClient, only?: string): Promise<ReportVariant[]> {
  const state = await prisma.simState.findUnique({ where: { key: 'current-versions' } });
  const current = JSON.parse(state?.value ?? '{}') as Record<string, number>;
  const wanted = Object.entries(current).filter(([id]) => only === undefined || id === only);
  if (wanted.length === 0) return [];
  const variants = await prisma.simVariant.findMany({
    where: { OR: wanted.map(([id, version]) => ({ id, version })) },
    include: { accounts: true },
  });
  const accountIds = variants.flatMap((v) => v.accounts.map((a) => a.id));
  const [trades, open, skips] = await Promise.all([
    prisma.simTrade.findMany({
      where: { accountId: { in: accountIds }, status: { in: ['closed', 'failed'] } },
      select: {
        id: true,
        accountId: true,
        asset: true,
        status: true,
        openedAt: true,
        closedAt: true,
        exitReason: true,
        notionalUsd: true,
        grossUsd: true,
        netUsd: true,
        feesUsd: true,
        slippageUsd: true,
        fundingUsd: true,
        mfePct: true,
        maePct: true,
        flags: true,
        state: true,
        provisional: true,
        controlsAt: true,
        legs: {
          orderBy: { legNo: 'asc' },
          select: {
            exchange: true,
            market: true,
            side: true,
            asset: true,
            fills: { where: { kind: 'open' }, select: { notionalUsd: true } },
          },
        },
        controls: { select: { kind: true, netPct: true } },
      },
    }),
    prisma.simTrade.groupBy({
      by: ['accountId'],
      where: { accountId: { in: accountIds }, status: 'open' },
      _count: { _all: true },
    }),
    prisma.simIntent.groupBy({
      by: ['accountId', 'skipReason'],
      where: { accountId: { in: accountIds }, status: 'skipped' },
      _count: { _all: true },
    }),
  ]);
  return variants
    .map((v): ReportVariant => {
      const since = v.stageSince.getTime();
      return {
        id: v.id,
        version: v.version,
        stage: v.stage === 'confirmation' ? 'confirmation' : 'exploration',
        stageSince: since,
        enabled: v.enabled,
        wave: v.wave,
        params: v.params as Record<string, unknown>,
        hypothesis: v.hypothesis,
        meta: v.meta as ReportVariant['meta'],
        accounts: v.accounts.map((a) => {
          const own = trades.filter((t) => t.accountId === a.id && t.openedAt.getTime() >= since);
          return {
            id: a.id,
            delaySec: a.delaySec,
            balance: Number(a.balance),
            open: open.find((o) => o.accountId === a.id)?._count._all ?? 0,
            failed: own.filter((t) => t.status === 'failed').length,
            skipped: Object.fromEntries(
              skips.filter((s) => s.accountId === a.id).map((s) => [s.skipReason, s._count._all]),
            ),
            trades: own
              .filter((t) => t.status === 'closed')
              .map((t): ReportTrade => {
                const first = t.legs[0]!;
                const flags = t.flags as string[];
                const onFirst = Number(first.fills[0]?.notionalUsd ?? t.notionalUsd) / 100;
                const usd = (kinds: string[]) => {
                  const xs = t.controls.filter((c) => kinds.includes(c.kind)).map((c) => c.netPct * onFirst);
                  return mean(xs);
                };
                const pair = t.legs.length === 2 && t.legs[1]!.asset === first.asset;
                return {
                  id: t.id.toString(),
                  accountId: t.accountId,
                  asset: t.asset,
                  side: first.side,
                  venue: pair ? `${placeOf(first)} / ${placeOf(t.legs[1]!)}` : first.exchange,
                  openedAt: t.openedAt.getTime(),
                  closedAt: t.closedAt!.getTime(),
                  exitReason: t.exitReason,
                  provisional: t.provisional,
                  assumedFees: flags.includes('feesAssumed'),
                  btc24hPct: ((t.state as Record<string, unknown>).btc24hPct as number | null) ?? null,
                  net: Number(t.netUsd),
                  gross: Number(t.grossUsd),
                  fees: Number(t.feesUsd),
                  slippage: Number(t.slippageUsd),
                  funding: Number(t.fundingUsd),
                  mfePct: t.mfePct,
                  maePct: t.maePct,
                  controlsDone: t.controlsAt !== null,
                  replay: usd(['replay']),
                  control: usd(['random', 'carry']),
                  late: usd(['late']),
                  flipped: usd(['flipped']),
                };
              }),
          };
        }),
      };
    })
    .sort((a, b) => a.wave - b.wave || a.id.localeCompare(b.id));
}

/** Coverage since the first variant began: how much of the time results could be trusted at all. */
export async function loadSimCoverage(prisma: PrismaClient, now: number) {
  const first = await prisma.simVariant.aggregate({ _min: { createdAt: true } });
  const since = first._min.createdAt?.getTime() ?? null;
  if (since === null) return { since, runningPct: null, freshPct: null };
  const [r] = await prisma.$queryRaw<{ ticks: bigint | null; fresh: number | null }[]>`
    SELECT sum(least("ticks", 60)) AS ticks, sum(least("ticks", 60) * "freshExchanges") AS fresh
    FROM "sim_coverage" WHERE "minute" >= ${new Date(Math.floor(since / 60_000) * 60_000)}`;
  const seconds = Math.max(60, (now - since) / 1000);
  const share = (x: number) => Math.min(100, (x / seconds) * 100);
  return {
    since,
    runningPct: share(Number(r?.ticks ?? 0)),
    freshPct: share(Number(r?.fresh ?? 0) / EXCHANGE_IDS.length),
  };
}
