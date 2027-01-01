# Stage 8: demo trading of strategies on virtual accounts

Specification: [stage-8-prompt.md](stage-8-prompt.md). Open problems and ways out: [Problem-Solution.md](Problem-Solution.md). Work goes phase by phase, and each phase waits for the owner's confirmation.

| Phase | Content | State |
| --- | --- | --- |
| 0 | Analysis and plan, no code | Done; answers in §9 |
| 1 | Broker and accounts | Done (§12) |
| 2 | First wave live: A2, B1, B3, B6, B8, C1, C4 | Running since 2026-12-28 15:50 UTC (§13) |
| 3 | Statistics, Demo page, daily message | Done (§14) |
| 3B | Live tab | Done (§15 look, §16 live data) |
| 4 | Backtest | Done (§17) |
| 5 | Spot, A1 | Done, accepted by the owner (§18) |
| 6 | Second wave | Not started |

Evidence tags: [L] measured on the local database or run on this PC, [C] read in the code, [?] not verified.

## 1. What was checked and how

- **Code and documents**: read on `main` at `4f7499c`.
- **Database** [L]: the local Docker stack had been stopped for 11 days. Only the PostgreSQL container was started, queried with read-only transactions and stopped again. The collector was not started, because it would have dropped the expired partitions (§6).
- **Baseline** [L]: `npm test` 771 passed, 8 skipped; Prettier clean. `npm run typecheck` first failed in `apps/api` because the generated Prisma client on this PC predated `price_alerts`; after `npm run db:generate` (gitignored output) it passes.
- **Not checked**: the running stack, Redis contents, exchange endpoints, the dashboard.

## 2. Findings that change the plan

### 2.1 One signal row is not one event

`SignalEngine` merges findings by coin and direction, and reopens the same row inside the cooldown. A cursor over new `signals` rows would therefore miss most events:

| Scanner | Rows | Reopens (no new row) |
| --- | ---: | ---: |
| fair-price | 169 | 1,136 |
| spread | 80 | 422 |
| open-interest | 293 | 345 |
| funding | 216 | 86 |
| carry | 44 | 46 |

[L], all stored signals. Further problems:

- **`data` is overwritten** while a signal is open, so a late reader sees a later state than the opening one [C].
- **Open Interest** keeps only the strongest exchange and window. If the 5 m window fires first, a later 30 m or 1 h finding only updates that row, and B3 needs exactly those windows. Since 2026-12-10, 139 of 185 rows had BingX as the primary exchange, always without a z-score [L], so B3 would reject them.
- **Ids are not in time order**: row 721 opened 19 s after row 722 [L]. A plain `id > cursor` read can skip a row that commits late.

**Proposal: an append-only table `sim_triggers`, written by the engine.** The signal lifecycle, Telegram and Performance do not change.

- A trigger is recorded per raw finding, before merging: scanner, finding key and, for Open Interest, each window past its threshold.
- It fires when strength crosses 1, and re-arms after the finding has been below `resolveRatio` for `resolveAfterSec`. The Telegram cooldown does not apply.
- Kinds: `fired`, `updated` (TWAP order details or status), `ended`.
- Each row holds a full copy of `data`, the evaluation time, and a hash of the scanner settings in force.
- One serial writer in the engine keeps commit order equal to id order. Redis publishes a wake-up; the simulator also polls by cursor every second, so a missed message costs at most a second.
- `UNIQUE (account_id, trigger_id)` on trades and skips makes a repeated trigger harmless.

### 2.2 B5 cannot fire as written

Crowd opens a `crowded` signal only when open interest rose by at least 1 % over the last hour (`minOiRisePct` 1, `oiWindowHours` 1; `crowdedSide` in `packages/analytics/src/crowd.ts`). B5 requires that open interest does **not** rise over the last hour. Both cannot hold at the moment of the signal.

**Proposal:** the signal arms the coin for 24 h. Entry happens at the first moment both B5 conditions hold, and the entry delay is counted from that moment.

### 2.3 `passed` cannot be reached with default fees

`passed` requires real fees. The collector can fetch an account tier only for Bybit (read-only key) and Hyperliquid (wallet address); the other six always use defaults [C]. All 44 stored carry signals were on default fees [L].

**Proposal:** the owner reads the rates from each exchange's own fee page and enters them once in `.env` with a date. The simulator treats them as `owner` fees, not assumed ones. Without them everything works, but no variant that trades on those exchanges can pass.

### 2.4 A1 and A2 cannot collect 50 trades in 28 days

With five open trades per account:

- A2 held for 9 settlements of an 8 h contract lasts up to 72 h: at most 5 × 28 ÷ 3 ≈ **47 trades**.
- A1 held for 14 days: at most 5 × 2 = **10 trades**.

Earlier exits raise the number, but the target is not dependable.

**Proposal:** keep the limits and the 50 / 20 rule; let `confirmation` for A1 and A2 run until the numbers are there. The verdict stays `insufficient_data` meanwhile.

### 2.5 B8 will be rare

- Of 122 confirmed TWAP signals, 82 never received the order details (the watcher follows 10 wallets, an exchange limit per IP) [L].
- Of the 40 with details, 2 met "≥ 15 min left and remainder ≥ 5 % of normal turnover" in their last stored state [L]. The figure at opening may be higher.
- Details usually arrive after the signal opens, so B8 must act on an `updated` trigger, not on `fired`.

The rule stays as written; B8 will probably remain `insufficient_data` for a long time.

### 2.6 Continuous operation is a precondition

Between 2026-12-10 and 12-17 this PC recorded about **14.5 h** of live books and **8.3 h** of trade flow [L]. Exploration plus confirmation needs 42 days of near-continuous running, Activity needs 3 days of same-time-of-day history and Crowd 72 h. On a PC that sleeps, results would mostly be `gap`, `missed` and `failed`.

### 2.7 Early evidence on A3

The existing Spread paper trades: 73 closed, −$397.77 in total, mean −0.54 % per trade; those closed on signal resolution lost $5.64 on average, of which only $2.20 was fees [L]. This is one short period and another exit rule, but A3 starts from a negative prior.

## 3. Strategies against the available data

"Trigger" means `sim_triggers` (§2.1). "Snapshots" is `market_snapshots`, "flow" is `trade_flow_1m`.

