import {
  carryCosts,
  carryFunding,
  carryHorizonEnd,
  carryNetPct,
  funding24h,
  fundingPersistence,
  vwap,
  type CarryLeg,
} from '@mip/analytics';
import {
  DEFAULT_TAKER_FEES,
  QUOTE_RATE_MAX_AGE_MS,
  type CarryData,
  type CarryHorizonData,
  type CarryLegData,
  type CarrySettings,
  type ExchangeId,
  type QuoteRate,
} from '@mip/core';
import { DEFAULT_FEES_ONLY, type FeeLookup } from '../fees.js';
import { duration, esc, exchangeName, footer, link, pct, price, rate, usd } from '../format.js';
import type { SettlementBook } from '../settlements.js';
import { val, type MarketView, type ViewRow } from '../view.js';
import type { DepthSource } from './spread.js';
import {
  passesCommonFilters,
  type Candidate,
  type EvaluationResult,
  type ScannerDefinition,
} from './types.js';

export interface CarryDeps {
  depth: DepthSource;
  settlements?: () => Pick<SettlementBook, 'settled'> | null;
  fees?: FeeLookup;
  quoteRate?: () => QuoteRate | null;
}

interface Leg extends CarryLeg {
  row: ViewRow;
  exchange: ExchangeId;
  symbol: string;
  multiplier: number;
  contractSize: number;
  /** USDT per quote unit (1 for USDT, the USDC rate for Hyperliquid). */
  fx: number;
  bid: number;
  ask: number;
  rate24h: number;
  persistenceData: CarryLegData['persistence'];
}

function legOf(
  row: ViewRow,
  s: CarrySettings,
  fx: number | null,
  settled: { at: number; rate: number }[] | null,
): Leg | null {
  const f = row.fields;
  const r = val(f.fundingRate);
  const iv = val(f.fundingIntervalHours);
  const next = val(f.nextFundingTime);
  const bid = val(f.bid);
  const ask = val(f.ask);
  if (r === null || iv === null || next === null || bid === null || ask === null || !(bid > 0) || ask < bid)
    return null;
  const quote = row.instrument?.quote ?? 'USDT';
  const conv = quote === 'USDT' ? 1 : quote === 'USDC' && s.allowMixedQuotes && fx !== null ? fx : null;
  if (conv === null) return null;
  const r24 = funding24h(r, iv);
  if (r24 === null) return null;
  const m = row.instrument?.multiplier || 1;
  const p =
    settled && settled.length > 0
      ? fundingPersistence(settled, r24, Number.POSITIVE_INFINITY, s.persistenceSettlements, iv)
      : null;
  return {
    row,
    exchange: row.exchange,
    symbol: row.symbol,
    multiplier: m,
    contractSize: row.instrument?.contractSize ?? 1,
    fx: conv,
    bid: (bid / m) * conv,
    ask: (ask / m) * conv,
    rate: r,
    intervalHours: iv,
    nextFundingTime: next,
    rate24h: r24,
    persistence: p ? p.share : null,
    persistenceData: p ? { n: p.n, sameSign: p.sameSign, share: p.share } : null,
  };
}

interface Plan {
  long: Leg;
  short: Leg;
  /** Best net with top-of-book prices (the prefilter). */
  topNet: number;
}

const horizonsOf = (long: Leg, short: Leg, s: CarrySettings, now: number) =>
  [...new Set(s.horizons)]
    .sort((a, b) => a - b)
    .map((k) => {
      const end = carryHorizonEnd(long, short, k, now);
      return { k, end, f: carryFunding(long, short, now, end) };
    });

