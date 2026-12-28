# Stage 7 — Improvements: noise, measurement, accuracy, new data

Stage 7 follows the implementation prompt of 2026-12-09 ("Market Terminal — Implementation Prompt"). Its goals: cut signal noise, measure whether signals work, make the five bots find real inefficiencies, and add free data sources and bots. Work goes phase by phase (0 → 4); this file has one section per phase.

Owner answers that shape the work (2026-12-09): the live system runs only on the development PC for now (no server yet), so Phase 1 starts without waiting for the 24 h server soak; the default position size becomes $1,000; Claude does not commit (the owner commits). Git: one branch for all phases (owner, 2026-12-10), replacing the prompt's per-phase branches; it is `stage-7/main` (local and on origin).

Evidence tags as elsewhere: [L] live, [D] documented, [O] observed but undocumented, [?] unverified.

## Phase 0 — Foundation

Committed by the owner as `58b3a2f` (now on `stage-7/main`).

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

Branch: all Stage 7 work is on the single branch `stage-7/main` from 2026-12-10 (owner decision; the per-phase branches were folded into it). Committed by the owner as `2158a84`.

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

### 1C History and storage

All of 1C runs in the collector (it owns the exchange connections, the rate limiters and the tables it writes). Code: `packages/connectors/src/history/` (endpoints and parsers), `apps/collector/src/history/` (jobs). Migration `20261210100000_history_storage`. History requests go one at a time per exchange through a pacer (`pacer.ts`: Binance 0.7 s, Hyperliquid 2.5 s, MEXC 0.3 s, others 0.2 s between tasks) at low priority on the shared limiters. They fail fast during a ban, so the live connectors keep their budget.

**1.12 Open-interest backfill on start.**