| Id | Ready? | Where the inputs come from | Gap or decision |
| --- | --- | --- | --- |
| A1 | Phase 5 | Funding, settlements | No spot data at all. The rule "compare perp with perp only" in `CLAUDE.md` must be relaxed for basis |
| A2 | Yes | Trigger `carry`: legs, horizons, persistence, costs. Exit forecast: `carryFunding`, `carryNetPct` | "9 settlements" = of the slower leg, as in the bot's horizons. Outliers exist: LYN showed net +64.9 % with 48 %/24 h funding [L] |
| A3 | Yes | Trigger `spread` | "Lagging feed" = `lowReliability` or `leadLagNote` |
| B1 | Partly | Trigger `liquidations` exhausting: side, CVD over 5 min | Cascade start, extreme, starting price and funding before the cascade are not in the signal. `oiChangePct` covers only the last 5 min: it was negative in 5 of 12 exhausting signals [L]. See below |
| B2 | Yes | Trigger cascade | — |
| B3 | Partly | Trigger per window; snapshots; flow | The second exchange's price move is not in the signal, only its OI change, so it is computed from snapshots. ΔOI ÷ volume was missing in 196 of 293 rows [L], mostly because BingX candle volume has no documented unit |
| B4 | Yes | Trigger, `scenario` | "Stop 1.5σ" has no horizon in the prompt: 4 h, like B3. Window: the one that fired |
| B5 | After §2.2 | Trigger `crowd`; candles; snapshots | "No new extreme for 6 h" = the 24 h extreme is older than 6 h |
| B6 | Yes | Live funding, next settlement, `funding_settlements` | §3.2 |
| B7 | Yes | Trigger `activity`: price direction | No activity signal has ever been stored; needs 3 days of continuous flow |
| B8 | Partly | Trigger `twap`, `updated`; snapshots | `priceChangePct` starts at the first slice in a 30 min window, not at the TWAP start: the price at `startedAt` comes from snapshots. σ horizon = minutes since the start |
| B9, B10 | Yes | Triggers `listings`, `whales`; snapshots | Observation only |
| C1 | Yes | `candles_1m`, 7 days | BTC leg on the same exchange as the coin. Needs at least 3 days of common minutes, else skip `rule` |
| C2 | Yes | Trigger `fair-price`, basis `consensus` or `both`; live consensus from `consensusPrice` | — |
| C3 | Yes | BTC 4 h candles over public REST; Crowd | Crowd covers four exchanges and tier 1 only. No crowd data = no veto, marked on the trade |
| C4 | Yes | Live books, `lead_lag_moves` | Stop and target are computed on the exchange actually used |

The count is 30: A 3; B1, B2, B3, B5, B7, B8 × 2 = 12; B4 × 2 = 8; B6 × 2 = 4; C2 1; C3 2. The first wave is 11 variants × 3 delays = 33 accounts, all of them 90.

### 3.1 B1 details

- **Cascade start**: the engine adds an optional `startedAt` to the liquidation payload (first time the cascade reached its threshold, minus the window).
- **Extreme**: flow high / low of the traded exchange from the start on, plus the live last price for the unfinished minute. Flow exists for all eight exchanges.
- **"OI fell"**: median change from the cascade start until now.
- **"Skew smaller"**: median funding per 24 h now, compared with the snapshot at the cascade start.

### 3.2 B6 details

From 30 days of settlements [L]: 1,736 coin-events with |rate| ≥ 0.1 %, about 58 a day on 84 coins; up to 18 coins at one moment, more than five at 71 of 583 moments.

- **More than five at once**: largest |rate| first, then coin code. The rest are skipped as `limit`.
- **Several exchanges for one coin**: the largest |rate| decides; if signs differ, skip as `rule` (10 of 1,736 cases).
- **Hourly contracts** gave 4,045 of 7,234 qualifying settlements. "60 minutes before" is then the previous settlement, when the new rate has barely formed, and "after" overlaps the next "before". Kept as written, with a breakdown by funding interval.

## 4. Architecture

```
engine ── sim_triggers ──▶ simulator: strategies ─▶ intent ─▶ broker ─▶ ledger (PostgreSQL)
   └── wake-up over Redis ──▶    ▲                             ▲              │
                         mip:market:* (1 s)            DepthFetcher           ▼
                                                    (own small budget)   api ──▶ web
```

- **`apps/simulator`**: heartbeat `simulator`, its own Compose service, dev script and Dockerfile lines.
- **No keys**: the other services load the whole `.env` through `env_file`. The simulator must not; it gets an explicit list (database, Redis, log level, its Telegram token and topic).
- **No order code**: a test scans the package for order, account and signing endpoints and for imports of the fee client. At run time its REST client accepts only the eight public order-book paths, plus the BTC candle path for C3.
- **Pure functions** go to `@mip/analytics`: fill, P&L, sizing, liquidation, stop checks, beta, clustering, bootstrap, Holm.
- **Shared engine code** the simulator also needs (`view.ts`, `fees.ts`, `VolatilityBook`, `SettlementBook`) moves to `@mip/bus` and `@mip/db`, and the engine re-exports it. No behaviour change.
- **Frozen inputs**: scanner settings are editable in the dashboard, and an edit would silently change a strategy's input. The settings hash is part of the variant version, so an edit starts a new version and a new account. No setting is changed from its default today [L].

## 5. Execution rules that need a definition

These are the values that will be used unless the owner objects.