export async function evaluateCarry(
  view: MarketView,
  s: CarrySettings,
  deps: CarryDeps,
  now: number = view.ts,
): Promise<EvaluationResult> {
  const candidates: Candidate[] = [];
  const warnings: string[] = [];
  let fxRate = deps.quoteRate?.() ?? null;
  if (fxRate && now - fxRate.ts > QUOTE_RATE_MAX_AGE_MS) fxRate = null;
  const book = deps.settlements?.() ?? null;
  if (!book) warnings.push('settlement history loading: persistence unknown, later settlements not counted');
  const fees = deps.fees ?? DEFAULT_FEES_ONLY;
  const feeOf = (ex: ExchangeId) =>
    s.feeMode === 'maker'
      ? { rate: s.makerFees[ex], source: 'default' as const }
      : fees.taker(ex, DEFAULT_TAKER_FEES[ex]);
  const plans: Plan[] = [];
  let evaluated = 0;
  for (const [, all] of view.byAsset) {
    const asset = all[0]?.asset?.symbol ?? '';
    if (!passesCommonFilters(s, null, asset)) continue;
    const legs = all
      .filter((r) => s.exchanges.length === 0 || s.exchanges.includes(r.exchange))
      .filter((r) => {
        const t = val(r.fields.turnover24h);
        return s.minTurnover24hUsd <= 0 || (t !== null && t >= s.minTurnover24hUsd);
      })
      .map((r) => legOf(r, s, fxRate?.rate ?? null, book ? book.settled(r.exchange, r.symbol) : null))
      .filter((l): l is Leg => l !== null);
    if (legs.length < 2) continue;
    evaluated++;
    let best: Plan | null = null;
    for (const long of legs)
      for (const short of legs) {
        if (long.exchange === short.exchange) continue;
        const midL = (long.bid + long.ask) / 2;
        const midS = (short.bid + short.ask) / 2;
        // A gap this large is a mapping problem, not a carry opportunity.
        if (Math.abs(midS - midL) / midL > s.maxPlausibleGapPct / 100) continue;
        const costs = carryCosts({
          longAsk: long.ask,
          longBid: long.bid,
          shortAsk: short.ask,
          shortBid: short.bid,
          longFee: feeOf(long.exchange).rate,
          shortFee: feeOf(short.exchange).rate,
        });
        if (!costs) continue;
        const topNet = Math.max(
          ...horizonsOf(long, short, s, now).map((h) => carryNetPct(h.f.expectedPct, costs)),
        );
        if (!best || topNet > best.topNet) best = { long, short, topNet };
      }
    // Books only for pairs that could reach the threshold with today's best prices.
    if (best && best.topNet >= s.minNetPct * (s.minNetPct > 0 ? s.resolveRatio : 1)) plans.push(best);
  }
  plans.sort((a, b) => b.topNet - a.topNet);
  if (plans.length > s.maxBookChecks)
    warnings.push(
      `${plans.length - s.maxBookChecks} carry candidates not checked against order books this round (maxBookChecks)`,
    );
  for (const plan of plans.slice(0, s.maxBookChecks)) {
    const c = await withBooks(plan, s, deps.depth, feeOf, now, fxRate);
    if (c) candidates.push(c);
  }
  return { candidates, evaluated, warnings };
}

async function withBooks(
  plan: Plan,
  s: CarrySettings,
  depth: DepthSource,
  feeOf: (ex: ExchangeId) => { rate: number; source: 'account' | 'default' },
  now: number,
  fxRate: QuoteRate | null,
): Promise<Candidate | null> {
  const { long, short } = plan;
  const preliminary: string[] = [];
  const qty = s.positionUsd / ((long.ask + long.bid) / 2);
  const side = async (l: Leg) => {
    try {
      const b = await depth.fetch(l.exchange, l.symbol, l.contractSize);
      const a = vwap(b.asks, qty / l.multiplier);
      const d = vwap(b.bids, qty / l.multiplier);
      if (!a || !d) return null;
      return {
        ask: (a.vwap / l.multiplier) * l.fx,
        bid: (d.vwap / l.multiplier) * l.fx,
        complete: a.complete && d.complete,
      };
    } catch {
      return null;
    }
  };
  const [lb, sb] = await Promise.all([side(long), side(short)]);
  if (!lb || !sb) preliminary.push('order book unavailable on a leg: best bid / ask used instead of VWAP');
  else if (!lb.complete || !sb.complete) preliminary.push('book too thin for the whole position on a leg');
  const lp = lb ?? { ask: long.ask, bid: long.bid, complete: false };
  const sp = sb ?? { ask: short.ask, bid: short.bid, complete: false };
  const lf = feeOf(long.exchange);
  const sf = feeOf(short.exchange);
  const costs = carryCosts({
    longAsk: lp.ask,
    longBid: lp.bid,
    shortAsk: sp.ask,
    shortBid: sp.bid,
    longFee: lf.rate,
    shortFee: sf.rate,
  });
  if (!costs) return null;
  const horizons: CarryHorizonData[] = horizonsOf(long, short, s, now).map((h) => {
    const netPct = carryNetPct(h.f.expectedPct, costs);
    return {
      k: h.k,
      endsAt: h.end,
      hours: (h.end - now) / 3_600_000,
      settlementsLong: h.f.settlementsLong,
      settlementsShort: h.f.settlementsShort,
      ifHeldPct: h.f.ifHeldPct,
      expectedPct: h.f.expectedPct,
      netPct,
      netUsd: (netPct / 100) * s.positionUsd,
    };
  });
  const best = horizons.reduce((bi, h, i) => (h.netPct > horizons[bi]!.netPct ? i : bi), 0);
  const top = horizons[best]!;
  const strength = s.minNetPct > 0 ? top.netPct / s.minNetPct : top.netPct >= s.minNetPct ? 1 : 0;
  if (strength < s.resolveRatio) return null;
  const persistenceKnown = long.persistence !== null && short.persistence !== null;
  if (!persistenceKnown)
    preliminary.push('no settlement history on a leg: only its next settlement is counted');
  if (lf.source === 'default' || sf.source === 'default')
    preliminary.push(
      s.feeMode === 'maker'
        ? 'maker fees are the configured defaults'
        : 'fees are default taker rates, not your account tier',
    );
  const usdcLeg = [long, short].find((l) => l.fx !== 1);
  const conversion = usdcLeg && fxRate ? `1 USDC = ${fxRate.rate.toFixed(5)} USDT (${fxRate.source})` : null;
  const legData = (
    l: Leg,
    p: { ask: number; bid: number; complete: boolean },
    isLong: boolean,
  ): CarryLegData => ({
    exchange: l.exchange,
    symbol: l.symbol,
    url: l.row.instrument?.url ?? null,
    quote: l.row.instrument?.quote ?? 'USDT',
    rate: l.rate,
    intervalHours: l.intervalHours,
    rate24h: l.rate24h,
    nextFundingTime: l.nextFundingTime,
    persistence: l.persistenceData,
    entryPrice: isLong ? p.ask : p.bid,
    exitPrice: isLong ? p.bid : p.ask,
    bookComplete: p.complete,
    turnover24h: val(l.row.fields.turnover24h),
  });
  const asset = long.row.asset?.symbol ?? long.symbol;
  const data: CarryData = {
    asset,
    long: legData(long, lp, true),
    short: legData(short, sp, false),
    positionUsd: s.positionUsd,
    horizons,
    best,
    costs: {
      ...costs,
      longFee: lf.rate,
      shortFee: sf.rate,
      feeMode: s.feeMode,
      feeSource: lf.source === 'account' && sf.source === 'account' ? 'account' : 'default',
    },
    persistenceKnown,
    conversion,
    preliminary,
  };
  return {
    key: `carry:${asset}:${long.exchange}:${short.exchange}`,
    exchange: null,
    symbol: null,
    asset,
    direction: `LONG ${long.exchange} / SHORT ${short.exchange}`,
    value: top.netPct,
    title: `${asset}: carry ${pct(top.netPct)} net over ${top.hours.toFixed(1)} h (long ${exchangeName(long.exchange)} ${pct(long.rate24h * 100, 3)}/24h, short ${exchangeName(short.exchange)} ${pct(short.rate24h * 100, 3)}/24h)`,
    data,
    strength,
  };
}