- **What it does:** for every tracked instrument on Bybit, Binance and Gate, the collector loads the last `OI_BACKFILL_HOURS` (default 168 = 7 days since Phase 2A; 24 before) of the exchange's 5-minute OI history into `market_snapshots`, with the mark price at each point.
- **Gaps only:** where the collector already stored a minute, only a NULL `openInterest` / `mark` is filled; live values are never overwritten. The last 2 minutes are skipped, because they belong to the snapshot writer.
- **Engine reload:** when an exchange is done, the collector publishes `mip:events:history` (`CHANNELS.historyBackfilled`), and the engine re-reads that exchange's 9 h window (`SnapshotHistory.reloadExchange`).
- **Endpoints and units [D], verified [L] 2026-12-09:**
  - Bybit `/v5/market/open-interest`: `singleOpenInterest` (one side; `openInterest` counts both sides, as on the ticker); mark price from `/v5/market/mark-price-kline` (open of the 5-minute candle).
  - Binance `/futures/data/openInterestHist`: `sumOpenInterest` (one side, same as `/fapi/v1/openInterest`); last 30 days only; mark price from `/fapi/v1/markPriceKlines`.
  - Gate `/futures/usdt/contract_stats`: `open_interest` counts both sides in contracts (same as the ticker's `total_size`), so ÷ 2 × `quanto_multiplier`; `mark_price` is in the row.
- **Live check:** backfilled points next to the collector's own rows one minute later have a median OI ratio of 1.0003 (Binance), 1.0000 (Bybit) and 1.0000 (Gate), and a mark ratio within 0.1 % (60–188 pairs per exchange).
- **Coverage is per exchange now:** the OI scanner reports "warming up" from each exchange's own history, and its warning names the exchanges whose history is shorter than 4 h. MEXC, Hyperliquid, Bitget and BingX have no documented OI history endpoint and still warm up from own snapshots.
- **Price change in the OI windows:** a backfilled point carries the exchange's mark price, so the price change during the window (and the OI scenario) is available for backfilled windows too.

**1.13 Funding settlements** (`funding_settlements`: exchange, symbol, settlement time, rate, and the mark where the exchange reports one).

- **Endpoints [D]:**
  - Bybit `/v5/market/funding/history`
  - Binance `/fapi/v1/fundingRate` (shares 500 requests / 5 min / IP with `fundingInfo`; paced)
  - MEXC `/api/v1/contract/funding_rate/history`
  - Hyperliquid `fundingHistory` (hourly)
  - Bitget `/api/v2/mix/market/history-fund-rate`
  - BingX `/openApi/swap/v2/quote/fundingRate`
  - Gate `/futures/usdt/funding_rate`
- **Timestamps:** settlement times are rounded to the second (Binance and Hyperliquid add a few milliseconds).
- **Schedule:**
  - An instrument with nothing stored gets `FUNDING_HISTORY_DAYS` (default 30) at once.
  - After that, every 5 minutes each instrument is checked. A request goes out when a settlement is due since the newest stored one (live funding interval + 2 minutes), and at most every 30 minutes while the exchange has not published it yet.
  - Steady state is one request per instrument per funding interval (≈ 300 requests per 8 h for the seven exchanges, plus Hyperliquid hourly).
- **Retention:** `FUNDING_SETTLEMENT_RETENTION_DAYS`, default 0 = keep forever (a few thousand rows a day).
- **Paper trades use them:** Spread paper P&L now uses the settled rates. A settlement the history does not hold yet (the collector fetches it a few minutes after it happens) is still inferred from snapshots, and the trade's note says how many were inferred. The mark comes from the exchange (Binance, BingX) or from the snapshot just before the settlement. Pure function `mergeSettlements` in `@mip/analytics`.
- **Is the live rate the estimate for the next settlement?** (Stage 3 open question; `npm run check:funding`, read-only) [L], 2026-12-09:
  - For each settlement, the check compares the last snapshot in the 5 minutes before it, whose next funding time is that settlement, with the settled rate. The table is below.
  - **Answer:** yes, the live rate is the running estimate for the upcoming settlement. The sign agrees 98–100 % of the time. But the settled value moves again in the last minute on most exchanges, typically a few percent of the rate (one Gate contract differed by 28 %). It is equal on Bitget and usually on BingX.
  - **Consequences:**
    - Inferring settlements from snapshots is approximately right but not exact, which is why paper trades now prefer the exchange history.
    - The Funding scanner's "settles in X" figures stay an estimate.
  - Sample so far: one 8 h settlement per instrument (16:00 UTC, the only one with snapshots on both sides) and six hours of Hyperliquid. Re-run after a few days for a larger sample.

| Exchange | Pairs | Live = settled | Same sign | Median \|live − settled\| |
| --- | ---: | ---: | ---: | ---: |
| Bybit | 92 | 30 % | 100 % | 0.00006 % |
| Binance | 87 | 21 % | 99 % | 0.00009 % |
| MEXC | 86 | 66 % | 100 % | 0.00000 % |
| Hyperliquid | 144 | 24 % | 100 % | 0.00001 % |
| Bitget | 91 | 100 % | 100 % | 0 |
| BingX | 87 | 91 % | 100 % | 0.00000 % |
| Gate | 95 | 26 % | 98 % | 0.00016 % |

**1.14 One-minute candles** (`candles_1m`).

- **Source: the exchanges' own candles (existing `KlineFetcher`), not candles built from the trade stream.** The stream drops trades below `TRADES_MIN_NOTIONAL_USD` (500 by default) and has gaps while a socket reconnects, so its OHLCV would be wrong. REST candles are complete and refill any gap after a restart.
- **Schedule:** every `CANDLE_SYNC_MINUTES` (default 5), one request per instrument fetches the closed candles since the newest stored one (a candle counts as closed 10 s after its minute ends). A new instrument, or one after a long gap, gets up to `CANDLE_BACKFILL_HOURS` (default 24; up to 500 candles per request).
- **Request budget:** about 640 requests per 5 minutes for all seven exchanges, roughly 18 a minute per exchange; Hyperliquid is paced to stay well inside its weight limit.
- **Units:** prices per contract base unit, like the snapshots; volume in base units (MEXC and Gate contracts converted); turnover in the quote currency.
- **Missing values:**
  - BingX volume is stored as **NULL**: its candle volume unit is undocumented and is not base units for every symbol ([O], docs/terminal.md).
  - Hyperliquid and BingX send no turnover, so it is NULL.

**1.15 Retention and downsampling.**

- **Daily partitions:**
  - `market_snapshots` (rebuilt as a partitioned table by the migration, rows copied) and `candles_1m` are partitioned by UTC day.
  - Partitions live in the schema `partitions`, which Prisma does not inspect, so creating and dropping them is not schema drift. Checked: `prisma migrate diff` and `migrate dev` both see no change.
  - A DEFAULT partition catches rows outside the created days.
  - The collector (`partitions.ts`) runs hourly and at start, before anything is written. It creates the partitions for every retained day up to 2 days ahead, and drops a day's partition once the whole day is older than the retention, so up to one extra day is kept.
  - This replaces the hourly `DELETE` of old snapshots.
- **Roll-up** (`rollup.ts`, hourly check, "daily job"):
  - Each complete UTC day still fully kept in the minute tables is rolled up into `market_bars` at 5 and 60 minutes.
  - **OHLCV** comes from the candles: first open, max high, min low, last close, summed volume and turnover.
  - **Last values:** mark, last, OI (one side), funding rate and interval, and 24 h turnover are the last non-NULL snapshot value in the bar.
  - `candleMinutes` and `snapshotMinutes` say how complete each bar is.
  - A day is rolled up once after it ends, and once more after the backfill horizon (`max(OI_BACKFILL_HOURS, CANDLE_BACKFILL_HOURS)` + 1 h), because backfills may still add rows to it. Since Phase 2A the final pass is capped so that it runs while the day's minute data is still kept (retention − 1 day − 1 h; 143 h with 7 days). Upserts make reruns safe.
  - `rollup_days` records what is done.
- **Retention:**

| Data | Setting | Default |
| --- | --- | --- |
| Per-minute snapshots | `MARKET_SNAPSHOT_RETENTION_DAYS` | 7 days |
| One-minute candles | `CANDLE_RETENTION_DAYS` | 7 days (35 since Stage 8) |
| 5-minute bars | `BAR_5M_RETENTION_DAYS` | 180 days |
| Hourly bars | `BAR_1H_RETENTION_DAYS` | 0 = forever |
| Funding settlements | `FUNDING_SETTLEMENT_RETENTION_DAYS` | 0 = forever |

- **Bars are not partitioned:** deleting one day of 5-minute bars a day (about 180 k rows) is cheap.

**Names that differ from the proposal:**

- One `market_bars` table with a `resolution` column (5 or 60) instead of separate 5-minute and hourly tables.
- `candles_1m` for the minute candles.
- Settings: `OI_BACKFILL_HOURS`, `FUNDING_HISTORY_*`, `CANDLE_*`, `BAR_*_RETENTION_DAYS`.

**Tests:**

- `history.test.ts` in connectors: recorded payloads of every endpoint (`node tools/record-history.mjs`), units, paging backwards and by page number, joining the mark price, failing fast during a ban.
- `history.test.ts` in the collector: pacer; backfill cutoff, once per instrument and retry; funding due rules and sync; candle range, BingX volume and paging; partition plan; roll-up day selection.
- `history.test.ts` in the engine: per-exchange reload and coverage.
- `funding-history.test.ts` in analytics: merging and the live-vs-settled statistics.
- `outcomes.test.ts`: paper funding from the settlement history.

### 1C deployment and live check (dev PC, 2026-12-09)

- `docker compose --profile app up -d --build` at 18:15 UTC. The `migrate` service applied `20261210100000_history_storage`; all 126,800 snapshot rows were copied into day partitions (the migration was tried first on a copy of the live database, with `prisma migrate diff` showing no drift).
- **OI backfill:** Bybit 92 instruments (22,724 rows filled), Gate 95 (23,182), Binance 87 (21,576), no failures, done within 100 s of the start. The engine reloaded each exchange and its 4 h windows covered the full 9 h history at once. The OI scanner's warning now lists only Hyperliquid, Bitget and BingX.
- **Funding settlements:** 30 days for every tracked instrument on all seven exchanges (about 12 k rows per 8 h exchange, 54 k on Hyperliquid) within 15 minutes.
- **Candles:** 24 h for every tracked instrument within about 15 minutes (Hyperliquid last, paced). Candle close vs the collector's `last` one minute later: median ratio 1.00000 on every exchange, 99th percentile within 0.2 %.
- **Roll-up:** the first run rolled 2026-12-03 … 12-08 (31 k 5-minute bars, 2.9 k hourly bars). Days that lacked candles at that time get their final pass 25 h after they end.
- `npm run verify`: all hard checks passed.
- **Collector resources:** during the start-up history load the collector rose to 1.3 GB (lazy garbage collection under load). It settled at about 450–470 MB and 13–16 % CPU once the load finished, with no warnings in the following 15 minutes. That is above the earlier 150–320 MB; watch it in the next soak.

## Phase 2 — Accuracy of the five bots

Goal: each bot signals what is unusual *for that coin on that exchange*, instead of fixed percentages that fit BTC and small caps equally badly. Phase 2 is split like Phase 1: **2A** shared adaptive thresholds + the Open Interest bot + storing book quotes; **2B** Fair Price; **2C** Funding and Spread; **2D** TWAP.

**Read-only keys (asked for at the start of Phase 2; needed in 2C for real fee tiers):** Bybit, Binance, MEXC, Bitget, BingX and Gate need a read-only API key for their account fee-rate endpoints. Hyperliquid needs no key, only the wallet address (its `userFees` info request is public) [D, to be verified in 2C]. Without keys the Spread bot keeps the default fees and the "preliminary" label.

### 2A Adaptive thresholds (2.0) and the Open Interest bot

**Robust z-score** (`packages/analytics/src/baseline.ts`):

- `medianMad(values)`: median and MAD (median absolute deviation) of the finite values.
- `robustZ(x, baseline, minSamples)`: `z = (x − median) / (1.4826 × MAD)`. It is never a guess. With fewer than `minSamples` values behind the baseline it is unavailable, reason `warming_up`. With MAD 0 (a flat history) it is unavailable, reason `no_variation`, instead of an infinite z.
- `adaptiveStrength(...)`: applies `thresholdMode`.
  - `absolute`: fixed ratio only.
  - `zscore`: z ÷ `zThreshold` only; no z-score means no signal.
  - `both`: the weaker of the two, so the z-score must reach its threshold AND the fixed floor must be met.
  - In `both` mode without a usable z-score: when `absoluteWhileWarmingUp` is on, the fixed ratio is used and the signal says so (`absolute_warming_up`); when it is off, there is no signal.
- `lagChangesPct(series, lag)`: percent changes between buckets `lag` apart. Missing buckets are skipped, never filled.
- **Volatility scaling:** `oneMinuteReturnMoments` and `stdevFromMoments` give σ of 1-minute log returns. `volatilityScaledMove(move %, σ, minutes) = move ÷ (σ × √minutes)` expresses a price move in the coin's own units (1 = ordinary, 3 = rare).

**Baselines from stored history** (`apps/engine/src/baselines.ts`):

- **`BaselineBook`** keeps each instrument's history in 5-minute buckets for `baselineDays`.
  - **Where the buckets come from:** `market_snapshots` for every day they still hold, aggregated the same way as the roll-up (last non-NULL value in the bucket); `market_bars` (resolution 5) for older days.
  - **Loading:** at start it reads one UTC day per query, in the background. It then reads each newly completed bucket (checked every minute), so baselines survive restarts and move forward incrementally.
  - **Memory:** 8 bytes per field, instrument and bucket (7 days × ~700 instruments ≈ 11 MB for OI).
  - **Changing `baselineDays`** re-reads the history.
- **OI baseline** for window *w*: median and MAD of the instrument's own OI changes between buckets *w* apart (5 m, 30 m, 1 h, 4 h), over the baseline period.
  - The live change uses the snapshot nearest *t − w* (unchanged), so both sit on the same scale.
- **`VolatilityBook`:** σ of 1-minute log returns over the last 24 h per instrument, from `candles_1m` (an SQL aggregate of count, sum and sum of squares, consecutive minutes only), refreshed hourly. It is reported only with at least 720 returns (half a day).
- The z-scores of an instrument are "warming up" until the book has loaded and the baseline holds `minBaselineHours` of buckets (12 per hour).

**Settings** (shared shape `adaptiveSettingsShape` in `scanner-settings.ts`, on the OI bot in 2A; the dashboard shows them in a new "Adaptive thresholds" group):

| Setting | Default | Meaning |
| --- | --- | --- |
| `thresholdMode` | `both` | `absolute` / `zscore` / `both` |
| `baselineDays` | 7 (1–30) | length of the baseline |
| `minBaselineHours` | 72 | history needed before a z-score is used |
| `absoluteWhileWarmingUp` | on | `both` mode uses the fixed threshold alone (labelled) while the z-score is not ready |
| `zThreshold` (OI) | 4 | robust z-score of the window's OI change |

The existing per-window percentages (`thresholds`) are the floors in `both` mode. A threshold of 0 still switches that window and direction off. Signals in `both` mode are therefore a subset of the signals under the fixed thresholds alone.

**Open Interest bot:**

- **Z-score per window:**
  - Each window gets `z`, `typicalPct` (1.4826 × MAD, "typical change ±x %") and `zNote` when unavailable.
  - The strongest window under the threshold mode becomes the primary one. A decline is judged by a negative z-score.
- **Price move in σ:** each window's price change is also given in units of the coin's volatility (`priceSigma`).
- **ΔOI ÷ traded volume** (`oiVolume`):
  - |ΔOI| ÷ candle volume, both in base units, over the part of the primary window that the stored candles cover. OI is taken at both ends of that span.
  - Candles are synced every 5 minutes, so a 5-minute window never has it, and longer windows need at least half the window covered with ≥ 90 % of its minutes.
  - BingX has no documented volume unit, so it is unavailable there.
  - Reading: high = positions being built, low = churn.
- **CVD:** aggressive buys minus sells from the trade stream over the primary window, or over the trade buffer's reach (the TWAP window, at most 1 h) for longer windows. Only trades of `TRADES_MIN_NOTIONAL_USD` ($500) or more are in the stream; the message says so.
- **Liquidations** in the primary window for the instrument (`liquidations` table):
  - Long and short totals.
  - The share of the window the feed was connected (`liquidation_feed_minutes`).
  - A note on Binance and Bitget, whose feeds are sampled by the exchange.
  - MEXC, BingX and Hyperliquid have no public feed.
  - The spec placed this after Phase 3 ingestion, but liquidations have been stored since the Liquidations page (added after Stage 6), so it is in now.
- **All exchanges:** the asset's OI change in the primary window on every exchange that has it: median, rising and falling counts, and each exchange's change. These are percentages only; absolute OI is never summed while the BingX and Bitget units are unconfirmed (0.5).
- **Message and dashboard:**
  - The signal says what it fired on ("z-score and fixed floor (z ≥ 4)", or "fixed threshold (z-score still warming up)"), plus σ, the context lines and the all-exchange line.
  - The dashboard's OI details add z and price-σ columns and the context facts.
  - Context queries run only for the scanner's candidates (two small SQL queries each per 30 s evaluation).
- **Binance OI every 15 s** (was 30 s): about 90 symbols × 4 sweeps = ~360 of the 2,400 weight per minute, well under the 80 % ceiling. The next sweep starts 15 s after the previous one ends, at low priority on the shared limiter.

**History for the baselines:**

- **What the PC had on 2026-12-09:** snapshot minutes from only a few hours a day (12-04: 15 minutes; 12-08: 68; 12-09: 438), because the system was not running all the time. No instrument had the 72 h a z-score needs.
- **Backfill raised to 7 days:** `OI_BACKFILL_HOURS` now defaults to 168 (was 24). Bybit, Binance and Gate then have 7 days of 5-minute OI after every collector start, so their z-scores are usable at once. The other four exchanges build their baselines from own snapshots.
- **Cost:** about 11 requests per instrument on Bybit, 5 on Binance and 3 on Gate, paced as in 1C. That is within Binance's 1,000 requests per 5 minutes for `/futures/data`.
- **Binance paging fix [O]:** `/futures/data/openInterestHist` returns the newest 500 rows up to `endTime`, whatever `startTime` is (observed 2026-12-09; the documentation does not say). The 1C fetcher paged it forwards by `startTime`, which only worked because 24 h fit into one page. It now pages backwards by `endTime`.
- **Snapshots before bars:** the book reads `market_snapshots` for every day they still hold and bars only for older days, because a backfill can add OI to a day after it was rolled up.

**Book quotes in the stored history** (migration `20261210110000_book_quotes`):

- `bid`, `ask`, `bidSize` and `askSize` are added to `market_snapshots` and `market_bars`. The snapshot writer stores fresh values only; the roll-up keeps the last non-NULL value per bar.
- This prepares 2B: the Fair Price baselines (executable premium, consensus deviation) need book history, which builds up from now.
- Adding nullable columns without a default is a catalogue-only change, also on the partitioned table.

**Not done in 2A and why:**

- **Per-window z thresholds:** one `zThreshold` serves all windows; the z-score already scales to each window's own distribution.
- **Calibrating the threshold from outcome statistics** is the Phase 2 gate. The defaults (z 4, 7 days, 72 h) are starting values.

**Tests:**

- `baseline.test.ts` (analytics, 16 tests):
  - median and MAD, and their robustness to outliers;
  - z-score edge cases: warming up, MAD 0, sign;
  - every threshold mode, including the warm-up fallback;
  - lagged changes with gaps;
  - volatility moments against the plain standard deviation;
  - the same 2 % move judged differently on a calm coin and a volatile one.
- `baselines.test.ts` (engine): day-by-day loading, gaps not filled, incremental top-up, a changed baseline length, the volatility minimum.
- `open-interest.test.ts`:
  - **acceptance scenario:** the same +10 % in 30 minutes signals on a coin whose changes are typically ±1 % and not on one with ±8 %, while the fixed threshold fires on both;
  - the floor in `both` mode;
  - warm-up behaviour in every mode;
  - declines;
  - price σ;
  - the all-exchange aggregate;
  - volume ratio, available and unavailable;
  - CVD;
  - enrichment and message lines.

### 2A deployment and live check (dev PC, 2026-12-09)

- Migration `20261210110000_book_quotes` applied (`prisma migrate diff`: no drift). The stack was rebuilt with `docker compose --profile app up -d --build`.
- **OI backfill of 7 days:** Bybit 92 instruments (185 k points), Gate 95 (192 k), Binance 87 (175 k, after the paging fix), no failures, about 1.5–2.5 minutes per exchange.
- **Baselines:** the engine loaded 570 k buckets (7 days) in 4 s and σ for 605 instruments.
- **Bybit, Binance and Gate:** signals carry z-scores, for example DOGE on Bybit: OI +2.9 % in 5 m = z +24.7 against a typical ±0.12 %, price −8.5σ.
- **MEXC, Hyperliquid, Bitget and BingX:** under 72 h of own history, so their signals say "fixed threshold (z-score still warming up)".
- **Context lines filled in live:** ΔOI ÷ volume (e.g. 0.20 on Bybit DOGE), CVD, liquidations with feed coverage, and the all-exchange median over 6–7 exchanges.
- **`npm run verify`:** all hard checks passed (325 OI signal checks, 0 mismatches).
- **No warnings** from the engine or collector in the 15 minutes after the restart. The engine used 364 MB, the collector 249 MB.
- **Not checked in the browser:** the dashboard needs the owner's sign-in. The settings schema and the form's groups are covered by tests and the typecheck; the OI details view was not looked at.

### 2B Fair Price: executable premium, consensus price, funding alignment

**What changed:**

- **Executable premium.** Next to the mark deviation (last vs mark), the scanner measures the premium a trader would actually pay: ask vs mark for LONG, bid vs mark for SHORT (`executablePremium` in `@mip/analytics/fair-price.ts`). Its robust z-score against the instrument's own history is reported as `premium` (median and typical size included).
- **Consensus price.** A depth-weighted median of the mids on the other venues (leave-one-out: the venue being judged is excluded; `consensusPrice`, `weightedMedian`). Prices are multiplier-normalised per asset. Hyperliquid's USDC prices are converted to USDT with the live USDC/USDT rate for the absolute edge; the z-score uses unconverted prices because that is what the stored history holds. A signal can now fire on the consensus edge alone (`basis: 'consensus'`, `minConsensusEdgePct` 0.3 %, `minConsensusVenues` 2).
- **Adaptive thresholds** via the shared `adaptiveSettingsShape` (`zThreshold` 4). The quote history (bid, ask, sizes) started in 2A, so most instruments are still warming up and fall back to the fixed threshold (`absolute_warming_up`), which the message says.
- **Funding alignment.** When the deviation points the same way as funding (LONG while funding is negative, i.e. shorts pay), the signal says "in line with funding". When funding is at least `fundingAlignMin24hPct` against the direction, the signal is capped at normal importance (new `Candidate.normalOnly`, applied in `importanceOf`; `forceHigh` still wins).
- **Hyperliquid's own thresholds** (`hyperliquid.minDeviationPct` 0.5, `minExecutableEdgePct` 0.1, `minConsensusEdgePct` 0.3): its last price is often a few ticks off an oracle-based mark.
- **USDC/USDT rate:** the collector polls Bybit spot `USDCUSDT` every 60 s ([D], public `GET /v5/market/tickers`), stores it in `mip:fx:usdc-usdt` (10 min TTL); a rate older than 5 minutes counts as missing and the scanner says so instead of converting.
- **Backtest tool:** `npm run backtest:fair-price` (read-only, `tools/backtest-fair-price.ts`) replays stored minutes through `fairPriceEpisodes` and writes `soak/fair-price-backtest-<date>.md`.

**Backtest, 3 days (2026-12-09):** most episodes last about one minute, and few minutes had a stored book, so most entries use the last price and overstate what was tradable. Examples, return in the signal direction:

| Exchange | Threshold | Episodes (with book) | +5 min median (positive) | +60 min median (positive) |
| --- | --- | --- | --- | --- |
| Hyperliquid | 0.5 % | 27 (1) | +0.449 % (92 %) | +0.989 % (71 %) |
| Gate | 0.5 % | 112 (32) | +0.322 % (58 %) | +0.874 % (66 %) |
| Bybit | 0.3 % | 85 (46) | −0.329 % (27 %) | +0.521 % (59 %) |
| Binance | 0.3 % | 55 (11) | −0.133 % (42 %) | +0.259 % (54 %) |

The defaults were left unchanged: the samples are small and mostly bookless. The test is worth repeating once a few weeks of quote history exist.

### 2C Funding and Spread

**Funding:**

- **Persistence:** each leg reports how many of the last `persistenceSettlements` (9) settlements had the same sign and how many were extreme (`fundingPersistence`). The interval of each settlement comes from the gap to the previous one (1, 2, 4 or 8 h), not an assumption. Settlements come from `funding_settlements` (1C) through the engine's `SettlementBook` (refreshed every 5 minutes). `minPersistence` (0 = off) can require a share; `extremesOnlyBeforeSettlement` (off) limits extremes to the hour before settlement.
- **Interval changes:** a new `kind: 'interval'` signal when a contract's funding interval changes (for example 8 h → 4 h, often a sign of stress), after at least 30 minutes of the old value and 10 of the new (`intervalChange`).
- **Carry with entry costs:** arbitrage signals now include the entry spread (long at ask, short at bid), round-trip taker fees on both venues and the funding over `holdingHours` (24) for `notionalUsd` ($1,000), giving net % and the breakeven time (`carryEntry`). With default fees the result is labelled preliminary.

**Spread:**

- **Corrected skew:** quotes are compared after removing each feed's median delay (0.4 latency figures); `maxQuoteSkewMs` is now 1000 ms on the corrected skew (was 3000 ms raw).
- **Low reliability:** a leg whose feed has a p95 latency above `lowReliabilityLatencyMs` (1000) adds a risk reason.
- **USDC conversion:** Hyperliquid legs are converted with the live rate for gross and net; the message states the rate. Paper trades keep each venue's native prices.
- **Pair z-score:** the price gap between the two venues against its own history (quote baselines), combined with the fixed threshold through `adaptiveStrength`.
- The scanner runs every 2 s (the depth cache is 5 s, so the VWAP is at most 5 s old).

**Account fee tiers** (collector, every 6 hours, `mip:fees`, read-only):

- **Hyperliquid** `POST /info {type: 'userFees'}` with `HYPERLIQUID_WALLET_ADDRESS` ([D]; `userCrossRate` taker, `userAddRate` maker). Public, no key.
- **Bybit** `GET /v5/account/fee-rate` with a read-only key ([D], HMAC-signed, no retry).
- **Not implemented:** Binance `/fapi/v1/commissionRate` exists but its response fields were not verified [?]; Gate, Bitget, BingX and MEXC fee endpoints were not verified. These exchanges use `DEFAULT_TAKER_FEES` and the result says "fees are default taker rates".
- Tiers older than 26 hours are ignored. On the dev PC no key or wallet is set, so every exchange uses default fees (the collector logs the reason per exchange).

### 2D TWAP

- **Per-instrument trade filter.** The collector forwards trades of at least `max(TRADES_MIN_NOTIONAL_USD, TRADES_TURNOVER_SHARE × 24 h turnover)`, capped at `TRADES_MAX_MIN_NOTIONAL_USD` (defaults $100, 0.0002 %, $2,000; `tradeNotionalFilter`). BTC and ETH need $2,000; a coin with $50 M turnover needs $100. The thresholds are published to `mip:trades:filter` every minute; the engine's CVD line and the terminal's trade list name the instrument's own threshold. Hyperliquid TWAP slices are always forwarded.
- **Binance's own pattern settings** (`binance.minSlices`, `sizeTolerancePct`, `minConfidence`, same defaults): its public stream is aggTrade, which merges fills at the same price and side within 100 ms. It produced 1 heuristic signal in 3 days, so the defaults were not changed.
- **Price impact so far:** the price move since the first execution in the order's direction (`impactPct`, BUY: up = positive).
- **Remaining size and time** for confirmed orders: order size minus executed, and the minutes left of the scheduled duration. When only observed slices are known it is an upper bound and says so. Heuristic patterns say "remaining size: unknown".
- **Fill history beyond the 10 WebSocket wallets:** Hyperliquid allows 10 unique users across user subscriptions ([D]). For other TWAP wallets the engine queues `POST /info {type: 'userTwapSliceFills'}` ([D], up to 2000 fills, each with `twapId`): at most one request a minute, a wallet at most every 10 minutes, weight counted as 120. Per order the fills are summed; if the response is full (2000) the oldest order is marked as a lower bound. The fill figure is used only when it exceeds the observed slices (`executedSource: 'fills'`). Setting `hyperliquidFillHistory` turns it off.
- **Not used:** Hyperliquid `twapHistory` / `userTwapHistory` over REST is not documented ([O] at best); the WebSocket `userTwapHistory` stays the source of order details. MEXC's `compress` option is documented for `sub.depth` only, not `sub.deal`, so it was not enabled.

**Tests (2B–2D):** analytics consensus, weighted median, premium, backtest episodes, persistence, interval change, carry, trade filter; engine Fair Price (24), Funding (12), Spread (13), TWAP (18, with the recorded `userTwapSliceFills` fixture), quote baselines, `normalOnly`; connectors rate and fee parsers with recorded fixtures; collector trade forwarder.

### 2B–2D deployment and live check (dev PC, 2026-12-10)

- `npm test` 582 passed (7 live skipped), typecheck, build and format clean; the stack was rebuilt with `docker compose --profile app up -d --build`.
- **Baselines:** OI book 7 days in 8.9 s, quote book 7 days in 4.4 s. Engine memory 452 MB (was 364 MB before the quote book).
- **USDC/USDT** 1.00035 (Bybit spot) in `mip:fx:usdc-usdt`. **Fee tiers:** none fetched (no keys or wallet configured), every exchange reported with its reason.
- **Signals live:** a Fair Price LONG FET on Bybit fired on the consensus basis (ask −0.29 % vs a 5-venue consensus, in line with funding, z still warming up). Funding extremes show persistence (BTW on Gate: 8/9 settlements same side, 6 extreme). Arbitrage signals show the carry (ETHFI: funding +0.21 %, entry −0.11 %, fees 0.23 %, net −0.14 %, breakeven 40 h, preliminary: default fees). TWAP signals carry the price impact (STRK SELL: −4.15 %).
- **Trade stream:** before the change 17.4 k trades/min (1.37 MB/min); after it 15.9 k/min (1.35 MB/min), about 200 batches/min, so `TRADE_STREAM_MAXLEN` 20 000 holds about 95 minutes (the engine re-reads one hour).
- **TWAP fill history** checked once against the live endpoint for one wallet: the ONDO order summed to $127.7 k over 318 fills, slightly below the slices the engine had observed ($128.3 k), so the observed figure was kept, as designed.
- `npm run verify`: all hard checks passed (fair-price 66, open-interest 334, funding 666, spread 25, twap 10 checks; 0 mismatches).
- **Not checked in the browser** (the dashboard needs the owner's sign-in): the new detail rows and settings labels are covered by the typecheck only.

## Phase 3 — New data and new bots

Started 2026-12-10, while the Phase 2 statistics accumulate (owner: "run Phase 3 until Phase 4", 2026-12-10; the prompt allows Phase 3 in parallel with Phase 2 when the owner agrees). Phase 2's gate (two weeks of outcome data, thresholds tuned) is therefore **not** met yet; every threshold below is a starting default.

### 3A Data ingestion

**Liquidations (3.1–3.3)** were already ingested before Stage 7 for the Liquidations page ([docs/liquidations.md](liquidations.md)): Bybit `allLiquidation` (every event), Binance `!forceOrder@arr` (sampled), Gate `futures.public_liquidates` (every event) and Bitget (sampled). **Deviation:** Gate uses `futures.public_liquidates` (individual liquidation orders) instead of the prompt's `futures.contract_stats` (interval sums), because individual events are finer and already stored. Phase 3 adds OKX (below) and reads the stored events in the engine (`LiquidationBook`).

**OKX connector (3.4)**, the eighth exchange (`packages/connectors/src/okx/`):

| What | Source | Notes |
| --- | --- | --- |
| Instruments | REST `/api/v5/public/instruments?instType=SWAP` | Live, crypto (`instCategory` 1), USDT-margined linear swaps; not pre-market. Contract size = `ctVal × ctMult` [D] |
| Last, best bid / ask, sizes | WS `tickers` | Sizes in contracts × ctVal |
| 24 h turnover | WS `tickers` `volCcy24h × last` | **derived**: OKX publishes base volume only for swaps; labelled in the capability note |
| Mark | WS `mark-price` | |
| Index | WS `index-tickers` (per family, e.g. BTC-USDT) | |
| Funding rate, next settlement, interval | WS `funding-rate` | Interval = `fundingTime − prevFundingTime` (8 h, 4 h and 1 h contracts exist [L]); pushed every 30–90 s [D] |
| Open interest | WS `open-interest` `oiCcy` | Base units [D]; one side or both is **not documented** [?] → OKX is in `OI_SIDES_UNCONFIRMED`, never summed with other venues |
| Trades | WS `trades` | One item may aggregate fills of one taker order (`count`); sizes sum, so volume is unaffected |
| Liquidations | WS `liquidation-orders` (instType SWAP) | **sampled**: at most one per contract per second [D]. `posSide` = liquidated position. On subscribe OKX replays the latest liquidation per contract, hours old [O]; events older than 30 s at receipt are dropped |
| Order books, candles, funding history | `/api/v5/market/books`, `/market/candles`, `/public/funding-rate-history` | In `DepthFetcher`, `KlineFetcher` (terminal, `candles_1m`) and `HistoryFetcher` (`funding_settlements`) |

- WS host `wss://ws.okx.com/ws/v5/public` (port 443): OKX announced on the socket that port 8443 is being retired (notice 64010, 2026-12-10). Text `ping` every 20 s; 200 topics per connection; subscribe messages under 4,096 bytes; 3 messages a second.
- Public REST limiter `okx/rest`: 10 requests / 2 s (the lowest endpoint limit used).
- Not added: OKX **OI backfill**. Its OI history is a statistics (rubik) endpoint limited to 5 requests per 2 s and 100 rows per page (21 pages per instrument for 7 days); a burst would pause the shared limiter. OKX OI z-scores warm up from own snapshots like MEXC, Bitget and BingX.
- Default taker fee 0.05 % (regular tier). No fee-tier fetcher and no key for OKX.
- Fixtures recorded 2026-12-10 (`npm run record -- okx`, `node tools/record-klines.mjs okx`, `node tools/record-history.mjs okx`); parser and replay tests in `okx.test.ts`; `npm run test:live -- okx` passed (every promised field, reconnect).

**Long/short ratios (3.5)** (`packages/connectors/src/long-short/`, collector `LongShortPoller`, table `long_short_ratios`):

| Exchange | Endpoint | Kinds |
| --- | --- | --- |
| Binance | `/futures/data/globalLongShortAccountRatio`, `topLongShortAccountRatio`, `topLongShortPositionRatio` [D] | accounts, top accounts, top positions |
| Bybit | `/v5/market/account-ratio` (`buyRatio` = share of accounts net long) [D] | accounts |
| Gate | `/futures/usdt/contract_stats` `lsr_account`, `top_lsr_account`, `top_lsr_size` [D]; `lsr_account` = long users ÷ short users [L] | all three in one request |
| OKX | rubik `long-short-account-ratio-contract`, `…-top-trader`, `long-short-position-ratio-contract-top-trader` [D] | all three |
| Bitget | — | **left out**: its documentation pages could not be read on 2026-12-10, so what its two ratio endpoints measure is unverified [?] |

- Every tracked instrument, 5-minute periods, one sweep per period (40 s after it ends). Each request takes its own slot in the collector's per-exchange history pacer (OKX 500 ms, so its 5 per 2 s is never reached). An instrument without rows from the last day gets a full page (Binance and Bybit 500 rows ≈ 41 h, Gate and OKX 100 ≈ 8 h); the others the newest 6, also right after a restart.
- Stored as ratio (longs ÷ shorts) and long share (reported, or r ÷ (1 + r)). `LONG_SHORT_RETENTION_DAYS` (30), purged hourly.

**Trade flow and CVD (3.6)** (collector `TradeFlowRecorder`, partitioned table `trade_flow_1m`):

- Every trade the collector receives is added up per instrument and minute **before** the trade stream's size filter: volume and taker-buy volume (base units), trade count, high and low. CVD = taker buys − taker sells.
- Minutes are bucketed by **local receive time**, so a feed's delay (MEXC ~2.4 s) never moves a trade into an already written minute.
- A minute is stored only when, at ≥ 50 of its 60 one-second health samples, the exchange's connections were open **and** its measured feed delay (median over the last minute, Phase 0.4) was at most 5 s (`FLOW_MAX_LATENCY_MS`); then a tracked instrument without trades gets a row with zero volume (a quiet minute is data). A minute with a dropped, silent or late feed, or before the collector started, has **no row**, so window sums over it are reported as incomplete instead of looking quiet.
- Trades sent again on subscribe or reconnect are skipped: a trade older than the newest one already seen for the instrument, or (the first one) older than 30 s at receipt (`FLOW_REPLAY_MS`). A replayed trade in exactly the newest millisecond cannot be told from a new fill and counts (a small overcount after a reconnect).
- Daily partitions (`TRADE_FLOW_RETENTION_DAYS`, 7) and the daily roll-up into `market_bars` (`flowVolume`, `flowBuyVolume`, `flowTrades`, `flowHigh`, `flowLow`, `flowMinutes`), so longer baselines read 5-minute bars.
- The engine reads the last 4.5 h (`FlowBook`, every 15 s; a minute is visible ~1 minute after it ends) and complete 5-minute buckets for baselines (`prismaFlowBucketSource`: only buckets with all five minutes recorded).
- The Open Interest bot keeps its existing CVD line (from the filtered trade stream); the new bots use the full flow.

### 3B New bots

Each bot has its own scanner (`apps/engine/src/scanners/`), settings with JSON Schema (dashboard editor), Telegram bot and topic (`TELEGRAM_<BOT>_BOT_TOKEN` / `_TOPIC_ID`), dashboard window (columns and detail section) and outcome tracking (Performance tab). Formulas are pure functions in `@mip/analytics` (`cascade.ts`, `carry.ts`, `activity.ts`, `crowd.ts`, `flow.ts`).

#### Bot 6 — Liquidation cascades (`liquidations`)

- **Window** (`windowMinutes` 5): per coin, liquidations by side summed across the exchanges listing it (`LiquidationBook`: events of the last hour, topped up every 5 s).
- **Cascade** = all of:
  - the liquidated side's total reaches `minLiquidationUsd` ($500 k) **and** its robust z-score reaches `zThreshold` (4) (`thresholdMode` `both`). The z-score is on log10(1 + USD) against the coin's own 5-minute totals over `baselineDays` (7), counting only 5-minute buckets in which at least one feed was connected throughout (a covered bucket without liquidations is a zero). A window of W minutes is scaled to 5 minutes (× 5 / W) for the comparison. While the baseline is short the fixed floor is used alone and the signal says so.
  - open interest fell over the window (median of the coin's exchanges, each against its own snapshot; `requireOiDecline`);
  - the price moved the liquidated side's way by `minPriceMovePct` (0.3 %; `requirePriceMove`).
- **Cascade exhausting** (`signalExhaustion`): within `exhaustionLookbackMinutes` (20) after a cascade, every one of the last `exhaustionQuietMinutes` (2) minutes is below `exhaustionRatio` (0.2) × the cascade's peak minute and the price moved at most `exhaustionStableMovePct` (0.3 %) over them.
- **Direction** (for outcomes): cascade = continuation (longs liquidated → `DOWN`); exhausting = reversal (`UP`).
- **Message**: totals per exchange and side (Binance, Bitget and OKX marked "lower bound (sampled feed)"), exchanges not included and why, price and OI change, funding, CVD from the full trade flow, z-score and the usual 5-minute total.
- **Limits**: MEXC, BingX and Hyperliquid publish no liquidations. The baseline mixes periods with different feed sets (OKX joined on 2026-12-10), which makes today's totals look slightly larger than history.

#### Bot 7 — Carry: funding + basis (`carry`)

- For each coin, every ordered pair of venues (long A, short B) with funding, next settlement, interval and a book quote. Hyperliquid (USDC) joins with the live USDC/USDT rate (`allowMixedQuotes`).
- **Horizons** (`horizons` [1, 3, 9]): *k* settlements of the leg that settles least often; each leg's own settlements in that time are counted on its real schedule (`settlementsUntil`).
- **Funding** received on the short leg minus paid on the long leg. *If rates hold*: every settlement at the live rate. *Expected* (used for the signal, conservative): payments that go against the position count at the live rate on every settlement; payments in its favour count fully at the next settlement and × the leg's persistence after that (share of the last `persistenceSettlements` settled rates with the same sign, from `funding_settlements`). A favourable leg without settlement history counts only its next settlement (labelled preliminary), so missing history can lower the figure but never raise it. (Found live on the first deploy: the first version also dropped later *payments* of a leg without history, which overstated a WLFI carry: expected +1.15 % vs +0.66 % if rates held.)
- **Costs**: entry = sell B at its bid VWAP − buy A at its ask VWAP; exit with today's books = sell A at its bid − buy B at its ask (both for `positionUsd`, $1,000, from `DepthFetcher`); four fees (taker: account tier when fetched, else default; or `feeMode` `maker` with `makerFees`). A current price gap helps on entry and costs the same on exit, so it is not counted as profit.
- **Net** = expected funding + entry + exit − fees, percent of the position. Signal when the best horizon reaches `minNetPct` (0.1 %). Books are fetched only for the best pair per coin that could reach the threshold with top-of-book prices, at most `maxBookChecks` (6) per evaluation; a missing book falls back to best bid / ask, labelled. A price gap above `maxPlausibleGapPct` (5 %) is a mapping problem, never a signal.
- **Replaces the Funding bot's arbitrage block**: `signalArbitrage`, `minDifference24hPct`, `holdingHours` and `notionalUsd` were removed from the Funding settings (stored values are dropped on load); older arbitrage signals still render.

#### Bot 8 — Activity anomalies (`activity`)

- Per instrument and window (`windows` 5 m, 15 m): **volume**, **trade count** and **price range** from the full trade flow (the window must be fully recorded), and **|OI change|** from the snapshots.
- **Baseline**: the same metric at the same time of day on the previous `baselineDays` (14) days, ±`timeOfDayMinutes` (30), from complete 5-minute flow buckets (OI from the OI bot's book). A metric is judged only with at least `minBaselineDays` (3) days of data at that time of day ("warming up" before; there is no fixed fallback).
- Volume, trades and range are compared on a log scale (robust z of ln x) and as "times normal" (x ÷ median); `thresholdMode` `both` needs z ≥ `zThreshold` (4) and ≥ `minTimesNormal` (3×).
- An exchange counts when `minMetrics` (1) metrics are anomalous and at least `minWindowVolumeUsd` ($100 k) traded in the window. **Signal only when `minExchanges` (2) exchanges are anomalous at once.**
- **Moved first**: the first minute at `firstMoverFactor` (3) × the exchange's normal per-minute volume. Message: metrics and how many times normal per exchange, who moved first, CVD and price change. Direction for outcomes: the price direction during the anomaly (continuation).
- **Warm-up**: the flow history starts with this deploy, so Bot 8 is silent for the first 3 days (status warning).

#### Bot 12 — Crowd positioning (`crowd`)

- Per exchange with long/short data (`LongShortBook`: hourly points over `baselineDays` (7) plus the newest; points older than `maxDataAgeMinutes` (15) are ignored).
- **Crowded side**: robust z-score of the all-accounts long share against its own history ≥ `zThreshold` (3) (≤ −3 for shorts), funding the same way by ≥ `minFunding24hPct` (0.03 %/24 h), and OI up ≥ `minOiRisePct` (1 %) over `oiWindowHours` (1). `minExchanges` (1) must agree. Outcome direction: contrarian (against the crowd).
- **Top traders vs everyone**: top traders' (positions) long share minus all accounts' long share; z-score ≥ `divergenceZThreshold` (3) and gap ≥ `minDivergencePct` (10 pp). Outcome direction: with the top traders.
- Lower priority (horizon hours to days): `maxSignalsPerDay` 10, cooldown 12 h, normal signals in the digest. z-scores need `minBaselineHours` (72) of hourly points; the first sweep stores up to 41 h (Binance, Bybit) or 8 h (Gate, OKX), so most coins warm up for 2–3 days.

### Settings (defaults)

| Bot | Main settings |
| --- | --- |
| Liquidations | `windowMinutes` 5, `minLiquidationUsd` 500 000, `thresholdMode` both, `zThreshold` 4, `baselineDays` 7, `minBaselineHours` 72, `requireOiDecline` on, `requirePriceMove` on, `minPriceMovePct` 0.3, `signalExhaustion` on (2 quiet minutes below 0.2 × peak, price within 0.3 %, up to 20 min after) |
| Carry | `horizons` [1, 3, 9], `minNetPct` 0.1, `positionUsd` 1 000, `persistenceSettlements` 9, `maxBookChecks` 6, `feeMode` taker, `makerFees` base tiers, `allowMixedQuotes` on, `maxPlausibleGapPct` 5; cooldown 240 min |
| Activity | `windows` 5m, 15m; all four metrics; `thresholdMode` both, `zThreshold` 4, `minTimesNormal` 3, `baselineDays` 14, `minBaselineDays` 3, `timeOfDayMinutes` 30, `minMetrics` 1, `minExchanges` 2, `minWindowVolumeUsd` 100 000, `firstMoverFactor` 3 |
| Crowd | `zThreshold` 3, `baselineDays` 7, `minBaselineHours` 72, `minFunding24hPct` 0.03, `minOiRisePct` 1, `oiWindowHours` 1, `minExchanges` 1, divergence z 3 and 10 pp, `maxDataAgeMinutes` 15, `maxSignalsPerDay` 10 |

All bots also have the common settings (filters, confirmation, hysteresis, cooldown scope, importance, digest, daily budget 20 unless stated).

Environment (collector): `TRADE_FLOW_ENABLED` (true), `TRADE_FLOW_RETENTION_DAYS` (7), `LONG_SHORT_ENABLED` (true), `LONG_SHORT_RETENTION_DAYS` (30); `EXCHANGES_ENABLED` now includes `okx`. Engine: `TELEGRAM_LIQUIDATIONS_*`, `TELEGRAM_CARRY_*`, `TELEGRAM_ACTIVITY_*`, `TELEGRAM_CROWD_*`.

Migration `20261211090000_phase3_data`: `trade_flow_1m` (partitioned, partitions in `partitions`), flow columns on `market_bars`, `long_short_ratios`.

### Tests

- Analytics: `flow.test.ts` (window sums, gaps, same-time-of-day samples, rolling range), `phase3.test.ts` (settlement counting on two schedules, carry funding with and without persistence, round-trip costs, cascade totals and exhaustion, log baselines, first mover, crowd z-score, divergence alignment, crowded side).
- Connectors: OKX parsers and replay (`okx.test.ts`), OKX order book, candles and funding history on recorded payloads, long/short parsers for four exchanges on recorded payloads.
- Collector: `TradeFlowRecorder` (sums, receive-time buckets, no rows for uncovered minutes, database outage), `LongShortPoller` (only publishing exchanges, page sizes, one failing exchange).
- Engine: each bot on synthetic scenarios (`liquidations.test.ts` 5, `carry.test.ts` 6, `activity.test.ts` 4, `crowd.test.ts` 4), the data books (`phase3-books.test.ts`), outcome subjects of the new bots.

### Phase 3 deployment and live check (dev PC, 2026-12-10)

- Migration `20261211090000_phase3_data` applied; `prisma migrate diff` against the database: no difference. `.env` `EXCHANGES_ENABLED` gained `okx`. Stack rebuilt with `docker compose --profile app up -d --build` (collector and engine rebuilt twice more for the fixes below).
- **OKX**: 289 swaps loaded, 79 in the universe, 3 WebSocket connections, all fields fresh; `npm run test:live -- okx` passed. OKX joins Spread, Fair Price consensus, Funding and the new bots; the first Carry signal paired Hyperliquid with OKX.
- **Trade flow**: rows for all eight exchanges every minute. Compared with the exchanges' own 1-minute candle volume on minutes recorded cleanly, the median ratio per instrument and minute was 1.000 on Bybit, Gate and MEXC, 0.991 on OKX, 0.987 on Binance, 0.962 on Bitget and 0.908 on Hyperliquid. Single minutes of thin coins differ more because flow minutes use receive time and candles exchange time; over several minutes the sums agree (Binance BTCUSDT 11:09–11:17: 6,830 vs 6,828 BTC).
- **Found live and fixed**:
  - Hyperliquid replays its recent trades when a subscription starts: 32 old MNT trades (150× the candle volume) landed in the first recorded minute. Replays are now skipped (see 3.6).
  - A DNS outage on the PC (about 11:20–11:27 UTC) left sockets "open" while trades dried up (Bybit 14,444 → 174 trades a minute); those minutes were stored as quiet. Coverage now also needs a feed delay of at most 5 s; the outage's later minutes were correctly not stored at all. The six polluted minutes before the fix (11:07, 11:20–11:22 and the replay) stay in `trade_flow_1m` until they expire (7 days); the robust baselines are not moved by a few outliers.
  - Carry's first version dropped the later *payments* of a leg without settlement history, which overstated a WLFI carry (expected +1.15 % vs +0.66 % if rates held). Expected funding is now conservative (see Bot 7).
  - `npm run verify` reported three Spread mismatches on Hyperliquid legs: the check predated the Phase 2C USDC conversion. The check now applies the rate; the data was right.
- **Collector lag after restarts (found and fixed)**: after each collector restart the feed delay rose to 10–44 s for a minute or two. The cause was the long/short poller asking a full page (up to 1,500 rows per Binance instrument) for every instrument again, because it did not know which ones already had history; parsing and inserting that blocked the collector. It now reads the instruments with rows from the last day at start and asks only the newest periods for them. After the fix, a restart and the following sweeps kept every exchange's delay under 0.5 s (MEXC ~1.8 s, its usual lag) and all eight exchanges recorded every flow minute. The very first deploy still fetched full pages once. The flow coverage rule keeps any lagging minutes out.
- **Long/short ratios**: the first sweep stored about 41 h for Binance and 8 h for Gate and OKX within minutes (queued behind the start-up history jobs in the pacer); Bybit followed.
- **Bots live**: all nine scanners evaluate. Liquidations: 94 coins evaluated, no cascade in the first half hour. Carry: one signal (WLFI, long Hyperliquid / short OKX, preliminary: default fees, no OKX settlement history yet). Activity: signals on OI change alone while volume, trades and range warm up (NEAR: OI changing 9× faster than usual at this time of day on Bybit and Gate). Crowd: 86 coins evaluated; z-scores warming up (about 41 h of ratio history stored, 72 h needed).
- `npm run verify`: all hard checks passed after the check fix (fair-price 348, open-interest 83, funding 139, spread 38, twap 4, liquidations 4, carry 4, activity 7 checks; 0 mismatches).
- **Telegram**: the four new bots have no tokens on the dev PC, so they are dashboard only (status "disabled").
- **Not checked in the browser** (the dashboard needs the owner's sign-in): the new windows, detail sections and settings labels are covered by the typecheck and unit tests only.

### Not done in Phase 3 and why

- **OKX OI backfill and fee tier**: see 3.4 (rate limit; no verified fee endpoint, no key).
- **Bitget long/short ratios**: documentation unreadable on 2026-12-10 [?].
- **Liquidation feed coverage** still counts a minute as covered when the connections are open (the Liquidations page's existing rule); the stricter feed-delay rule of the trade flow could be applied there too.
- **Carry paper trades** (1.9 "and later Carry"): outcome tracking covers Carry like any pair signal (long leg vs short leg), but no paper P&L with funding is booked yet.
- **Thresholds** are starting defaults; calibration waits for two weeks of outcome data (the Phase 2 gate) and the Performance tab now covers the new bots.


## Phase 4 — Expansion

Started 2026-12-11 on the owner's request ("Go to Phase 4"), with the Phase 2 and 3 gates (two weeks of outcome data) not met yet; every threshold below is a starting default. Owner answers (2026-12-11): tier 2 starts small (100 coins) and grows later; **4.5 combined signals are not built now**; the Activity follow-up is at Claude's judgement. Phase 3 was built on another device, so this PC needed `npm run db:generate` after pulling it.

### Phase 3 review fixes (before 4.1)

- **Cross-exchange bots merged different findings into one signal.** Liquidations and Crowd emit `exchange: null`, so the cooldown scope keyed every finding on a coin as `asset:X:pair`: a "cascade exhausting" updated the cascade signal (its direction flipped inside one signal and no message was sent for it), and long and short cascades merged. `ScannerDefinition.scopeGroup` now gives the kind of finding (`${kind}:${side}` for both bots), so each becomes its own signal (`asset:BTC:cascade:long`, `asset:BTC:exhausting:long`). Signals stored under the old key are adopted on restore without a new message (`signals.test.ts`).
- **Activity fired on OI alone** (seen live in Phase 3). New setting `requireFlowMetric` (on): an exchange counts only with unusual volume, trade count or price range; an OI change alone is left to the Open Interest bot.
- **Liquidations wording**: the "Not included" line is now "Coverage", and a stale market feed and a feed gap are reported separately (both can apply). `priceBefore` was always null; it is now the stored price at the start of the window.

### 4.1 Two-tier universe

- **Tier 1** unchanged: the top `UNIVERSE_SIZE` by market cap (or turnover).
- **Tier 2** (`addTier2` in `universe/select.ts`): the next `UNIVERSE_TIER2_SIZE` (100) coins by **summed perpetual turnover** across the exchanges, listed on at least `UNIVERSE_TIER2_MIN_EXCHANGES` (2) exchanges **after** the cross-exchange median price check (instruments more than `UNIVERSE_MAX_PRICE_DEVIATION` from the median are dropped). A coin whose CoinGecko price matches gets its CoinGecko id (and excluded categories still apply); others keep the asset code. Stablecoins and instruments already claimed by tier 1 are skipped. Fewer coins than asked is a universe warning.
- Every scanner has a new common setting `tiers` (default both); the engine hands each scanner a view restricted to its tiers (`viewForTiers`).
- The dashboard marks tier-2 coins "T2" in the market table; the universe summary shows both counts.
- **Long/short ratios stay tier 1** (`LONG_SHORT_TIER2`, off): the shared history pacer (Binance 700 ms) cannot add 100 more instruments × 3 kinds every 5 minutes. The home page overview is tier 1 too.
- **Capacity**: 200 assets fit inside every exchange's WebSocket topic caps (Binance 5×200, Hyperliquid 1,000 per IP, Bitget 20×45, MEXC 20×50, OKX 10×200, Bybit 10×500, Gate 10×200, BingX 20×180), so tier 2 is streamed like tier 1.
- **Deviations from the prompt**: no bulk-REST fallback (not needed at this size; needed if tier 2 grows past the caps), and no per-tier ranking mode (tier 2 is turnover-only; `UNIVERSE_RANKING` still applies to tier 1).

### 4.2 Bot 9 — New listings (`listings`)

- **Detection** (collector, `listings.ts`): every instrument list a connector loads (start-up and every 15-minute re-sync) is compared with `instrument_listings`. The first list of an exchange is stored as `seeded` and never announced. A new symbol is a listing (`firstSeenAt`, and the exchange's own launch time when it publishes one); a symbol that left the tradable list is a delisting (`delistedAt`; delisted, settling or close-only — the list does not say which). A list that drops more than 5 symbols and more than 10 % at once is treated as a bad response and ignored. A relisted symbol is a new listing again.
- **Joins the universe at once**: a listing of a coin new to the universe enters tier 2 for `UNIVERSE_LISTING_DAYS` (7) together with the other venues whose prices agree with it; a listing of a coin already monitored is added only when its price is within `UNIVERSE_MAX_PRICE_DEVIATION` of the coin's live price (median mark), otherwise it is a universe problem (wrong mapping). Without any price yet it waits ("new listing without a price yet"). Recent listings are re-joined after a restart.
- **Signal** (engine, `ListingBook` re-read every 30 s): new perpetual on exchange X with where else the coin trades, the new venue's mid vs the others' median, book spread, funding, OI and its change since the first stored snapshot, 24 h turnover. The signal stays open for `trackHours` (6) and is updated when new information arrives (first live values, funding, OI, another venue, or a premium change of 0.5 pp). High importance when the coin already trades on another monitored exchange (`highWhenTradedElsewhere`). A listing outside the universe is tied to the other venues by its ticker only, and tickers collide: it counts as the same coin only when its mid is within `maxPriceMatchPct` (15 %, the universe's tolerance) of their median mid. The signal states the match (`match`: universe, price, unverified while it has no price, mismatch = probably a different coin); only universe and price matches are high importance or say "also on". Delistings (`signalDelistings`) of instruments that were in the universe (`delistingsUniverseOnly`) stay open `delistingHours` (1). No outcome direction (price path recorded only).
- **Not built: the OKX `instruments` push.** It needs a recorded payload (fixtures are never hand-made) and a channel subscription in the connector; the 15-minute re-sync catches OKX listings meanwhile.
- `LISTINGS_ENABLED` (true), `UNIVERSE_LISTING_DAYS` (7), `LISTING_RETENTION_DAYS` (90; delisted rows purged hourly).

### 4.3 Bot 10 — Hyperliquid whale positions (`whales`)

- **Wallets** (engine `WhaleWatcher`): both addresses of every Hyperliquid trade of at least `discoverTradeUsd` ($250 k) in the trade stream, and the taker of TWAP slices (hash all zeros [D]; `discoverTwapWallets`). At most `maxWallets` (300); the least recently active give way. The list lives in memory and is rebuilt from the trade stream after a restart (the stream replays the last hour).
- **Positions**: `POST /info {type: 'clearinghouseState', user}` [D], one wallet per request, least recently polled first, every `pollIntervalSec` (1.5 s) through the shared `hyperliquid/rest` limiter. Weight 2 [D] → 80 of the 1,200 per minute; with the TWAP fill history (≤ 120/min) and the collector's paced history requests the IP stays well inside the budget. 300 wallets are refreshed about every 7.5 minutes. Polling stops while the bot is switched off.
- **A wallet's first poll is its baseline**: changes are reported from the second poll on, so a restart never announces existing positions as new.
- **Signals**: open / increase and reduce / close of at least `minChangeUsd` ($500 k) between two polls, valued as size change × price (a price move alone is never an increase), on positions of at least `minPositionUsd` ($1 M); a side flip is a close plus an open. **Near liquidation**: a large position whose live mark is within `liquidationDistancePct` (5 %) of its liquidation price (positions polled within 30 minutes). Each wallet and kind of change is its own signal. Outcome direction: with the position for opens, further against it for near-liquidation, none for reductions.
- Messages show the address (with a link to Hyperliquid's public explorer), never any attempt to tie it to a person. Fixture: `rest-clearinghouse-state.json`, recorded with `node tools/record-hl-positions.mjs` (a public wallet from the largest recent BTC trades).

### 4.4 Bot 11 — Lead-lag (`lead-lag`)

- **Measurement** (collector, `LeadLagDetector`): every book update of a universe instrument becomes a mid sample, timed by the **exchange's event time**; an update without one uses the receive time minus the venue's measured median feed delay ("corrected"), or the plain receive time before a delay is measured. The timing kind is stored per venue. An update that leaves the mid unchanged extends the last sample's `seen` time (the venue was still unmoved then). Samples closer than 50 ms are merged (bounded memory; this only widens the intervals below).
- **Feeds update at different intervals**, so the first update showing a move is not when the move happened. Each venue's move is an interval: `crossAt` (first update showing it moved half the threshold) and `notMovedAt` (the newest update before that still showed it unmoved; the newest update at all while it has not moved). Measured live on 2026-12-11 [L] (median / p90 of `crossAt − notMovedAt` over 527 crossings): Gate 39 / 543 ms (`book_ticker`), Bybit 101 / 1,389 ms (`tickers`, 100 ms pushes), Bitget 105 / 114 ms, OKX 138 / 199 ms, Hyperliquid 203 / 1,033 ms (`bbo`), Binance 510 / 575 ms (`depth5@500ms`), BingX 538 / 1,424 ms, MEXC 3,049 / 3,954 ms (`push.ticker`). The first version compared `crossAt` only and made the fastest feed "lead": Gate was first in 47 % of 1,819 moves, Binance in 10 %.
- Once a second, a coin whose mid moved `LEAD_LAG_MIN_MOVE_PCT` (0.3 %) within `LEAD_LAG_WINDOW_SEC` (10 s) on some venue becomes a **move**: the venue with the earliest `crossAt` is the leader, and the others' delays are measured from it (`delayMs`, an upper bound). The lead is **provable** (`clearLead`) only when every other venue was still seen unmoved at or after the leader's `crossAt`; otherwise the first moves fall within the feeds' update intervals. Follow-ups use the window the move was detected in (deriving it from the leader's time reached back before the move and could count older prices as crossings; fixed 2026-12-11). The move stays open for another window so late venues can still cross (a venue whose updates arrive late may turn out to be the leader), then it is stored in `lead_lag_moves` (`LEAD_LAG_RETENTION_DAYS` 30). Venues without any book update in the window are left out (a stalled feed is not a lagging market). Open and recent moves go to Redis every second (`mip:leadlag:moves`, 5 s TTL).
- **Statistics** (the bot's main value): per coin over `statsHours` (24): moves split into provable (`clear`), not provable (`unclear`) and moves of one venue nobody followed (`solo`); per venue how often it was provably first (`led`, followed moves only), how often provably later (`behind`) and the median of how much later it at least moved (`notMovedAt − leader's crossAt`, so "at least" delays; `leadLagStatsByAsset` in `@mip/analytics`). Moves stored before 2026-12-11 have no `notMovedAt` and count as not provable. `GET /api/lead-lag?hours=N` and a **Statistics** tab in the bot's drawer (6 h, 24 h, 7 d).
- **Signal**: the leader has moved at least `minMovePct` (0.6 %) and a venue has moved less than `maxLagShare` (0.3) of it, has not crossed, and its own feed showed it unmoved after the leader moved (a feed between two 500 ms snapshots is not a lagging market), with at least `minDepthUsd` ($5 k) at its best level on the entry side, and both venues' feed delay p95 at most `maxFeedDelayMs` (3 s; unknown delay = no signal). Strength = the leader's current move ÷ `minMovePct`, so the signal resolves when the leader reverts or the venue catches up. Short lifecycle (resolve after 20 s, cooldown 30 min). The message says plainly that this is usually too fast to act on by hand.
- **Feeds Spread's reliability**: when one leg of a spread is usually provably later than the first venue on that coin (5+ moves, provably later in 3+ and at least half of them, median "at least" delay ≥ 300 ms) and the other leg is first more often, Spread adds a risk note: the gap may be the delay.
- **Limit**: exchange clocks are compared as they are (each exchange's own time); a venue's clock error enters its delay. The local clock (−0.25 s) only affects venues without event times.

### 4.5 Combined signals

Not built (owner, 2026-12-11: "dont do it for now").

### Settings (defaults)

| Bot | Main settings |
| --- | --- |
| Listings | `trackHours` 6, `signalDelistings` on, `delistingsUniverseOnly` on, `delistingHours` 1, `highWhenTradedElsewhere` on, `maxPriceMatchPct` 15, `minTurnover24hUsd` 0, cooldown 24 h |
| Whales | `discoverTradeUsd` 250 000, `discoverTwapWallets` on, `maxWallets` 300, `pollIntervalSec` 1.5, `minPositionUsd` 1 000 000, `minChangeUsd` 500 000, `liquidationDistancePct` 5, opens / reductions / near-liquidation on, cooldown 120 min |
| Lead-lag | `minMovePct` 0.6, `maxLagShare` 0.3, `minDepthUsd` 5 000, `maxFeedDelayMs` 3 000, `signalLaggards` on, `statsHours` 24, resolve after 20 s, cooldown 30 min |

All scanners also gained `tiers` (both); Activity gained `requireFlowMetric` (on).

Environment: collector `UNIVERSE_TIER2_SIZE` (100), `UNIVERSE_TIER2_MIN_EXCHANGES` (2), `LONG_SHORT_TIER2` (false), `LISTINGS_ENABLED` (true), `UNIVERSE_LISTING_DAYS` (7), `LISTING_RETENTION_DAYS` (90), `LEAD_LAG_ENABLED` (true), `LEAD_LAG_MIN_MOVE_PCT` (0.3), `LEAD_LAG_WINDOW_SEC` (10), `LEAD_LAG_RETENTION_DAYS` (30). Engine: `TELEGRAM_LISTINGS_*`, `TELEGRAM_WHALES_*`, `TELEGRAM_LEAD_LAG_*`.

Migration `20261212090000_phase4`: `instrument_listings`, `lead_lag_moves`.

### Tests

- Analytics: `whales.test.ts` (position changes valued by size, flips, liquidation distance), `lead-lag.test.ts` (mid at a time, crossing intervals from unchanged updates, provable vs unprovable leads, statistics with solo moves).
- Connectors: `parseClearinghouseState` on the recorded payload.
- Collector: `addTier2` (5), listings diff, tracker and universe join (8), `LeadLagDetector` (leader, late follower, corrected timing, storage, cool-down, small moves, provable lead from unchanged updates, follow-ups inside the detection window).
- Engine: scope groups (3), Activity `requireFlowMetric`, `viewForTiers` (2), `listings.test.ts` (5, including a ticker collision), `whales.test.ts` (3), `lead-lag.test.ts` (4, including the Spread note and a snapshot feed between updates).
- API: `/api/lead-lag` (auth, clamped period, validation).
- Full run on 2026-12-11: 686 passed, 8 skipped (live tests); typecheck clean.

### Phase 4 deployment status

**Deployed and checked live on 2026-12-11** on the development PC, which is now the only live system (owner, 2026-12-11). Migration applied, `prisma migrate diff` against the database shows no difference.

- Universe: about 185 instruments per exchange with tier 2 (Hyperliquid 110, OKX 147), all fresh, all connections open.
- Listings: first lists stored as `seeded` (4,150 instruments, none announced).
- Whales: 133 wallets watched after an hour, no Hyperliquid 429s, open/increase and near-liquidation signals recompute exactly (`npm run verify`).
- Lead-lag: about 1,800 moves in the first 70 minutes, which showed the feed-interval bias above (fixed).
- `npm run verify`: all hard checks passed; cross-exchange prices within 0.8 %; every stored signal of the first seven bots and the whale signals recompute exactly.
- Still open: Telegram for the three new bots (tokens not set), the Liquidations and Carry bots ("chat not found": the bots are not members of the group), and the Phase 4 accept (Telegram volume inside the daily budget) after a day of running. High-importance signals already go past the budget (Funding 28/20, Open Interest 22/20 in 24 h), which the budget rules allow.

### Fixes from the live check (2026-12-11)

- **Engine tick blocked by order-book requests.** The runner awaited each scanner in turn, so Spread's order-book requests (1–5 s, up to 11 s) held up the 1-second scanners: Fair Price and Lead-lag ran about every 2 s, with gaps up to 6 s. A scanner whose evaluation waits for I/O (Spread, Carry, Open Interest) now finishes in the background, one evaluation in flight per scanner, and its results reach the signal engine in order. After the fix both run every second.
- **Activity CPU.** It built rolling sums over every 5-minute bucket of 8 days for each instrument and metric (600–850 ms of blocked event loop every 30 s with tier 2); it now reads only the few hundred points its same-time-of-day sample needs (`rollingSumAt`, `rollingRangePctAt`, `absLagChangePctAt`, `sameTimeOfDayAt`): about 230 ms.
- **Signals keyed by exchange symbols after a Redis restart.** Redis keeps no data across a restart, and the collector wrote the universe and the instrument list only when the universe changed (daily). An engine running in between grouped nothing by coin: Open Interest opened signals keyed `asset:ADA-USDT` and so on and sent 5 high-importance messages again (TRX, ADA, ETH, UNI on 2026-12-11 when a rebuild recreated Redis). Now the collector checks every 5 s and writes both again when they are missing, and the engine evaluates nothing (open signals left as they are, warning "not running: …" in every bot's status) while either is missing (`MarketView.unusable`).
- **Binance weight per IP.** Each process (collector, engine, API) has its own limiter at 80 % of 2,400 weight per minute, but Binance counts per IP; at start-up the collector's history backfill and the engine's order books together drew 429s. The REST client now reads `X-MBX-USED-WEIGHT-1M` [D] on every Binance response and holds all requests of that process until the next minute (+1 s) once the IP's usage reaches 85 % (`usedWeight` in `public-rest.ts`, used by the connector too). Binance windows are assumed to restart on the clock minute [?]; if they do not, the next response pauses again.
- **Lead-lag** feed-interval bias and follow-up window (see 4.4); **Listings** ticker collisions (see 4.2).
- `npm run verify` now recomputes Listings (premium), Whales (change kind and sign, liquidation distance) and Lead-lag (value, direction, laggard seen unmoved after the move) signals, and says "not checked by this tool" for Crowd instead of "no signals to check".

### Not done in Phase 4 and why

- **4.5 combined signals**: owner's decision.
- **OKX `instruments` push** for listings: needs a recorded payload; the 15-minute re-sync covers it.
- **Bulk-REST tier-2 fallback and per-tier ranking**: not needed at 100 tier-2 coins (see 4.1).
- **Whale watch list persistence**: rebuilt from the trade stream after a restart; events during downtime are not reported.
