# Stage 7 — Improvements: noise, measurement, accuracy, new data

Stage 7 follows the implementation prompt of 2026-12-09 ("Market Terminal — Implementation Prompt"). Its goals: cut signal noise, measure whether signals work, make the five bots find real inefficiencies, and add free data sources and bots. Work goes phase by phase (0 → 4); this file has one section per phase.

Owner answers that shape the work (2026-12-09): the live system runs only on the development PC for now (no server yet), so Phase 1 starts without waiting for the 24 h server soak; the default position size becomes $1,000; Claude does not commit (the owner commits). Git: one branch `stage-7` for all phases (owner, 2026-12-10), replacing the prompt's per-phase branches.

Evidence tags as elsewhere: [L] live, [D] documented, [O] observed but undocumented, [?] unverified.

## Phase 0 — Foundation

Committed by the owner as `58b3a2f` (now on `stage-7`).

### Already in place before Stage 7 (not redone)

| Prompt item | State |
| --- | --- |
| 3.1–3.3 liquidations (Bybit, Binance, Gate) | Done in Stage 6+ for Bybit, Binance, Bitget and Gate ([liquidations.md](liquidations.md)). Gate uses `futures.public_liquidates` (single events), which is better than the interval sums of `futures.contract_stats` the prompt proposed. |
| 0.4 latency (part) | The collector already tracked a smoothed exchange-to-receive delay per exchange; now replaced by a rolling median and p95. |
| 0.6 Gate decimal sizes (REST, WS header) | The header was already sent on REST and on the WebSocket handshake; Phase 0 adds the proof. |

### 0.4 Per-exchange latency (median and p95)

