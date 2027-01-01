import {
  readExchangeHealth,
  readProcessStatuses,
  readSignals,
  readSimLive,
  SNAPSHOT_MAX_AGE_MS,
  type Redis,
} from '@mip/bus';
import {
  EXCHANGE_IDS,
  EXCHANGE_NAMES,
  SCANNERS,
  SIM_OWN_SOURCES,
  SIM_RULES,
  type ConnectorHealth,
  type ExchangeId,
  type MarketKind,
  type SimDelaySec,
  type SimLiveDto,
  type SimLiveEvent,
  type SimLiveExchange,
  type SimLiveOutcome,
  type SimLivePosition,
  type SimLiveSourceId,
  type SimLiveStrategy,
  type SimOwnSource,
  type SimSide,
  type SimSkipReason,
  type SimVariantDto,
  type StoredSimLive,
} from '@mip/core';
import { buildSimReport, loadSimReport, type PrismaClient, type ReportVariant } from '@mip/db';

/**
 * Live tab (Stage 8, phase 3B): what the strategies are doing right now. Two parts are joined once a
 * second: the ledger (PostgreSQL), read again only when it changed, and the value of each open position,
 * which the simulator computes itself and publishes over Redis. The browser computes no result.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Of each kind, so that frequent signals do not push the few entries and exits out of the feed. */
const EVENTS_PER_KIND = 40;
/** The curve of a card is about 90 pixels wide: every third stored 5-minute point is enough. */
const CURVE_STEP_MS = 15 * 60_000;
/** Without a change, the ledger is read again after this time (the day or an hour may have passed). */
const LEDGER_MAX_AGE_MS = 10_000;
const REPORT_MAX_AGE_MS = 60_000;
const CURVE_MAX_AGE_MS = 60_000;

export const strategyOf = (variantId: string): string => variantId.split('-')[0]!;
const isOwnSource = (id: string): id is SimOwnSource => id in SIM_OWN_SOURCES;
/** A variant without a scanner names its own source (A1), else it runs on the funding schedule (B6). */
export const sourceOf = (scanner: string | null, own?: SimOwnSource | null): SimLiveSourceId =>
  SCANNERS.find((s) => s.id === scanner)?.id ?? own ?? 'funding-time';

// --- What is read ---------------------------------------------------------------------------------

export interface LiveTrade {
  id: string;
  variantId: string;
  asset: string;
  status: 'open' | 'closed' | 'failed';
  reason: string;
  decidedAt: number;
  openedAt: number;
  closedAt: number | null;
  expiresAt: number | null;
  stop: number | null;
  target: number | null;
  exitReason: string | null;
  exitDetail: string | null;
  net: number | null;
  flags: string[];
  legs: (SimLivePosition['legs'][number] & {
    entry: number;
    fills: { at: number; cost: number }[];
  })[];
}

export interface LiveIntent {
  id: string;
  variantId: string;
  asset: string;
  dedupeKey: string;
  decidedAt: number;
  resolvedAt: number | null;
  status: string;
  skipReason: SimSkipReason | null;
  detail: string | null;
}

export interface LiveTrigger {
  id: string;
  at: number;
  scanner: string;
  asset: string;
  exchange: string | null;
  direction: string | null;
}

/** Everything of one delay that only changes when the ledger does. */
export interface LiveLedger {
  delaySec: SimDelaySec;
  report: SimVariantDto[];
  /** Open trades, and those opened or closed in the last 24 h or today. */
  trades: LiveTrade[];
  /** Decided in the last hour, or still waiting. */
  intents: LiveIntent[];
  /** Findings that began in the last hour, oldest first. */
  triggers: LiveTrigger[];
  /** By strategy. */
  curves: ReadonlyMap<string, SimLiveStrategy['curve']>;
}

export interface LiveState {
  now: number;
  live: StoredSimLive | null;
  simulator: { running: boolean; lastSeenAt: number | null };
  /** Null when the collector does not report. */
  health: ConnectorHealth[] | null;
  /** Active signals by scanner; absent or null = the engine has not published any. */
  active: ReadonlyMap<string, number | null>;
}

// --- Joining --------------------------------------------------------------------------------------

const sum = <T>(xs: readonly T[], f: (x: T) => number) => xs.reduce((n, x) => n + f(x), 0);

