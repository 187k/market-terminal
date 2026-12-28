import { SIM_DELAYS_SEC, SIM_RULES, type Logger } from '@mip/core';
import type { LiveContext, StrategyContext } from './context.js';
import type { Account, NewIntent } from './model.js';
import type { Decision, VariantDef } from './registry.js';
import { SettlementScan } from './strategies/funding-time.js';
import type { Trigger } from './trigger-feed.js';

/** A variant in its current version, with one account per entry delay. */
export interface ActiveVariant {
  def: VariantDef;
  version: number;
  enabled: boolean;
  accounts: Account[];
}

export interface DirectorOptions {
  ctx: StrategyContext & Partial<Pick<LiveContext, 'noteTwap'>>;
  submit: (rows: NewIntent[]) => Promise<number>;
  decline: (rows: NewIntent[], reason: 'rule' | 'missed', detail: string) => Promise<void>;
  logger: Logger;
}

/** After this no account could enter in time any more. */
const TOO_LATE_MS = Math.max(...SIM_DELAYS_SEC) * 1000 + SIM_RULES.missedAfterMs;

/** Brings triggers and schedules to the strategies and their decisions to the broker. */
export class Director {
  #variants: ActiveVariant[] = [];
  readonly #scan = new SettlementScan();
  /** Opportunities already decided, so repeated updates of one TWAP are not judged again. */
  readonly #decided = new Set<string>();
  readonly #log: Logger;

  constructor(private readonly o: DirectorOptions) {
    this.#log = o.logger.child({ component: 'director' });
  }

  setVariants(list: ActiveVariant[]): void {
    this.#variants = list;
  }

  get variants(): readonly ActiveVariant[] {
    return this.#variants;
  }

  async onTriggers(batch: readonly Trigger[]): Promise<void> {
    for (const t of batch) {
      if (t.scanner === 'twap') this.o.ctx.noteTwap?.(t.findingKey, t.kind, t.data);
      for (const v of this.#variants) {
        if (!v.enabled || v.def.scanner !== t.scanner || !v.def.onTrigger || !v.def.wants?.(t)) continue;
        if (this.o.ctx.now() - t.at > TOO_LATE_MS) {
          const late = { declined: '', asset: t.asset, dedupeKey: `${t.scanner}:${t.findingKey}:${t.at}` };
          await this.o.decline(
            this.#rows(v, late, t.at, t),
            'missed',
            'the simulator was not running when the signal came',
          );
          continue;
        }
        await this.#handle(v, () => v.def.onTrigger!(t, this.o.ctx), t.at, t);
      }
    }
  }

  /** Called every second: strategies that run by the clock. */
  async onClock(now: number): Promise<void> {
    const events = this.#scan.scan(this.o.ctx, now);
    for (const e of events)
      for (const v of this.#variants)
        if (v.enabled && v.def.onSettlement)
          await this.#handle(v, () => v.def.onSettlement!(e, this.o.ctx), now, null);
    if (events.length > 0)
      this.#log.info({ coins: events.length }, 'expensive funding settlements in one hour');
  }

  async #handle(
    v: ActiveVariant,
    decide: () => Promise<Decision | null>,
    at: number,
    t: Trigger | null,
  ): Promise<void> {
    let d: Decision | null;
    try {
      d = await decide();
    } catch (err) {
      // A failing strategy must not stop the others; the opportunity is lost and says so in the log.
      this.#log.error({ variant: v.def.id, trigger: t?.id, err: (err as Error).message }, 'strategy failed');
      return;
    }
    if (!d) return;
    const key = `${v.def.id}|${v.version}|${d.dedupeKey}`;
    if (this.#decided.has(key)) return;
    this.#decided.add(key);
    if (this.#decided.size > 20_000) this.#decided.delete(this.#decided.values().next().value!);
    const rows = this.#rows(v, d, at, t);
    if ('declined' in d) await this.o.decline(rows, 'rule', d.declined);
    else await this.o.submit(rows);
  }

  #rows(v: ActiveVariant, d: Decision, at: number, t: Trigger | null): NewIntent[] {
    const entry = 'plan' in d ? (d.entryAt ?? at) : at;
    return v.accounts.map((a) => ({
      accountId: a.id,
      dedupeKey: d.dedupeKey,
      triggerId: t?.id ?? null,
      asset: d.asset,
      decidedAt: at,
      plannedAt: entry + a.delaySec * 1000,
      priority: 'plan' in d ? d.priority : 0,
      plan: 'plan' in d ? d.plan : EMPTY_PLAN,
      signal: t?.data ?? null,
    }));
  }
}

const EMPTY_PLAN: NewIntent['plan'] = {
  legs: [],
  stop: null,
  target: null,
  exitAt: null,
  holdMs: null,
  refPrice: null,
  cancelOnEnd: null,
  reason: '',
};
