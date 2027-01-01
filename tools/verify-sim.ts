// Part of `npm run verify` (Stage 8): recomputes the demo-trading ledger from its stored fills and
// funding rows with the broker's own formulas (@mip/analytics). Read-only. Every posting must match to
// the last of its 8 decimals: balance = start + price results − fees + funding.
import {
  fillFeeUsd,
  fillSlippageUsd,
  fundingUsd,
  legGrossUsd,
  moneyText,
  parseMoney,
  toMoney,
  tradeNet,
  type Side,
} from '@mip/analytics';
import { SNAPSHOT_MAX_AGE_MS } from '@mip/bus';
import type { MarketKind, StoredSimLive } from '@mip/core';
import type { PrismaClient } from '@mip/db';
import { quoteKey, type Quotes } from '../apps/simulator/src/quotes.js';

interface Report {
  lines: string[];
  failures: string[];
  warnings: string[];
}

const sum = (xs: readonly bigint[]) => xs.reduce((a, b) => a + b, 0n);

export async function verifySimulator(prisma: PrismaClient): Promise<Report> {
  const failures: string[] = [];
  const warnings: string[] = [];
  // One snapshot of the database: the simulator may be writing meanwhile.
  const { accounts, trades } = await prisma.$transaction(
    async (tx) => ({
      accounts: await tx.simAccount.findMany(),
      trades: await tx.simTrade.findMany({
        include: { legs: { orderBy: { legNo: 'asc' }, include: { fills: true, funding: true } } },
      }),
    }),
    { isolationLevel: 'RepeatableRead', timeout: 60_000 },
  );
  const money = (d: { toFixed(n: number): string } | null) => (d === null ? null : parseMoney(d.toFixed(8)));
  const balances = new Map(accounts.map((a) => [a.id, money(a.startBalance)!]));
  let postings = 0;
  for (const t of trades) {
    const name = `virtual trade ${t.id} (${t.variantId}, ${t.asset})`;
    const same = (what: string, stored: bigint | null, computed: bigint) => {
      postings++;
      if (stored !== computed)
        failures.push(
          `${name}: ${what} is ${stored === null ? 'missing' : moneyText(stored)}, recomputed ${moneyText(computed)}`,
        );
    };
    const fees: bigint[] = [];
    const slippage: bigint[] = [];
    const gross: bigint[] = [];
    const funding: bigint[] = [];
    for (const l of t.legs) {
      const side = l.side as Side;
      if (l.market === 'spot' && (side !== 1 || l.funding.length > 0))
        failures.push(`${name}: its spot leg on ${l.exchange} is sold short or has funding`);
      const open = l.fills.find((f) => f.kind === 'open');
      const close = l.fills.find((f) => f.kind === 'close');
      if (
        !open ||
        (t.status === 'closed') !== (close !== undefined) ||
        l.fills.some((f) => f.qty !== l.qty)
      ) {
        failures.push(`${name}: the fills of its ${l.exchange} leg do not match its state`);
        continue;
      }
      for (const f of l.fills) {
        const fee = toMoney(fillFeeUsd(f.qty, f.price, f.fx, f.feeRate));
        same(`${f.kind} fee on ${l.exchange}`, money(f.feeUsd), fee);
        fees.push(fee);
        const orderSide = (f.kind === 'open' ? side : -side) as Side;
        const slip = f.mid === null ? 0n : toMoney(fillSlippageUsd(orderSide, f.qty, f.price, f.mid, f.fx));
        same(`${f.kind} slippage on ${l.exchange}`, money(f.slippageUsd), slip);
        slippage.push(slip);
      }
      if (close) gross.push(toMoney(legGrossUsd(side, l.qty, open.price, close.price, close.fx)));
      for (const p of l.funding) {
        if (p.settleAt <= t.openedAt || (t.closedAt && p.settleAt > t.closedAt))
          failures.push(`${name}: funding of ${p.settleAt.toISOString()} lies outside its holding period`);
        if (p.status !== 'done') continue;
        const amount = toMoney(fundingUsd(side, l.qty, l.multiplier, p.rate!, p.mark!, p.fx!));
        same(`funding of ${p.settleAt.toISOString()} on ${l.exchange}`, money(p.amountUsd), amount);
        funding.push(amount);
      }
    }
    same('total fees', money(t.feesUsd), sum(fees));
    same('total slippage', money(t.slippageUsd), sum(slippage));
    same('total funding', money(t.fundingUsd), sum(funding));
    if (t.status === 'closed') {
      same('price result', money(t.grossUsd), sum(gross));
      same('net result', money(t.netUsd), tradeNet(sum(gross), sum(fees), sum(funding)));
    }
    balances.set(
      t.accountId,
      (balances.get(t.accountId) ?? 0n) + tradeNet(sum(gross), sum(fees), sum(funding)),
    );
  }
  for (const a of accounts) {
    const stored = money(a.balance)!;
    const computed = balances.get(a.id)!;
    if (stored !== computed)
      failures.push(
        `virtual account ${a.id} (${a.variantId} v${a.version}, ${a.delaySec} s): balance ${moneyText(stored)}, recomputed ${moneyText(computed)}`,
      );
  }
  const count = (s: string) => trades.filter((t) => t.status === s).length;
  if (count('failed') > 0) warnings.push(`${count('failed')} virtual trades have no result (failed)`);
  return {
    lines: [
      `${accounts.length} virtual accounts, ${trades.length} trades: ${count('open')} open, ${count('closed')} closed, ${count('failed')} failed`,
      `${postings} postings and ${accounts.length} balances recomputed, ${failures.length} mismatches`,
    ],
    failures,
    warnings,
  };
}