export function exchangeStates(health: readonly ConnectorHealth[] | null): SimLiveExchange[] {
  return EXCHANGE_IDS.map((exchange) => {
    const h = health?.find((e) => e.exchange === exchange);
    return {
      exchange,
      state: h?.state === 'ok' ? 'ok' : h?.state === 'degraded' ? 'degraded' : 'down',
      detail: h ? h.detail : 'The collector does not report.',
      fresh: h?.data?.fresh ?? 0,
      tracked: h?.data?.tracked ?? 0,
      lastUpdateAt: h?.data?.lastUpdateAt ?? null,
    };
  });
}

function positionDto(t: LiveTrade, live: StoredSimLive | null, now: number): SimLivePosition {
  const v = live?.values[t.id];
  return {
    id: t.id,
    variantId: t.variantId,
    strategyId: strategyOf(t.variantId),
    asset: t.asset,
    legs: t.legs.map(({ exchange, symbol, market, asset, side, multiplier }) => ({
      exchange,
      symbol,
      market,
      asset,
      side,
      multiplier,
    })),
    decidedAt: t.decidedAt,
    openedAt: t.openedAt,
    expiresAt: t.expiresAt,
    reason: t.reason,
    entry: t.legs[0]!.entry,
    stop: t.stop,
    target: t.target,
    price: v?.price ?? null,
    pnl: v?.pnl ?? null,
    stale: !v?.pnl || now - v.pnl.at > SNAPSHOT_MAX_AGE_MS,
    flags: t.flags,
  };
}

const OUTCOME_RANK = { skipped: 0, waiting: 1, entered: 2 } as const;

/** One opportunity of several variants counts once; entered by any of them counts as entered. */
export function decisionsOf(intents: readonly LiveIntent[]): SimLiveStrategy['decisions'] {
  const out = new Map<string, { at: number; outcome: SimLiveOutcome }>();
  for (const i of intents) {
    const outcome = i.status === 'opened' ? 'entered' : i.status === 'pending' ? 'waiting' : 'skipped';
    const seen = out.get(i.dedupeKey);
    if (!seen || OUTCOME_RANK[outcome] > OUTCOME_RANK[seen.outcome])
      out.set(i.dedupeKey, { at: i.decidedAt, outcome });
  }
  return [...out.values()].sort((a, b) => a.at - b.at);
}

function eventsOf(l: LiveLedger): SimLiveEvent[] {
  const name = (e: string | null) => (e ? (EXCHANGE_NAMES[e as ExchangeId] ?? e) : null);
  const position = (t: LiveTrade) =>
    t.legs
      .filter((x) => x.asset === t.legs[0]!.asset)
      .map(
        (x) => `${x.side === 1 ? 'long' : 'short'} ${name(x.exchange)}${x.market === 'spot' ? ' spot' : ''}`,
      )
      .join(' / ');
  const all: SimLiveEvent[] = [];
  for (const t of l.triggers)
    all.push({
      id: `s${t.id}`,
      at: t.at,
      kind: 'signal',
      variantId: null,
      source: sourceOf(t.scanner),
      asset: t.asset,
      text: [t.direction?.toLowerCase().replaceAll('_', ' '), name(t.exchange)].filter(Boolean).join(' · '),
      net: null,
    });
  for (const i of l.intents)
    if (i.status === 'skipped')
      all.push({
        id: `i${i.id}`,
        at: i.resolvedAt ?? i.decidedAt,
        kind: 'skip',
        variantId: i.variantId,
        source: null,
        asset: i.asset,
        text: [i.skipReason, i.detail].filter(Boolean).join(': '),
        net: null,
      });
  for (const t of l.trades) {
    const base = { variantId: t.variantId, source: null, asset: t.asset };
    all.push({ ...base, id: `o${t.id}`, at: t.openedAt, kind: 'entry', text: position(t), net: null });
    if (t.closedAt !== null)
      all.push({
        ...base,
        id: `c${t.id}`,
        at: t.closedAt,
        kind: t.status === 'failed' ? 'failed' : 'exit',
        text: [t.exitReason, t.exitDetail].filter(Boolean).join(': '),
        net: t.net,
      });
  }
  all.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
  const count = new Map<string, number>();
  return all.filter((e) => {
    const n = (count.get(e.kind) ?? 0) + 1;
    count.set(e.kind, n);
    return n <= EVENTS_PER_KIND;
  });
}