| Topic | Rule |
| --- | --- |
| Stop and target trigger | Last price, once a second. `candles_1m` is also last-price based, so restart recovery and the controls use the same trigger. The fill is at the order book |
| Liquidation | Mark price. Maintenance margin = 1 ÷ maximum leverage, at least 1 %; 10 % when the maximum is unknown (Binance and BingX publish none without a key). Deliberately worse than the real tables |
| Order book age | Requested at execution, no reuse beyond 1 s (the engine's cache is 5 s). No answer within 5 s: top of book if it covers the size, else `no_book` |
| Exit without a usable book | Retry every second. After 15 min: `failed` |
| Lot step and minimum | Not in `InstrumentInfo` today. The recorded instrument payloads carry them, so the parsers get nullable `qtyStep`, `minQty`, `minNotional`. Unknown stays unknown and is noted on the trade |
| Funding mark | Only Binance and BingX report it. Elsewhere the snapshot just before the settlement is used, as in Spread paper trades |
| Funding timing | Settlements reach the database 2–10 min later, or up to 30 min after a miss. The trade stays provisional until then |
| Money | Each posting is rounded once to 8 decimals and stored as `DECIMAL(28,8)`; balances are sums of postings, so `npm run verify` can require exact equality |
| Recovery after downtime | Waits for `candles_1m`. The collector refills at most 24 h (`CANDLE_BACKFILL_HOURS`), so a longer outage gives `failed` |
| Confidence bound | One-sided 5 % from the cluster bootstrap (the lower end of the 90 % interval), Holm over the variants in confirmation |
| Better than random | Lower bound of the difference above zero. Better than 1 h late: difference of the means above zero |
| Controls for B6 and B8 | "1 h late" would fall after the exit. The whole window is shifted by 1 h with the same holding time |
| Random entry when signals are dense | Coins with hourly funding may have no moment 4 h away from a signal. Use what exists, at least 5; otherwise leave the trade out of the comparison and show the share left out |

## 6. History, disk and retention

**Stored history** [L]:

| Data | Really recorded | Retention |
| --- | --- | --- |
| `candles_1m` | 7 days between 12-10 and 12-17, 151–1,294 minutes a day | 7 days |
| `market_snapshots` | Live books in 872 minutes; four of the eight days hold only backfilled 5-minute OI | 7 days |
| `trade_flow_1m` | 496 minutes on four days | 7 days |
| `liquidations` | 39,311 events; feeds connected in 1,419 minutes | 30 days |
| `funding_settlements` | 2026-11-09 to 12-17, complete | forever |

- **The next collector start deletes all of the minute data above.** Partition maintenance runs first and everything is older than 7 days; 2026-12-17 has not been rolled up. Raise the retention or take a dump before starting.
- **Backtest (phase 4)**: B6 is feasible once 30 days of candles exist, B1 and B3 / B4 / C2 only on data still to be collected.

**Size at full operation** (about 1,370 instruments, bytes per row measured): candles 0.36 GB a day, flow 0.34 GB, snapshots 0.45 GB. Seven days plus the running day is about **9 GB**; the deployment guide still says 1.1 GB.

**Controls need longer candles.** They are computed after the calendar week closes, when Monday's candles are about to be dropped, and trades last up to 3 days. Proposal: `CANDLE_RETENTION_DAYS=35`, about **+10 GB**. Snapshots and flow stay at 7 days, because the 5-minute bars keep OI and flow for 180 days. Simulator tables add an estimated 25 MB a day or less.

## 7. Load on the exchanges

Books are fetched only at entry and exit, and accounts that trade the same coin at the same second share one book.

- **Average, first wave**: about 3,000 requests a day over eight exchanges, dominated by B6. This is an estimate from the signal rates above, not a measurement.
- **Peak**: at 00, 08 and 16 UTC five coins × up to three venues plus BTC, about 20 requests within a second or two, 2–5 per exchange.
- **Tightest limits**: MEXC and OKX, 10 requests per 2 s, already shared by collector, engine and API.
- **Budget**: a separate limiter with 10 % of each exchange's limit, low priority. On MEXC and OKX that is one request per 2 s; when it does not suffice, C4 uses fewer candidates and the fill falls back to top of book.
- **Bans**: `mip:pause:<exchange>` is read before every request. The engine re-reads it only once a minute.

After launch, compare 429 counts and scanner run times with the values from before.

## 8. Database schema (proposal)

No foreign key to `signals`, so signal retention cannot touch the history.

| Table | Main columns |
| --- | --- |
| `sim_triggers` | id, at, scanner, kind, finding key, asset, exchange, symbol, direction, strength, data, settings hash |
| `sim_variants` | id + version, params, params hash, wave, stage (`exploration` / `confirmation`), stage since, enabled |
| `sim_accounts` | variant, version, delay (0 / 30 / 300 s), start balance; unique per variant, version and delay |
| `sim_trades` | account, trigger, asset, side, status (`pending` / `open` / `closed` / `failed`), planned and real entry time, stop, target, time limit, exit reason, P&L parts, MFE / MAE, flags (`gap`, `feesAssumed`, `provisional`), signal copy, params hash |
| `sim_legs` | trade, exchange, symbol, side, quantity, multiplier, leverage, margin, liquidation price, venue alternatives |
| `sim_fills` | leg, open / close, time, price, quantity, fee and its source, slippage, book source and age, levels used |
| `sim_funding` | leg, settlement time, rate, mark, amount, status; unique per leg and settlement |
| `sim_skips` | account, trigger, time, reason, detail |
| `sim_equity` | account, time, balance, open P&L; every 5 min and at each event |
| `sim_controls` | trade, kind (`random` / `late` / `flipped` / `replay`), entry, exit, net |
| `sim_observations` | trigger, horizon, move, premium |
| `sim_coverage` | minute, simulator running, fresh exchanges |

`sim_variants` and `sim_coverage` are additions to the prompt's list: the first stores the stage the owner sets, the second the coverage figure of §8. The simulator tables are kept indefinitely, except `sim_triggers` without a trade (90 days).

## 9. Owner's answers (2026-12-28)

1. **Where it runs**: on this PC. Sleep and downtime then give `missed` entries, `gap` marks and `failed` trades, and coverage shows how much was lost.
2. **`sim_triggers`** written by the engine: agreed.
3. **B5** arms for 24 h and enters once both conditions hold: agreed.
4. **Fees**: the owner enters their own rates in `.env` (`SIM_TAKER_FEES`). Not entered yet, so every trade is `feesAssumed` for now.
5. **A1 and A2**: confirmation runs until 50 trades and 20 clusters are reached.
6. **`CANDLE_RETENTION_DAYS=35`**: set in `.env` and as the default.

No objection was raised to the definitions in §3 and §5, so they apply.

## 10. Documentation that differs from the code or the data

- **Backups contain the minute data.** `docker/backup.sh` excludes `market_snapshots`, but since the tables are partitioned the option no longer matches: a dump listing shows every partition of snapshots, candles and flow [L]. `--exclude-table-data-and-children` (or excluding the `partitions` schema) would fix it.
- **`price_alerts`**: `HANDOFF.md` says the migration is applied to the local database. It is not on this PC [L]; the next deploy applies it.
- **Carry and Spread rows in `HANDOFF.md`** describe the Stage 6 to early Stage 7 state (five scanners, seven exchanges in places).
- **`stage-4-scanners.md`** says Binance OI is polled every 30 s; it is 15 s since Phase 2A.
- **`deployment-proxmox.md`**: "database near 1.1 GB" and a 40 GB disk predate candles and flow. This database is 2.4 GB with only a few hours of live recording.
- **CVD in Open Interest signals** comes from the size-filtered trade stream and covers at most 30 min. B3 will use the full flow.

## 11. Plan for phase 1

1. Migration for the `sim_` tables; `sim_triggers` writer in the engine, with tests that Telegram, lifecycle and outcomes are unchanged.
2. Lot fields in the instrument parsers, tested on the recorded payloads.
3. Pure functions and their tests: fill, both P&L forms, multiplier and USDC, funding of both signs, stop on a price jump, liquidation, sizing.
4. `apps/simulator`: registry, accounts, trigger cursor, delays, broker, stops, funding, recovery.
5. Compose service without keys, status page entry, forbidden-endpoint test.
6. `npm run verify` recomputes every balance from the stored fills.

Phase 1 opens no strategy trades: the registry is filled in phase 2.

## 12. Phase 1 as built

### What exists

| Part | Where |
| --- | --- |
| Arithmetic: money, size, fill, results, funding, liquidation, stops, gap replay | `packages/analytics/src/sim.ts` |
| Broker, funding, books, trigger feed, coverage, PostgreSQL ledger | `apps/simulator/src/` |
| Trigger recorder | `apps/engine/src/triggers.ts`, called by `ScannerRunner` before the signal engine |
| Order step, minimum size and value per contract | the eight `parse.ts` files, `InstrumentInfo` |
| Tables | migrations `20261228150000_sim_trading`, `20261228160000_sim_state` |
| Recalculation of the ledger | `tools/verify-sim.ts`, section 6 of `npm run verify` |
| Check at real prices in a throwaway database | `tools/sim-smoke.ts` (`npm run sim:smoke`) |

The registry (`apps/simulator/src/registry.ts`) was empty in phase 1; phase 2 filled it (§13).

### Differences from the proposal in §8

- **`sim_intents` replaces `sim_skips`.** One row per account and opportunity, `pending`, `opened` or `skipped` with the reason. One unique key then prevents a second trade in every case, restarts included.
- **`sim_state`** holds the read position in `sim_triggers`.
- **`sim_controls` and `sim_observations`** are created with the phases that fill them (3 and 6).
- **The opportunity key is the finding and its time**, not the trigger id, so a trigger written twice still counts once.

### Formulas

- **Size**: $1,000 ÷ mid price, rounded down to the order step. Two legs on one coin get the same quantity.
- **Fill**: size-weighted price through the visible book. **Slippage** is measured against the mid price, so it includes half the spread; above 0.3 % the entry is cancelled.
- **Result** = price result between the fills − fees + funding. Slippage is already inside the price result and shown separately.
- **Hyperliquid**: price result, fee and funding are converted at the USDC rate of their own moment.
- **Liquidation**: mark price at which margin + result = quantity × price × (maintenance rate + fee). The leg then loses exactly its margin, funding included.
- **Funding** = −side × settled rate × quantity × mark, booked only from `funding_settlements`.
- **Open value**: a long at the bid, a short at the ask, exit fee included; empty when a price is stale.

### Time without checks

A position not checked against fresh prices for more than 60 s (restart, sleeping PC, exchange outage) is replayed from `candles_1m`:

- Stop at the minute's worst price, target at its own price less the entry's slippage, time limit at the worst price of its minute. The loss is capped at the margin.
- An exit that becomes due while the candles are still missing is made at real prices but held back. It counts only if the candles show that nothing had closed the position earlier.
- More than 5 % of the minutes missing after 60 minutes of waiting: `failed`.
- An exit rule of a strategy, such as "the gap closed", cannot be judged in a gap. The position carries on and is marked `gap`.

### Triggers

- Recorded for every scanner except Funding and Lead-lag, which no strategy uses.
- A finding that begins within 2 minutes of an engine start, or after a pause of a minute, has `ageKnown = false`: it may have begun long before. B1 and B3 decline those; A2 and B8 judge the present state and may enter.
- Findings open before a restart do not fire again.

### Assumptions

- Maintenance margin 1 ÷ maximum leverage, 1 % to 10 % (§5).
- Gate contracts with decimal sizes publish no step: the size is not rounded and the trade carries `lotUnknown`.
- Liquidation inside a gap is judged on last prices, because candles have no mark (`markAssumed`).
- A settlement unknown after 48 h is left out and the trade says `fundingMissing`.

### Checked by tests

861 tests pass. New ones cover every rule of §5 of the prompt: long, short and two-leg results; multiplier and USDC; funding of both signs on both sides; a stop on a price jump; liquidation; limits; skip reasons; entry delay; restart with an open position; a repeated opportunity; stale data; outages; lost database answers; the lot rules on recorded payloads; the trigger recorder; and the ban on order, account and signing code.

### Checked live (2026-12-28, 14:43 to 15:27 UTC)

- **Fills at real order books on seven exchanges**, a USDC / 1000x pair, a stop, a restart with 8 open trades, a 100 s pause replayed from candles with the exits held back until then. All closed; 85 postings and 3 balances recomputed, no mismatch. This ran in a throwaway database, not in the real accounts.
- **Funding**: the 15:00 settlement of two Hyperliquid positions was booked at the settled rate with the right signs.
- **Stack**: the simulator container runs without exchange keys, keeps its read position over a restart and counted 60 checks in complete minutes. No HTTP 429 on the seven connected exchanges. Scanner run times look normal, but there is no earlier measurement on this day to compare with.
- **Triggers**: about 250 rows in 40 minutes, roughly 10 MB a day.

### Found and fixed on the way

- **One BingX candle in five was never stored.** BingX rounds the end time of a candle request up and counts that candle, so each sync lost its oldest one. Older than Stage 8; it also affected the volatility figures. Since the fix the stored minutes have no holes. Lost minutes from before stay lost.
- **Hyperliquid sends no candle for minutes without trades.** On that exchange such a minute counts as "nothing traded" in a gap, not as lost data.

### Not checked

- **Binance**: its ban on the shared WARP address began before our first request and lasted beyond the check. Binance fills are covered by the recorded order book only.
- **Liquidation live**, and a real sleep of the PC (the pause was simulated by not checking).
- **A long run**: memory, load and disk growth over days.
- **The dashboard**: only the new process badge changes in this phase; it was not looked at.
- **`npm run verify`** ends with an error for reasons outside this stage: INIT really traded up to 30 % apart between exchanges during the check, which the tool reports as a possible mapping problem.

## 13. Phase 2 as built: the first wave

Eleven of the 30 variants, each with three accounts (0 s, 30 s, 5 min): A2; B1, B3, B8 and their hedged versions; B6 before and after the settlement, plain and hedged. Rules and parameters are in `apps/simulator/src/strategies/`, one file per strategy, with a test for every condition.

- **`Director`** hands each trigger to the strategies that want it, and looks once a second for expensive settlements 60 minutes away. A decision becomes one intent per account; a refusal is stored with its reason.
- **`StrategyContext`** is everything a strategy may see: live prices and rows already stored. A decision cannot ask for later data.
- **Version** = hash of rules number, parameters, account rules and the detection settings of the scanner it depends on. Message settings do not count.
- **C4** ranks the fresh, not lagging exchanges by half the spread plus fee, compares the real books of the best three and enters at the cheapest. What was compared is stored with the trade. A lagging exchange is one that moved later in at least half of at least five moves of the last 24 h, by 300 ms or more in the median.
- **C1** adds the opposite BTC position on the same exchange, $1,000 × beta (one-minute returns over 7 days, at least 3 days of them, limited to 0–3).
- **Entries due together** in one account are filled side by side, the strongest first; a place left by a failed entry goes to the next.

### Definitions that the prompt left open

| Strategy | Definition |
| --- | --- |
| A2 forecast | After each settlement, expected funding over 1, 3 and 9 settlements of the slower leg, within the time left. All of them negative: exit. Entry costs are sunk and exit costs are due either way, so neither is counted |
| B1 cascade start | Start of the window in which the cascade first reached its threshold (`startedAt`, new in the Liquidations payload) |
| B1 levels | Computed on each exchange from its own prices; the stored extreme needs 90 % of the minutes recorded |
| B3 volume and CVD | From the full trade flow of the window on the signal's exchange, at least 90 % recorded |
| B6 decision | 10 s after the hour mark, so that hourly contracts already show their next settlement. A settlement missed by a pause is not caught up |
| B8 decision | Once per order, when its details first become known. σ of "not moved more than 1σ" covers the time since the order began |
| Slippage limit of 0.3 % | For every leg, the hedge included |

### Checked

- **Tests**: every entry condition and exit of the five strategies, both directions, hedge, exchange choice, version hash, entries after a pause, a stopped variant, a failing strategy.
- **Live**: A2 opened its five trades per delay within half an hour; they survived three restarts, and the 16:00 UTC funding was booked. B3 and B8 judged live signals and declined them with reasons.
- **Live, in a throwaway database**: B6 decided on 24 to 28 coins with expensive funding and entered on eight exchanges, **Binance included**; 135 postings recomputed without a mismatch. The first run showed entries up to 22 s late, because they waited for each other; now it is about 5 s for 15 at once.
- **Not seen live**: a B1 entry, a B3 entry, a B6 entry at its real time (the first is due at 19:00 UTC), a B8 entry, any hedged trade (three days of candles are needed), and an exit of A2.

## 14. Phase 3 as built: statistics, page, message

### Statistics (`packages/analytics/src/sim-stats.ts`, `packages/db/src/sim-report.ts`)

- **Clusters**: trades opened within the holding horizon of the first trade of the cluster, at least 1 h, at most 24 h.
- **Interval**: 2,000 draws of whole clusters with a fixed seed. **Holm** over the variants in confirmation; adjusted p-value at most 0.05.
- **Controls** (`apps/simulator/src/controls.ts`): hourly, for trades whose UTC week has closed two hours ago. `replay` recomputes the trade itself on candles, `random` takes up to 20 minutes of the same week at least 4 h from a signal, `late` one hour later, `flipped` the other side; all with the trade's own stop and target distances, holding time, fees, slippage and the settled funding. Fewer than 5 usable random minutes: no comparison, with a note.
- **Group A** is compared with BTC and ETH carry at the same time and for the same duration, on the pair of exchanges with the largest funding difference, whatever it pays.
- **Verdict**: `passed` needs every condition of §8 of the prompt. `failed` needs a full sample in confirmation and a broken condition. Missing controls or assumed fees leave it at `insufficient_data`. Only trades with final funding count.
- **Failed trades** count as a share and are shown in every table.
- **Drawdown** is measured on closed trades.
- **Market regime**: BTC over 24 h at the decision, ±2 %.
- **Holding**: BTC and equal parts of the tier-1 coins on Bybit since the first variant started.

### API (session required)

`GET /api/sim/overview`, `GET /api/sim/variants/:id?delay=`, `GET /api/sim/trades?variant=&delay=&status=&limit=&before=`, `GET /api/sim/trades/:id`, `PUT /api/sim/variants/:id/enabled`. The last one is the only change the dashboard can make: it stops new entries, and open trades run to their exit.

### Stages

Moving a variant is done by hand, not in the dashboard: `npm run sim:stage` lists, `npm run sim:stage -- B1 confirmation` moves. Only trades opened afterwards count.

### Demo page

`#/demo`: variants with verdict, number of trades and interval, in a fixed order. `#/demo/<variant>`: rules, conditions, delays, curve with its control, breakdowns, trades, reasons for not entering. `#/demo/<variant>/<trade>`: fills per leg, fees, funding, compared exchanges, signal, link to the terminal. "Virtual money" is always visible.

### Daily message

One silent message shortly after 00:05 UTC, only with `TELEGRAM_CHAT_ID`, `TELEGRAM_DEMO_BOT_TOKEN` and `TELEGRAM_DEMO_TOPIC_ID`: closed trades by variant, open trades, changed verdicts, problems. After a pause only the last finished day is reported.

### Checked

- **Tests**: 929 in total; clusters, interval, Holm, every condition of the verdict, controls, report, routes, message (length, retry, no token in errors).
- **In the browser** at 1440 px and 375 px, with a temporary login: overview, variant, trade, curve, Stop. No console errors, no sideways scrolling.
- **Controls** once on real candles in a throwaway database.
- **Not checked**: the first regular run of the controls (Monday 2027-01-04, 02:00 UTC), a message to a real Telegram topic (no token set), the page with hundreds of trades.

## 15. Phase 3B, step 1: the Live tab on recorded data

The prompt (§10) asks for a static screen first. This is that screen; nothing is connected to live data yet, and the production build does not contain it.

### How to see it

`npm run dev:web`, then `http://localhost:5173/#/live-preview`. It needs no login and no running stack. `npm run record:live` replaces the recording from a running stack with a simulator; it only reads.

### What exists

| Part | Where |
| --- | --- |
| Data of the tab: `SimLiveDto` with every figure already summed up | `packages/core/src/types/sim.ts` |
| Page: strip, market, sources, strategies, positions, feed | `apps/web/src/live/LivePage.tsx` |
| Panels for a strategy, a position and a source | `apps/web/src/live/LivePanel.tsx` |
| Sphere and lines on a canvas under the HTML cards | `apps/web/src/live/flow.ts` |
| Board: place, zoom, layout of positions (§16) | `apps/web/src/live/board.ts` |
| Level bar | `apps/web/src/live/levels.ts` |
| Recording, its tool, the development-only entry | `recorded.json`, `tools/record-live.ts`, `LivePreview.tsx`, `App.tsx` |

Labels and number formats shared with the Demo page moved to `apps/web/src/simLabels.ts`, the page tabs to `PageTabs.tsx`.

### What the drawing means

- **Width of a line**: events of the last hour. **Dot on a line**: one of those events; its place is its time, newest at the right end.
- **Strands between a source and a strategy**: divided like the decisions of the hour. Bright = entered, amber = waiting, grey = skipped.
- **Line to a position**: green or red by its result if closed now, grey when a price is old.
- **Exchange on the orbit**: bright = connected and fresh, dim = part of the data is missing, empty ring = no data.
- **Level bar**: right is always the profitable side, also for a short. Pairs have no levels and say "leaves by rule".
- Nothing moves. Pulses for real events come with the live data.

### Definitions

- **Result of an open position** = price result at the bid (long) or ask (short) − entry and exit fees + booked funding. This is what the closed trade would show. `sim_equity.openPnl` leaves the entry fee out, because the balance already contains it.
- **Costs today** = fees and slippage of every fill since 00:00 UTC, of open trades too.
- **Figures of a strategy** are sums over its variants. The verdict stays per variant.

### The recording

Made on a second PC that has no simulator history, in a throwaway PostgreSQL and Redis with the collector, the engine (no Telegram) and the simulator running from source. The trades are real virtual trades at real order books. The accounts of the running test were not touched. It ran for 66 minutes: 22 trades, 5 of them closed; `npm run verify` recomputed 184 postings and 33 balances without a mismatch. The throwaway stack is gone; only the recording is left.

### Checked

- **Tests**: level bar for both sides, a price beyond the stop, missing prices; number and colours of strands.
- **In the browser** at 1920 × 1080, 1440 × 900 and 390 × 844: no sideways scrolling, no errors from the page.
- **Load**, with a temporary multiplied copy of the recording: 14 strategies and 100 positions; one drawing of the busiest case takes about 5 ms of script time.
- **Build**: no file of the preview and nothing of the recording in `dist`.

The steps left open here (live data, pulses, search, chart, failure screens) are described in §16. The preview stays for work on the look; `npm run record:live` now records the server's own answer.

## 16. Phase 3B, step 2: live data

### How it flows

```
simulator ── every second: value of each open position ──▶ Redis mip:sim:live ─┐
PostgreSQL ledger ── read again only when it changed ──────────────────────────┴▶ api ── /ws sim:<delay> ──▶ #/live
```

| Part | Where |
| --- | --- |
| Value of an open position, expensive funding | `apps/simulator/src/live.ts`, called by `main.ts` after each tick |
| Redis value | `mip:sim:live` (`packages/bus/src/sim-live.ts`) |
| Joining both, pure and tested | `assembleSimLive` in `apps/api/src/sim-live.ts` |
| Route and topic, same answer | `GET /api/sim/live?delay=0\|30\|300`, topic `sim:<delay>` |
| Page on live data, failure screens | `apps/web/src/live/LiveTab.tsx`, `old.ts` |
| Pulses | `apps/web/src/live/pulses.ts` |
| Chart of a position | `apps/web/src/live/PositionChart.tsx` |
| Search | `apps/web/src/live/LiveSearch.tsx`, `search.ts` |
| Check of the open results | `verifySimLive` in `tools/verify-sim.ts`, section 6 of `npm run verify` |

### Rules

- **The simulator values positions itself**, with the prices, fee rates and USDC rate it trades with. The API adds nothing, and the browser computes no result.
- **Old values**: a position without fresh prices keeps its last value with its own time. After 5 s it is grey, shows its age and is left out of every sum. No value at all is "no price", not zero.
- **The ledger** is asked once a second whether anything changed (newest ids, open and waiting counts). Only then, or after 10 s, it is read again. Entries and exits therefore appear within one or two seconds.
- **The curve of a card** uses every third stored 5-minute point of 24 h; none is invented. One missing account value leaves a gap.
- **Pulses** run only for events that are new since the last answer and at most 15 s old: signal to source, decision to strategy, entry on to its position, exit back from it. Nothing is replayed after a reconnect, a switch of the delay or a hidden tab. Without events no frame is drawn. `prefers-reduced-motion` switches them off.
- **Chart**: candles of the exchange per coin, with signal, entry, stop and target. A pair shows both prices and the gap. The chart uses the terminal's candle source, so it asks the exchange only while the panel is open.
- **Search** (`Ctrl/⌘+K`) is plain text over strategies, sources, open positions and the latest 200 trades. A finished trade opens on the Demo page.

### The scene is a board

Since 2027-01-01, at the owner's request. Before, the cards were squeezed into the window: in a low window the page was cut off, cards overlapped, and the panel covered the positions.

- **Cards have a fixed size and place** on a sheet; the stage is a window on it. More strategies or positions make the sheet larger, never the cards smaller. Every position has its card ("+N more" is gone).
- **Move**: drag anywhere, also on a card, with the mouse or a finger; arrow keys. **Zoom**: wheel, pinch, `+` and `−`. **Show all**: button or `0`.
- **Untouched, it shows everything** and follows the window, down to 50 %. Once moved by hand, it stays where it was put until "Show all".
- **The panel has a column of its own**, and its card moves into sight. Closing it puts an untouched board back.
- **The events can be folded** to one line; the browser remembers it.
- Below 1,000 px of width the page is a list, as before (the limit was 1,212 px).
- Moving happens outside React. The lines are drawn through the same view and stay sharp; during a movement the last drawing moves along and is renewed as often as that is cheap.

Checked with the recording and on the live accounts at 1024 × 768, 1366 × 650, 1440 × 900, 1920 × 1080 and 390 × 844: with all variants unfolded no card overlaps another and none is outside the board. With 14 strategies and 100 positions (a multiplied recording) moving runs at 89 to 164 frames a second and zooming at 161 on this PC. Not checked: a real touch screen and a touchpad.

### When something is missing

| Situation | What the page says |
| --- | --- |
| No connection | Alert with the age of the figures; simulator "unknown", exchanges "no data", positions grey |
| Simulator stopped | Alert with the time it was last seen; positions keep their last value with its age |
| Collector stopped | Alert; exchanges go dark, positions cannot be valued |
| Simulator never ran | Own screen |
| No open position | Said in the positions column |

### Checked

- **Tests**: value of a long, a short and a USDC leg; missing prices; sums without old values; today and 24 hours across midnight; events and their limits; routes; new events, pulses, search, gap, candle length, the page without a connection.
- **Live, on the main stack**: open positions, panel with the chart of a pair and of a single trade with its stop, search, a stopped simulator, a broken connection.
- **`npm run verify`**: ledger and open results recomputed without a mismatch.
- **Speed**: the server answers in about 8 ms (17 KB) once its first read is done; 40 pulses at once run at 143 frames a second on this PC.
- **Memory**: no growth. An hour on live data: 39 MB at the start, 32 MB at the end, peaks up to 66 MB; most of that hour the window was narrow, so the page showed the list, not the scene. The scene itself: 9.5 minutes with 1,840 extra pulses, between 25 and 44 MB.
- **Phone** (390 × 844) on live data: positions, level bars, panel with the chart; no sideways scrolling.
- **An hour of the stack**: no error and no HTTP 429 in any process, on average 60 of 60 checks a minute.

### Limits

- Frames per second and memory were measured on this PC only, and an hour of the scene itself was not.
- A line with more than 24 dots shows them small and without a halo; with many signals single dots can no longer be told apart.
- Events appear with the next read, not in the same millisecond.
- Hyperliquid prices in the chart are in USDC; the small difference to USDT is part of the gap shown there, but not of the result, which is converted.

## 17. Phase 4: backtest

`npm run sim:backtest` replays the stored history. `-- --data` prints only the data table, `-- --only B6,C2` limits the strategies, `-- --trades` lists every trade, `-- --from … --to …` limits the time. The database refuses every write of its connection.

### What is stored (2027-01-01, 16:25 UTC)

The December data had already been deleted from the live database by its retention. It was read from the dump made before the start, restored into a throwaway database.

| Data | Days with data | Together |
| --- | --- | --- |
| 1-minute candles | 12-09, 12-10, 12-15, 12-16, 12-31, 01-01 | 3.3 days |
| Complete snapshots (price, best bid and ask, open interest, funding) | 12-10, 12-16, 01-01 | **7.9 hours** |
| Trade flow | 12-10, 12-16, 01-01 | about 6 hours |
| Liquidation feed | 11-22, 12-10, 12-16, 01-01 | about 11 hours |
| Open interest every 5 min, three exchanges | 12-04 to 12-15, 12-26 to 12-31 | 18 days |
| Funding settlements | 11-10 to 01-01 | 53 days |

Only the complete snapshots can be replayed. What that means:

| Strategy | Needs | Possible today |
| --- | --- | --- |
| B1 | Liquidations, 5 minutes of flow without a hole, 4 h of candles afterwards | Signals are judged, no entry so far |
| B3 | z-scores on the signalling exchange: 72 h of history | No |
| B4 | 4 h of candles after each signal | No: every stretch is shorter than 4 h |
| B6 | Funding 60 min before the settlement, 2 h of candles | Yes, 4 settlement times |
| C2 | Best bid and ask every minute | Partly: most gaps live shorter than a minute |
| Hedged versions | 3 days of candles | No |

B6 is **not** computed from the 53 days of settlements: the rate that was settled is not the rate that was visible an hour earlier. Using it would be a look into the future.

### How it works

- **Same code.** The engine's scanners and its trigger recorder, the simulator's `Director` and strategies run unchanged over a market view built from each stored minute. `tools/backtest/` only supplies the past: sources that answer up to the replayed moment.
- **Decision** 30 s after the minute its data belongs to. By then that minute is stored: the code writes trade flow about 10 s after the minute and the engine reads it within 15 s. (The specification says "about a minute".)
- **Trades** are computed with `controlTrade`, the function of the controls: entry at the open of the next minute, a stop at the worst price of its minute.
- **Costs with a margin**: default fees, and for each fill half the stored spread plus 0.11 %. Of the first 69 real virtual fills 90 % cost no more than that; their median was 0.02 %.
- **Accounts**: five trades, one per coin, delays 30 s and 5 min. "No delay" cannot be told from 30 s on minute data.
- **No result** when the candles end before the planned exit, even if a stop was hit earlier. Otherwise only the early losers would be counted.
- **Random entries** of the same week, where enough candles exist.
- It never changes a parameter and never says `passed`.

B4 (eight variants) and C2 were written for this, with tests. They are marked as wave 2 and are **not** in the registry, so they do not trade.

### Does the replay tell the truth?

Compared with what the live engine and simulator did in the same minutes (2027-01-01, 13:59 to 16:25):

| | Live | Replay | Live ones found again |
| --- | ---: | ---: | ---: |
| Liquidations | 9 | 9 | 7 |
| Open Interest | 382 | 363 | 296 |
| Fair Price | 102 | 80 | 30 |

B6 at 15:00 UTC chose the same five coins and sides as the real accounts. Sum of the five trades: −$34 live and −$50 in the replay with 30 s, −$14 and −$19 with 5 min. The replay is the more pessimistic one, as intended.

### Result

**No strategy can be judged, neither rejected nor confirmed.** Per $1,000 trade after all costs, 30 s delay:

| | Trades | Independent groups | Mean | Remark |
| --- | ---: | ---: | ---: | --- |
| B6 before the settlement | 13 | 2 | −$8.76 | 4 settlement times |
| B6 after the settlement | 6 | 2 | −$10.16 | 8 more without candles to the end |
| C2 | 80 | 6 | −$0.98 | December −$2.92 (62 trades), 2027-01-01 +$5.70 (18 trades) |
| B1 | 0 | — | — | 17 opportunities, all declined by its rules |
| B3 | 0 | — | — | 124 signals, no z-score for all but one |
| B4, all four cells | 0 | — | — | 64 entries, none with 4 h of candles |
| Hedged versions | 0 | — | — | No beta yet |

Two things to watch, not to act on:

- **C2 depends on speed.** With a delay of 5 minutes almost every signal is over before the entry, and most trades end two or three minutes after it with about the costs as the loss. The gaps seem to be smaller than the costs, but minute data is too coarse to say so.
- C2's two days contradict each other. That is what six groups look like.

### Found on the way

- **The first version of the replay found no liquidation and no fair-price signal.** Coins were not connected across exchanges, because the stored universe holds only the ranking. The comparison with the live engine showed it. The replay now stops with an error in that case.
- **Trade flow has holes when this PC is busy** ([Problem-Solution.md](Problem-Solution.md), 1.6). Three of the first five B1 opportunities were lost to one missing minute.

### Limits

- One minute is the finest step: shorter gaps are missed, and "held for 5 seconds" cannot be checked.
- Scanner settings and the list of contracts are those of today; their history is not stored.
- Hyperliquid is used as information but never entered: no past USDC rate is stored.
- Speed: one replayed hour took 1 to 4 minutes, with 1,350 contracts. More once 72 h of quotes exist, because C2's baselines are then computed. It runs with low priority.

### Keeping minute data longer: 21 days since 2027-01-01

The owner chose 21 days on 2027-01-01 (`MARKET_SNAPSHOT_RETENTION_DAYS` and `TRADE_FLOW_RETENTION_DAYS` in `.env`; the default stays 7). Three days go into the warm-up of the z-scores. Sizes measured on 2027-01-01 with 1,367 contracts: snapshots 0.38 GB a day, flow 0.30 GB. The drive has 49 GB free.

| Retention of snapshots and flow | Extra disk | Usable days |
| --- | ---: | ---: |
| 7 days (default) | — | 4 |
| 14 days | about 5 GB | 11 |
| **21 days (in use)** | about 10 GB | 18 |
| 35 days, like candles | about 19 GB | 32 |

## 18. Phase 5: spot prices and A1

### Spot data

| Part | How |
| --- | --- |
| Exchanges | Bybit, Binance, OKX |
| Pairs | USDT pairs of coins whose perpetual is tracked on the same exchange: 134, 137 and 116 on 2027-01-01. Tokenised stocks, commodities and Bybit's "adventure" pairs (double fee) are left out |
| Matching | An exchange names a coin alike on both markets, so its base code decides, multiplier removed (`1000PEPEUSDT` ↔ `PEPEUSDT`) |
| Live values | Last, best bid and ask with sizes, 24 h turnover. WebSocket: Bybit `tickers` + `orderbook.1`, OKX `tickers`, Binance `@ticker` |
| Order books | On demand, 50 levels, through the simulator's guarded fetcher. New allowed address: `api.binance.com/api/v3/depth` |
| Candles | One-minute, table `spot_candles_1m`, kept `CANDLE_RETENTION_DAYS`; about 0.1 GB a day, 3.3 GB at 35 days |
| Code | `packages/connectors/src/<exchange>/spot.ts`, `apps/collector/src/spot.ts`, `packages/bus/src/spot.ts`; fixtures with `npm run record -- bybit-spot` |
| Switch | `SPOT_ENABLED` (default true) |

**Apart from the perpetuals.** Bybit and Binance use one symbol for both markets, so a mix-up would look like valid data. Spot has its own Redis keys, collector state, candle table, keys in the simulator and a `market` column in `sim_legs`. Strategies that go through the perpetuals of a coin never see a spot price. The two meet in one place, the basis.

What differs between the markets [L]:

- **OKX**: for spot, sizes are coins, `volCcy24h` is the turnover in USDT and a candle's `vol` is the coin volume. For swaps the same fields are contracts and coins.
- **Bybit**: the spot `tickers` stream has no bid and ask.
- **Binance**: another host with its own weight limit (6,000 a minute) and its own bans (`mip:pause:binance-spot`). A spot order book carries no time.

### A1 as built

- **Look** every 30 s at all pairs with fresh prices on both markets. Positive funding only.
- **Expected net** = funding over the better of 3 or 9 settlements − four fees − both spreads. The arithmetic of the Carry bot with a long leg that pays nothing: the next settlement counts in full, later ones by how often the sign held in the last nine.
- **At the best prices first**, then with both real order books for $1,000. At least 0.1 % is needed both times.
- **Exit**: two settlements in a row against it; outlook negative after a settlement (as in A2); closing now would keep 80 % of the expected profit; 14 days.

Definitions the prompt left open:

| Topic | Definition |
| --- | --- |
| One opportunity | One coin in one settlement period, at the first moment the condition holds, not in the first 2 minutes after a settlement. Several exchanges: the best expected net |
| Books too expensive | Recorded as declined, looked at again after 10 minutes |
| Spot leg | Paid in full, 1x, no liquidation, no funding. The prompt says 2x per leg, but 2x spot would be a loan whose interest is unknown. No effect on the result; five trades need $7,500 of margin |
| "Forecast for the remaining time" | As in A2: the sign of the live rate decides. So this rule usually acts before "two settlements in a row" |
| Spot fee | `SIM_SPOT_TAKER_FEES`, else the published 0.1 % (then `feesAssumed`). Perpetual tiers are never used for spot |
| Coin for the fee | A real spot purchase pays its fee in the coin bought. Here it is charged in USD, as everywhere |
| Basis above 5 % | No entry: as in the Carry bot, more is a broken price or another coin |
| Control | Spot–perp carry on BTC and ETH on the same exchange at the same time. Their spot spread (about 0.001 %) is not stored and counted as zero, which favours the control |

A1 is the twelfth variant in the registry. The versions of the other eleven did not change.

### What to expect from A1

**Rare entries.** On 2027-01-01 no coin qualified: the best was 0.22 % below zero after costs. Most coins paid 0.01 % per 8 h, and four fees alone are 0.30 to 0.31 %.

A rough look at the stored settlements from 2026-11-18 to 2027-01-01, with the settled rate in place of the live one and 0.05 % for the spreads:

| | |
| --- | --- |
| Settlements at which a coin would have qualified | 78, on 14 coins; 1 to 4 coins on a day, none on many days |
| Expected net, mean | +0.42 % |
| Net if held for nine settlements, mean | **−0.09 %** |
| Positive after costs | 31 of 78 |

High funding faded faster than the sign rule assumes. This is no backtest: no prices, no early exit, overlapping cases. It changes no parameter, but A1 starts from a poor prior.

### Checked

- **Tests**: 1,036 in total. New: recorded payloads of all three exchanges, filters, empty sides of a book, batches, matching, stale spot data, every entry and exit rule of A1, the spot leg in the broker (fee, margin, liquidation, funding, gap), the address list, routes.
- **Live connectors**: every field on all three exchanges, and again after a cut connection.
- **Live, throwaway database**: spot–perp trades at real order books on all three exchanges; A1's whole path from the look to the ledger, with an assumed funding of 0.1 %; a pause of 100 s replayed from the spot candles. No mismatch.
- **Main stack**: 387 pairs fresh, no missing minute in the stored spot candles, no HTTP 429 in the first 25 minutes; three requests timed out or broke off and were retried. Each of the three collector restarts cost one or two minutes of trade flow. Ledger and open results recomputed: 0 mismatches.
- **Browser** at 1440 × 900, 1920 × 1080 and 390 × 844: A1's card, a position with a spot leg, both charts, the trade page.

### Not checked

- **A real A1 entry, its funding and its exit**: nothing qualified yet.
- The weekly control of A1, a ban of Binance spot, and days of running.

### Found on the way

- **The sixth strategy card covered the event feed** on a 900 px high screen. The scene became a board (§16).
- **OKX candles after a long outage**: OKX returns at most 300 per request, and the refill stopped after 1,200 of 1,440 minutes. Fixed; it concerned the perpetuals as well.
- **The clock of this PC is 1.6 s ahead** ([Problem-Solution.md](Problem-Solution.md), 1.7).