/** Closing prices a moment apart may differ; more than this is a wrong price, not a moving one. */
const MAX_PRICE_DRIFT = 0.02;

/**
 * The open results of the Live tab: recomputed from the stored opening fills, fees and funding with the
 * closing prices the simulator states, and those prices compared with the market now.
 */
export async function verifySimLive(
  prisma: PrismaClient,
  read: () => Promise<StoredSimLive | null>,
  quotes: Quotes,
): Promise<Report> {
  const r: Report = { lines: [], failures: [], warnings: [] };
  const live = await read();
  if (!live) return { ...r, warnings: ['the simulator has not published live values'] };
  const age = Date.now() - live.ts;
  if (age > SNAPSHOT_MAX_AGE_MS)
    r.warnings.push(`live values of virtual positions are ${Math.round(age / 1000)} s old`);
  const trades = await prisma.simTrade.findMany({
    where: { status: 'open' },
    include: { legs: { orderBy: { legNo: 'asc' }, include: { fills: true } } },
  });
  let compared = 0;
  let old = 0;
  for (const t of trades) {
    const name = `virtual position ${t.id} (${t.variantId}, ${t.asset})`;
    const v = live.values[t.id.toString()];
    // Opened after the values were written: the next second has it.
    if (!v && t.openedAt.getTime() > live.ts - SNAPSHOT_MAX_AGE_MS) continue;
    if (!v?.pnl || live.ts - v.pnl.at > SNAPSHOT_MAX_AGE_MS) {
      old++;
      continue;
    }
    let gross = 0;
    let fees = Number(t.feesUsd);
    t.legs.forEach((l, i) => {
      const exit = v.exits[i]!;
      const open = l.fills.find((f) => f.kind === 'open')!;
      gross += legGrossUsd(l.side as Side, l.qty, open.price, exit.price, exit.fx);
      fees += fillFeeUsd(l.qty, exit.price, exit.fx, exit.feeRate);
      const q = quotes.get(quoteKey(l.exchange, l.symbol, l.market as MarketKind));
      const market = q && (l.side === 1 ? q.bid : q.ask);
      if (market && Math.abs(market / exit.price - 1) > MAX_PRICE_DRIFT)
        r.warnings.push(`${name}: valued at ${exit.price} on ${l.exchange}, the market is at ${market}`);
    });
    const net = gross - fees + Number(t.fundingUsd);
    compared++;
    if (Math.abs(net - v.pnl.net) > 1e-6)
      r.failures.push(`${name}: open result ${v.pnl.net.toFixed(6)}, recomputed ${net.toFixed(6)}`);
  }
  r.lines.push(
    `${compared} open results recomputed, ${r.failures.length} mismatches${old ? `, ${old} without a fresh price` : ''}`,
  );
  return r;
}