/** The answer for one delay. Pure: everything it needs is passed in. */
export function assembleSimLive(l: LiveLedger, s: LiveState): SimLiveDto {
  const { now, live } = s;
  const midnight = Math.floor(now / DAY) * DAY;
  const positions = l.trades.filter((t) => t.status === 'open').map((t) => positionDto(t, live, now));
  const fresh = (ps: readonly SimLivePosition[]) => ps.filter((p) => !p.stale && p.pnl !== null);
  const openNet = (ps: readonly SimLivePosition[]) =>
    fresh(ps).length > 0 ? sum(fresh(ps), (p) => p.pnl!.net) : null;
  const closedToday = l.trades.filter((t) => t.status === 'closed' && t.closedAt! >= midnight);
  const today = (variant: string) =>
    sum(
      closedToday.filter((t) => t.variantId === variant),
      (t) => t.net ?? 0,
    );
  const fromHour = now - HOUR;

  const strategies: SimLiveStrategy[] = [];
  for (const v of l.report) {
    const id = strategyOf(v.id);
    let x = strategies.find((y) => y.id === id);
    if (!x) {
      const mine = positions.filter((p) => p.strategyId === id);
      x = {
        id,
        name: v.name.split(' · ')[0]!,
        source: sourceOf(v.scanner, v.source),
        variants: [],
        open: mine.length,
        openNet: openNet(mine),
        openStale: mine.length - fresh(mine).length,
        trades: 0,
        failed: 0,
        netToday: 0,
        net: 0,
        decisions: decisionsOf(l.intents.filter((i) => strategyOf(i.variantId) === id)),
        curve: l.curves.get(id) ?? [],
      };
      strategies.push(x);
    }
    const d = v.delays.find((y) => y.delaySec === l.delaySec);
    const row = {
      id: v.id,
      name: v.name,
      hedged: v.hedged,
      enabled: v.enabled,
      verdict: v.verdict,
      trades: d?.summary.trades ?? 0,
      clusters: d?.summary.clusters ?? 0,
      failed: d?.failed ?? 0,
      open: positions.filter((p) => p.variantId === v.id).length,
      netToday: today(v.id),
      net: d?.summary.net ?? 0,
    };
    x.variants.push(row);
    x.trades += row.trades;
    x.failed += row.failed;
    x.netToday += row.netToday;
    x.net += row.net;
  }

  const simFresh = live !== null && now - live.ts <= SNAPSHOT_MAX_AGE_MS;
  const expensive = simFresh ? live.expensive : null;
  const sources = [...new Set(strategies.map((x) => x.source))].map((id) =>
    isOwnSource(id)
      ? {
          id,
          name: SIM_OWN_SOURCES[id],
          active: (id === 'spot-carry' ? (simFresh ? live.spotCarry : null) : expensive)?.coins ?? null,
          events: decisionsOf(
            l.intents.filter((i) => strategies.find((x) => x.id === strategyOf(i.variantId))?.source === id),
          )
            .map((d) => d.at)
            .filter((at) => at >= fromHour),
          nextSettlementAt: id === 'funding-time' ? (expensive?.nextSettlementAt ?? null) : null,
        }
      : {
          id,
          name: SCANNERS.find((x) => x.id === id)!.name,
          active: s.active.get(id) ?? null,
          events: l.triggers.filter((t) => t.scanner === id && t.at >= fromHour).map((t) => t.at),
          nextSettlementAt: null,
        },
  );

  // Every fill of the day pays, whether its trade is still open or not.
  const fills = l.trades.flatMap((t) => t.legs.flatMap((x) => x.fills)).filter((f) => f.at >= midnight);
  return {
    ts: now,
    delaySec: l.delaySec,
    simulator: s.simulator,
    totals: {
      open: positions.length,
      openNet: openNet(positions),
      openStale: positions.length - fresh(positions).length,
      closedToday: closedToday.length,
      netToday: sum(closedToday, (t) => t.net ?? 0),
      trades24h: l.trades.filter((t) => t.openedAt >= now - DAY).length,
      costsToday: sum(fills, (f) => f.cost),
    },
    exchanges: exchangeStates(s.health),
    sources,
    strategies,
    positions,
    events: eventsOf(l),
  };
}