- For every WebSocket message that carries an exchange event time, the collector records `receiveTime − exchangeTime` per exchange in a ring buffer: at most one sample per 50 ms per exchange, kept 60 s (`LatencyWindow` in `apps/collector/src/market-state.ts`). Recording is O(1) on the hot path; quantiles are computed once a second when health is published.
- `ExchangeDataHealth` (in `mip:health:exchanges`) now has `latencyMs` = rolling **median**, `latencyP95Ms`, `latencySamples`. The old smoothed average is gone.
- Formula: `quantile(values, q)` in `@mip/analytics` (linear interpolation between closest ranks; q = 0.5 is the median).
- Dashboard: the **Delay** column in Exchange connections shows `median / p95 ms`; the tooltip gives the sample count.
- The figure includes the local clock offset (see 0.2). Between exchanges the offset is the same, so differences between exchanges (e.g. MEXC's lag) are real.
- Live on the dev PC, 2026-12-09, ~3 min after the restart (ms, median / p95): Bybit 66 / 90, Binance 70 / 1,474, MEXC **1,780 / 3,222**, Hyperliquid 293 / 8,799, Bitget 65 / 198, BingX 48 / 160, Gate 69 / 181. MEXC's lag from Stage 3 is visible. The long tails of Hyperliquid and Binance come from messages whose event time is not the push time (Hyperliquid `trades` carry the trade time, including the recent-trades snapshot after (re)subscribing; Binance mixes several streams). Phase 2's latency-aware spread check should therefore use the book/BBO streams' delay, not the mixed figure.

### 0.2 Clock offset to Bybit

- The collector calls Bybit `GET /v5/market/time` [D] once a minute (one light public request through the shared `bybit/rest` limiter, low priority, no retry, skipped while Bybit REST is paused; the first probe runs after persisted bans are applied).
- Offset = server time − midpoint of the local send and receive times (NTP-style); accurate to ± RTT / 2. Of the last five samples (≤ 10 min old) the one with the shortest round trip is used. Formulas: `clockOffset`, `bestClockOffset` in `@mip/analytics`. Parser: `parseBybitServerTime` (`packages/connectors/src/clock/`, recorded fixture) reads `result.timeMicro` (µs fits a double exactly; `timeNano` does not).
- Health: Bybit's row in `mip:health:exchanges` carries `clock` (`ClockOffsetHealth`: offset, RTT, measured at, last error). The dashboard shows "Clock: this server is N ms behind/ahead of Bybit (± …)" under the exchange table, amber above 50 ms.
- Live on the dev PC (WARP): offset +38 ms ± 79 ms (local clock behind Bybit) a few minutes after start; the first sample read +88 ms ± 132 ms. The round trip through WARP limits the precision; on the server it will be much tighter.
- Server setup: chrony instructions added to [deployment-proxmox.md](deployment-proxmox.md) §3. **Not done:** enabling chrony on the server (there is no server yet). The dev PC is known to be about 250 ms behind; the dashboard will show it.

### 0.5 Open-interest units: BingX and Bitget

Checked on 2026-12-09 against live data. Both exchanges' doc pages are JavaScript-only and could not be read by the fetch tool, so the findings rest on data.

**Bitget `holdingAmount` counts both sides [L] → now halved.**

1. *OI change vs traded volume.* One-sided OI can change by at most the volume traded in the same window (each lot opened adds one lot to each side). Using the stored minute snapshots (~60 min, ~90 symbols) and each exchange's 1-minute candles over an enclosing window:

   | Series | windows | p99 of \|ΔOI\| / volume | max | windows > 1 |
   | --- | ---: | ---: | ---: | ---: |
   | Bybit `singleOpenInterest` (one side, documented) 1 min | 5,369 | 0.47 | 54 (one stale outlier) | 1 |
   | Bybit × 2 (simulated two-sided) 1 min | 5,369 | 0.94 | — | 44 |
   | Bitget `holdingAmount` 1 min | 5,221 | 1.57 | **2.000** | 165 |
   | Bitget `holdingAmount` 5 min | 4,857 | 1.72 | **2.000** | 337 |

   Bitget's ratio tops out at exactly 2.0 on many symbols (GRT, BSV, CRO, DASH …): the ceiling of a figure that counts both sides.
2. *OI / turnover.* BTC: Bitget 37,866 BTC OI on 65,820 BTC 24 h volume; Bybit 35,759 (one side) on 124,113. Bitget's ratio is twice Bybit's; halved, they match.
3. *Size.* BTC OI as reported: Bybit 35.8 k (one side), Gate 35.5 k, OKX 32.4 k, Bitget 37.9 k. ETH: Bitget 1.9 × Bybit. Compatible with two sides for a venue with about half Bybit's volume.

Change: `parseTicker` stores `holdingAmount / 2` (`packages/connectors/src/bitget/parse.ts`); migration `20261209160143_bitget_oi_one_side` halves the stored Bitget `openInterest` in `market_snapshots`, so OI windows spanning the change do not show a false −50 %. **Deploy order:** stop the collector, apply migrations, start the new collector (rows the old collector writes after the migration would keep the old scale). Percentage OI changes were never affected; absolute Bitget OI (home page sums, liquidation estimate, the OI scanner's `minOiUsd` filter) was 2× too high before.

**BingX `openInterest` is USDT notional [L]; one side vs both sides still unknown [?].**

- *Price test.* If the value were coins, dividing it by mark (as the connector does) would make the ratio of BingX to Bybit OI notional fall as 1 / price. Across 84 assets spanning ten orders of magnitude of price, the regression slope of log(ratio) on log(price) is 0.03 (r = 0.10); for comparison Binance 0.00, MEXC 0.00, Bitget 0.01. Coins would give −1. So: USDT notional ÷ mark is right.
- *Sides.* The volume test cannot decide it: BingX's OI endpoint changes in steps (e.g. +30 % within one minute on ETHFI, ICP, ATOM and BCH at the same time), and its v3 candle `volume` is not base units for small coins (ETHFI ≈ 100 per minute vs ≈ 15,000 implied by the 24 h ticker), so there is no reliable volume to compare with. BingX stays `derived`, and its absolute OI is **not added to other exchanges' OI**: `OI_SIDES_UNCONFIRMED = ['bingx']` (`@mip/core`); `perpAggregate` leaves such legs out of the summed OI and its change and lists them in `oiExcludedKeys`; the home page tooltip names them.
- Side finding: the terminal's note about BingX candle volume is corrected (it matched base units only for BTC).

### 0.6 Gate decimal sizes on the WebSocket

- `tools/record-gate-decimal.mjs` opens two sockets to the same five `enable_decimal` contracts (ETH, SOL, XRP, PEPE, TRX), one with the `X-Gate-Size-Decimal: 1` handshake header and one without, and records 40 s of `futures.book_ticker`, `futures.trades` and `futures.tickers` → `packages/connectors/src/gate/fixtures/ws-decimal.json`.
- Recorded 2026-12-09 [L]: with the header 4,122 of 4,169 book messages and 495 of 875 trade messages carried fractional sizes; without it, 0 of 4,139 and 0 of 874.
- Tests (`gate.test.ts`): rounding without the header; fractional book and trade sizes parsed unrounded (× `quanto_multiplier`); the connector's WebSocket handshake carries the header (the test WebSocket server now records handshake headers).

### 0.7 Signal history audit

- New column `signals.reopens` (migration `20261209161000_signal_reopens`): incremented each time a signal reappears inside its cooldown and is reopened on the same row and message. Before this, reopens left no trace in the table.
- `npm run audit:signals -- --days 7` (read-only, `tools/signal-audit.ts`): per scanner new signals, the same per 24 h of *recording* time (minutes with market snapshots, because the PC sleeps), reopens, edits, median lifetime, short-lived signals (< 5 min, flapping), signals that repeat an asset the same scanner signalled < 60 min before, assets, Telegram sent.
- Result on the dev PC, 2026-12-09 (only 1.8 h of recording in the last 7 days, so the rates are rough):

  | Scanner | New | per 24 h recorded | Edits | Median lifetime | Short-lived | Same asset again < 60 min | Assets |
  | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
  | fair-price | 2 | 26 | 0 | 33 min | 1 | 1 | 1 |
  | funding | 67 | 885 | 8 | 24 min | 0 | 34 | 28 |
  | open-interest | 39 | 515 | 15 | 22 min | 0 | 11 | 26 |
  | spread | 2 | 26 | 3 | 63 h | 1 | 0 | 2 |
  | twap | 39 | 515 | 45 | 48 min | 0 | 31 | 7 |

  Reading for Phase 1: the volume comes from **new signals**, many of them **the same asset again** (Funding: one signal per exchange of the same coin; TWAP: 39 signals on 7 assets; OI: several windows and exchanges per coin). Signals are not short-lived, so flapping around a threshold is not the main source; per-asset cooldown, importance with a daily budget and the hourly digest address what was seen. Hysteresis is still added as planned.

### Deployment and live check (dev PC, 2026-12-09)

- Collector stopped, `npm run db:deploy` (both migrations applied), then `docker compose --profile app up -d --build collector engine api web`.
- All seven exchanges `ok` within a few minutes. MEXC's sockets got HTTP 403 on the first 6 connection attempts after the restart, then opened by themselves (WARP; host reachable from the container). Latency and clock values above read from `mip:health:exchanges`.
- **Not checked in the browser:** the Delay column and the clock line on the dashboard (logging in needs the dashboard password, which is not used by Claude). They are covered by typecheck; the data behind them was read from Redis.

### Not done in Phase 0 and why

| Item | Reason |
| --- | --- |
| 0.1 24 h server soak | No server yet (owner: the system runs only on the PC). `npm run soak -- --minutes 1440` on the server when it exists. |
| 0.2 chrony on the server | Same; instructions are in the Proxmox guide, and the dashboard shows the offset. |
| 0.3 Telegram live check | Telegram already works on the PC (five bots, Stage 6); the fair-price topic got its first messages on 2026-12-09 (2 signals). Re-check on the server. |
| BingX OI sides | No reliable volume to test against; stays `derived` and out of cross-exchange sums. |

## Phase 1 — Noise reduction and outcome tracking

Part A (noise controls, committed by the owner as `5dcd92f`) and B (outcome tracking) are below; data backfill (1C) follows.

### 1A Noise controls

All controls are per-scanner settings (common to every scanner, `CommonSettings` in `packages/core/src/scanner-settings.ts`), editable in the dashboard; existing stored settings get the defaults automatically.

| Setting | Default | What it does |
| --- | --- | --- |
| `resolveRatio` | 0.5 | **Hysteresis.** Each scanner reports a *strength* = figure ÷ open threshold. A finding with strength ≥ 1 can open a signal; between `resolveRatio` and 1 it only keeps an open signal alive (it never opens, reopens or confirms one). Below `resolveRatio` the finding is absent and the signal resolves after `resolveAfterSec`. |
| `cooldownScope` | `asset` | **One signal per coin and direction.** `asset` merges all findings for a coin and direction (OI windows, exchanges, funding legs) into one signal; the strongest is the headline and the others are listed under "Also". `asset+exchange` keeps exchanges apart; `signal` is the behaviour before Stage 7. |
| `highStrength` | 2 | Strength at or above this makes a signal **high importance**. |
| `highMinExchanges` | 3 | Merged findings from this many exchanges make a signal high importance (0 = off). |
| `normalDelivery` | `digest` | How **normal** signals reach Telegram: `digest`, `message` (own message without sound, within the budget) or `none` (dashboard only). |
| `digestIntervalMinutes` | 60 | Digest period, aligned to the clock (60 = on the hour). One silent message lists the normal signals opened in the period. 0 = no digest. |
| `maxSignalsPerDay` | 20 | Rolling 24 h budget of **own messages** per bot. Beyond it normal signals go to the digest; high-importance signals are always sent. 0 = no limit. |

Rules:

- **High importance** = an own Telegram message with notification sound. Importance never drops. A normal signal that becomes high while open (strength, exchanges, or Funding near settlement) gets a **new** message with sound, because an edit notifies nobody; later edits go to that message.
- Cross-exchange findings (Spread, Funding arbitrage) have no single exchange; the scanner reports one best pair per coin. Under `asset` and `asset+exchange` scope they are one signal per coin (`asset:<coin>:pair`): when the best venue pair changes, the signal continues with the new pair instead of opening a new one.
- A signal that already has a message announced with sound is never announced again: if it becomes high importance, its message is edited. Restored signals that have a message count as announced (before Stage 7 every message had sound).
- Signals listed in a digest have no message of their own, so they are never edited (telegram state `digested`). Their state before the digest is `digest`; after a restart those are listed in the next digest. The budget is rebuilt from the database (signals with a Telegram message in the last 24 h).
- **Restart after the scope change:** open signals with pre-Stage-7 keys (`bybit:BTCUSDT:LONG`) are adopted into their scope key (`asset:BTC:LONG`) instead of resolving and being announced again. When several map to one key the oldest is kept and the others resolve normally. The same happens when the scope setting is changed live.
- The status line of each scanner (`ScannerStatusDto`) has `budget {used, limit, hit}` and `digest {pending, nextAt, lastSentAt}`; the dashboard window shows "Sent 24h" as `used/limit +pending`, amber when the budget is reached, plus a warning line.
- The signal table has an importance column (⚡ high with the reason as tooltip); the details show importance, reopen count and the merged findings. Messages show the merged findings ("Also …") and "⚡ High importance: reason" above the status line.

Strength per scanner:

| Scanner | Strength | Scanner-specific |
| --- | --- | --- |
| Fair Price | min(|deviation| ÷ `minDeviationPct`, executable edge ÷ `minExecutableEdgePct` when `requireExecutable`) | — |
| Open Interest | best window's change ÷ that window's threshold | windows of one coin are merged by the asset scope |
| Funding | |24 h rate| ÷ `extreme24hPct`; arbitrage: difference ÷ `minDifference24hPct` | **`preSettlementMinutes` (30):** an extreme rate (strength ≥ 1) within this time of the next settlement is high importance ("settles in 25m on Bybit") |
| Spread | min(gross ÷ `minGrossSpreadPct`, net ÷ `minNetSpreadPct` when positive) | `positionUsd` default now **$1,000** (owner decision) |
| TWAP | executed notional ÷ threshold | heuristic patterns: threshold = max(`minNotionalUsd`, **`minNotionalPctOfTurnover` 0.05 %** of 24 h turnover), `minConfidence` default **0.75**; exchange-confirmed Hyperliquid TWAPs need only the absolute floor |

Database: migration `20261209180000_signal_importance` adds `importance`, `importanceReason` and `related` (JSON) to `signals`. Telegram: `disable_notification` for normal messages and digests; digests use the same per-bot pacing as every message.

Tests: `signals.test.ts` (flapping ±10 % around the threshold for an hour gives one signal; hold-only never opens; asset / asset+exchange / signal scopes; importance by strength and by exchanges; hourly digest on the hour, silent, never edited; budget with high signals still sent; escalation with a new loud message; restart with pending digest and budget; restart adopting old keys), `notifier.test.ts` (silent flag, pacing), scanner tests for strength, the TWAP turnover threshold and Funding near settlement.

### 1A deployment and live check (dev PC, 2026-12-09)

- `npm run db:deploy` (migration `20261209180000_signal_importance`), then `docker compose --profile app up -d --build engine api web`. The engine restored 168 open and cooling signals; old per-exchange keys were adopted into coin keys (Funding went from 30 open signals to 21 within 10 minutes as duplicates resolved).
- **Incident at the first deploy (16:34 UTC):** 7 signals that had already been announced before Stage 7 were classified high importance on their first update and got a **second** message. Fixed within minutes (an announced signal is edited instead, see the rules above; test "restart: an already announced signal that is now high is edited") and redeployed at 16:38 and 16:55. After that, escalations of restored signals edited their messages and the budget counters did not move.
- Baseline before the change: 148 own Telegram messages in 6 h (Funding 64, OI 41, TWAP 39, Fair Price 3, Spread 1), about 6 per 15 minutes.
- 16:38–17:03 UTC after the fix: **1** own message (TWAP ZEC, normal at 16:56, escalated to high at 2.1× at 17:02) and **4 silent digests** at 17:00 (OI, Funding, Spread, TWAP; 6 entries, 4 of them queued before the 16:55 restart and restored). All other new or returning findings continued existing signals (8 reopened, pair changes merged).
- The 24 h budget was rebuilt from the database: OI, Funding and TWAP had already sent 41, 65 and 40 messages in the last 24 h, so until those roll off, only high-importance signals get their own message there.
- **Not checked in the browser:** the settings labels, the importance column, the "Sent 24h" metric and the merged findings in the details (logging in needs the dashboard password, which Claude does not use). They are covered by typecheck; the data behind them was read from Redis (`mip:scanners`) and Postgres.
- A day of live data is needed to judge the new volume properly; `npm run audit:signals -- --days 1` tomorrow gives the comparison.

### 1B Outcome tracking and Performance

Branch: all Stage 7 work is on the single branch `stage-7` from 2026-12-10 (owner decision; the per-phase branches were folded into it).

**What is recorded** (engine, `apps/engine/src/outcomes.ts`; migration `20261210090000_signal_outcomes`):

- When a signal opens, the engine takes the **entry** from the first fresh observation of its instrument(s), normally on the next tick (≤ 1 s). If there is no fresh price within 30 s, the signal is not tracked and every horizon row says why.
- `signal_outcomes`: one row per signal and horizon: +1m, +5m, +15m, +1h, +4h, +24h, and **funding** (1 minute after the next settlement known at opening). Each row holds last, mark, funding rate, OI (base units), the scanner's key figure, the move in the signal's direction, and MFE / MAE up to the horizon.
- **No guessing:** a horizon is observed only with fresh data within a grace period (10 % of the horizon, 10 s to 5 min). Otherwise the row is `missing` with the reason (`no fresh data from mexc`, `engine was not running at the horizon`, …). A value seen after the grace period is never used for an earlier horizon.
- **Restarts:** tracking state (entry, running MFE / MAE, written at most every 2 minutes) lives in `signals.outcome`. Pending rows are reloaded at start-up. A sampling gap over 1 minute sets `pathComplete = false`, because the excursions may have missed an extreme.
- `signals.strength` stores the strength at opening for grouping by threshold.
- Retention: both new tables are deleted with their signal (`ON DELETE CASCADE`, `SIGNAL_RETENTION_DAYS`).

**Direction for the hit rate** (also shown in the window):

| Scanner | Measured on | "In the signal's direction" |
| --- | --- | --- |
| Fair Price | last of the instrument | LONG up, SHORT down |
| Open Interest | last of the instrument | price continues in the direction it moved during the OI change (trend-continuation reading; OI has no price direction of its own; no direction when price did not move) |
| Funding, extreme | last of the instrument | in favour of the side that receives funding (short when funding is positive) |
| Funding, arbitrage | both legs | long-leg return − short-leg return > 0 |
| Spread | both legs | long leg (cheaper venue) gains against the short leg (dearer venue), before fees |
| TWAP | last of the instrument | BUY up, SELL down |

Key figure at each horizon: Fair Price the deviation of last from mark; OI the change since opening; Funding the 24 h rate (arbitrage: short − long); Spread the gross spread between the two venues; TWAP none.

**Paper P&L for Spread** (`apps/engine/src/paper.ts`, table `paper_trades`):

- Entry is the signal's own execution at opening: order-book VWAP for `positionUsd`, or top of book when the book was missing (noted).
- Exit happens when the signal resolves or after **`paperMaxHoldingHours`** (new Spread setting, default 24). The long leg is sold into the bids and the short leg bought back from the asks, at VWAP through the shared `DepthFetcher`. It fails fast during a ban, with top of book as the fallback (noted). With no usable price for 15 minutes the trade is `failed` with no result.
- Fees: the configured taker rate on all four fills. Funding: settlements inferred from stored per-minute snapshots between entry and exit, per leg in asset units (`mark ÷ multiplier`). The live rate is assumed to be the rate settled ([O], until 1.13 stores exchange settlement history). Snapshot gaps over 10 minutes are noted.
- Any note other than the standard funding note makes the result **preliminary** in the statistics. Analytical record only; no order code.

**API:** `GET /api/performance?scanner=&from=&to=&groupBy=none|exchange|asset|threshold&exchange=&asset=`.

- Defaults to 7 days; at most 90 days per request.
- Per horizon it returns recorded / missing (with the most common reason) / pending counts, hit rate, mean and median move, median MFE / MAE and the median key figure. Per group it returns signals, tracked, resolved and the median lifetime ("time until the edge disappears" = opening to resolution).
- For Spread it adds paper statistics: trades, win rate, net total, mean and median net %, fees, funding, preliminary count.
- Grouping by exchange uses the signal's venue; pairs are grouped as "long/short".

**Dashboard:** new **Performance** tab (`#/performance/<scanner>`). It has scanner tabs, a period selector (24h / 7d / 30d / 90d), grouping, exchange and asset filters, the horizon table, paper-trade figures for Spread and a group table. Every number comes from the API.

Tests:

- `outcomes.test.ts` in analytics covers moves, pair moves, excursions, inferred settlements, leg funding with multipliers, the paper round trip and the statistics.
- `outcomes.test.ts` in the engine covers:
  - subjects per scanner
  - horizon recording with MFE / MAE
  - the grace period, and the reason when data is stale
  - signals that are not tracked
  - restart with missed horizons and an incomplete path
  - pair moves and the gross spread
  - paper trades: VWAP exit with funding, max hold with top-of-book fallback, give-up, restore
- `performance.test.ts` (aggregation, grouping, filters, paper statistics), `server.test.ts` (validation and clamping), `signals.test.ts` (`onOpened` fires once per new signal, not on reopen).

### 1B deployment and live check (dev PC, 2026-12-09)

- `npm run db:deploy` (migration `20261210090000_signal_outcomes`), then `docker compose --profile app up -d --build engine api web` at 17:25 UTC. No engine warnings or errors in the first 15 minutes.
- By 17:40 UTC: 6 signals tracked (5 OI, 1 TWAP), each with an entry, running MFE / MAE and its funding horizon scheduled. All 1m and 5m horizons were recorded with fresh values, with no `missing` rows.
- The API's aggregation (`createPerformanceSource`, run read-only against the live database) matched direct SQL averages: OI 1m mean move −0.147 % over 5 signals. Signals opened before the deploy count as untracked (OI over 24 h: 52 signals, 5 tracked).
- No Spread signal opened during the check, so **paper trading is not yet seen live**; it is covered by tests.
- **Not checked in the browser:** the Performance tab (logging in needs the dashboard password, which Claude does not use). It typechecks and shows only API values.