const sched = (l: CarryLegData, now: number) =>
  `every ${l.intervalHours} h, next in ${duration(l.nextFundingTime - now)}`;

export function formatCarry(
  signal: { data: Record<string, unknown> },
  status: Parameters<typeof footer>[0],
): string {
  const d = signal.data as CarryData;
  const now = status.updatedAt;
  const b = d.horizons[d.best];
  const legLine = (role: string, l: CarryLegData) =>
    `${role} ${link(exchangeName(l.exchange), l.url)} ${esc(l.symbol)}: ${rate(l.rate)} (${pct(l.rate24h * 100, 3)}/24h), ${sched(l, now)}${l.persistence ? ` · ${l.persistence.sameSign}/${l.persistence.n} settlements same side` : ' · no settlement history'}`;
  const lines = [
    `🏦 <b>Carry</b> · ${esc(d.asset)} · long ${esc(exchangeName(d.long.exchange))} / short ${esc(exchangeName(d.short.exchange))}`,
    b
      ? `Best: <b>${pct(b.netPct)}</b> net (${b.netUsd >= 0 ? '' : '−'}${usd(Math.abs(b.netUsd))} on ${usd(d.positionUsd)} per leg) over ${b.hours.toFixed(1)} h`
      : '',
    legLine('Long', d.long),
    legLine('Short', d.short),
    `Entry (VWAP): buy ${price(d.long.entryPrice)} / sell ${price(d.short.entryPrice)} → ${pct(d.costs.entryPct, 3)}; exit with today's books ${pct(d.costs.exitPct, 3)}`,
    `Fees: 4 × ${d.costs.feeMode} (${(d.costs.longFee * 100).toFixed(3)} % + ${(d.costs.shortFee * 100).toFixed(3)} % per fill) = ${pct(-d.costs.feesPct, 3)}`,
    '<b>Horizons</b> (expected funding → net)',
    ...d.horizons.map(
      (h) =>
        `${h.k} settlement${h.k > 1 ? 's' : ''} (${h.hours.toFixed(1)} h; ${h.settlementsLong} long / ${h.settlementsShort} short): ${pct(h.expectedPct, 3)} (if rates hold ${pct(h.ifHeldPct, 3)}) → <b>${pct(h.netPct, 3)}</b>`,
    ),
    d.conversion ? `USDC converted: ${esc(d.conversion)}` : '',
    d.preliminary.length ? `⚠️ <b>Preliminary</b>: ${esc(d.preliminary.join('; '))}` : '',
    '<i>Funding rates are estimates until settlement. Payments against the position count on every settlement; later favourable ones are weighted by how often past ones kept the same sign.</i>',
    footer(status),
  ];
  return lines.filter(Boolean).join('\n');
}

export function createCarryScanner(deps: CarryDeps): ScannerDefinition<CarrySettings> {
  return {
    id: 'carry',
    intervalMs: 15_000,
    evaluate: (view, settings, now) => evaluateCarry(view, settings, deps, now),
    format: formatCarry,
  };
}