// --- Reading --------------------------------------------------------------------------------------

/** Keeps a value while its key is the same and it is not too old; a failed read is not kept. */
class Kept<T> {
  #entry: { key: string; at: number; value: Promise<T> } | null = null;
  constructor(
    private readonly maxAgeMs: number,
    private readonly now: () => number,
  ) {}

  get(key: string, load: () => Promise<T>): Promise<T> {
    const e = this.#entry;
    if (e && e.key === key && this.now() - e.at <= this.maxAgeMs) return e.value;
    const entry = { key, at: this.now(), value: load() };
    this.#entry = entry;
    entry.value.catch(() => {
      if (this.#entry === entry) this.#entry = null;
    });
    return entry.value;
  }
}

/** Changes with every new trigger, decision, entry and exit; cheap enough to ask once a second. */
async function fingerprint(prisma: PrismaClient): Promise<{ trades: string; all: string }> {
  const [r] = await prisma.$queryRaw<Record<'t' | 'o' | 'i' | 'p' | 's', bigint | null>[]>`
    SELECT (SELECT max("id") FROM "sim_trades") AS t,
           (SELECT count(*) FROM "sim_trades" WHERE "status" = 'open') AS o,
           (SELECT max("id") FROM "sim_intents") AS i,
           (SELECT count(*) FROM "sim_intents" WHERE "status" = 'pending') AS p,
           (SELECT max("id") FROM "sim_triggers") AS s`;
  const trades = `${r?.t}|${r?.o}`;
  return { trades, all: `${trades}|${r?.i}|${r?.p}|${r?.s}` };
}

export function createSimLive(
  prisma: PrismaClient,
  redis: Redis,
  now: () => number = Date.now,
): (delaySec: SimDelaySec) => Promise<SimLiveDto> {
  type Report = { loaded: ReportVariant[]; report: SimVariantDto[] };
  const reports = new Kept<Report>(REPORT_MAX_AGE_MS, now);
  const ledgers = new Map<SimDelaySec, Kept<LiveLedger>>();
  const curves = new Map<SimDelaySec, Kept<LiveLedger['curves']>>();
  const of = <T>(m: Map<SimDelaySec, Kept<T>>, d: SimDelaySec, maxAge: number) => {
    let k = m.get(d);
    if (!k) m.set(d, (k = new Kept<T>(maxAge, now)));
    return k;
  };

  const loadCurves = async (accounts: ReadonlyMap<number, string>): Promise<LiveLedger['curves']> => {
    const rows = await prisma.simEquity.findMany({
      where: { accountId: { in: [...accounts.keys()] }, at: { gte: new Date(now() - DAY) } },
      orderBy: { at: 'asc' },
    });
    const newest = rows.at(-1)?.at.getTime();
    const out = new Map<string, Map<number, number | null>>();
    for (const r of rows) {
      const at = r.at.getTime();
      if (at % CURVE_STEP_MS !== 0 && at !== newest) continue;
      const id = strategyOf(accounts.get(r.accountId)!);
      const points = out.get(id) ?? new Map<number, number | null>();
      out.set(id, points);
      const before = points.get(at);
      const value =
        r.openPnl === null ? null : Number(r.balance) + Number(r.openPnl) - SIM_RULES.startBalanceUsd;
      // One account without a price leaves the sum of the strategy unknown at that time.
      points.set(at, value === null || before === null ? null : (before ?? 0) + value);
    }
    return new Map([...out].map(([id, ps]) => [id, [...ps].map(([at, value]) => ({ at, value }))]));
  };

  const loadLedger = async (delaySec: SimDelaySec, tradesKey: string): Promise<LiveLedger> => {
    const { loaded, report } = await reports.get(tradesKey, async () => {
      const rows = await loadSimReport(prisma);
      return { loaded: rows, report: buildSimReport(rows, now()) };
    });
    const accounts = new Map<number, string>();
    for (const v of loaded) for (const a of v.accounts) if (a.delaySec === delaySec) accounts.set(a.id, v.id);
    const own = { accountId: { in: [...accounts.keys()] } };
    const scanners = [...new Set(report.flatMap((v) => (v.scanner ? [v.scanner] : [])))];
    const t = now();
    const [trades, intents, triggers, curve] = await Promise.all([
      prisma.simTrade.findMany({
        where: {
          ...own,
          OR: [
            { status: 'open' },
            { openedAt: { gte: new Date(t - DAY) } },
            { closedAt: { gte: new Date(t - DAY) } },
          ],
        },
        orderBy: { id: 'asc' },
        include: { legs: { orderBy: { legNo: 'asc' }, include: { fills: true } } },
        omit: { signal: true },
      }),
      prisma.simIntent.findMany({
        where: { ...own, OR: [{ decidedAt: { gte: new Date(t - HOUR) } }, { status: 'pending' }] },
        orderBy: { id: 'asc' },
        omit: { plan: true, signal: true },
      }),
      prisma.simTrigger.findMany({
        where: { kind: 'fired', at: { gte: new Date(t - HOUR) }, scanner: { in: scanners } },
        orderBy: { id: 'asc' },
        select: { id: true, at: true, scanner: true, asset: true, exchange: true, direction: true },
      }),
      of(curves, delaySec, CURVE_MAX_AGE_MS).get('', () => loadCurves(accounts)),
    ]);
    return {
      delaySec,
      report,
      curves: curve,
      trades: trades.map((x) => ({
        id: x.id.toString(),
        variantId: x.variantId,
        asset: x.asset,
        status: x.status as LiveTrade['status'],
        reason: x.reason,
        decidedAt: x.decidedAt.getTime(),
        openedAt: x.openedAt.getTime(),
        closedAt: x.closedAt?.getTime() ?? null,
        expiresAt: x.expiresAt?.getTime() ?? null,
        stop: x.stopPrice,
        target: x.targetPrice,
        exitReason: x.exitReason,
        exitDetail: x.exitDetail,
        net: x.netUsd === null ? null : Number(x.netUsd),
        flags: x.flags as string[],
        legs: x.legs.map((g) => ({
          exchange: g.exchange as ExchangeId,
          symbol: g.symbol,
          market: g.market as MarketKind,
          asset: g.asset,
          side: g.side as SimSide,
          multiplier: g.multiplier,
          entry: g.fills.find((f) => f.kind === 'open')!.price,
          fills: g.fills.map((f) => ({
            at: f.at.getTime(),
            cost: Number(f.feeUsd) + Number(f.slippageUsd),
          })),
        })),
      })),
      intents: intents.map((i) => ({
        id: i.id.toString(),
        variantId: accounts.get(i.accountId)!,
        asset: i.asset,
        dedupeKey: i.dedupeKey,
        decidedAt: i.decidedAt.getTime(),
        resolvedAt: i.resolvedAt?.getTime() ?? null,
        status: i.status,
        skipReason: i.skipReason as SimSkipReason | null,
        detail: i.detail,
      })),
      triggers: triggers.map((x) => ({ ...x, id: x.id.toString(), at: x.at.getTime() })),
    };
  };

  return async (delaySec) => {
    const [key, live, health, processes] = await Promise.all([
      fingerprint(prisma),
      readSimLive(redis),
      readExchangeHealth(redis),
      readProcessStatuses(redis),
    ]);
    const ledger = await of(ledgers, delaySec, LEDGER_MAX_AGE_MS).get(key.all, () =>
      loadLedger(delaySec, key.trades),
    );
    const scanners = [...new Set(ledger.report.flatMap((v) => (v.scanner ? [sourceOf(v.scanner)] : [])))];
    const active = await Promise.all(
      scanners.map(
        async (id) =>
          [id, isOwnSource(id) ? null : ((await readSignals(redis, id))?.active.length ?? null)] as const,
      ),
    );
    const sim = processes.find((p) => p.name === 'simulator');
    return assembleSimLive(ledger, {
      now: now(),
      live,
      simulator: {
        running: sim?.alive ?? false,
        lastSeenAt: Math.max(sim?.lastSeenAt ?? 0, live?.ts ?? 0) || null,
      },
      health: health?.exchanges ?? null,
      active: new Map(active),
    });
  };
}
