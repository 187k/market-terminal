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
| One-minute candles | `CANDLE_RETENTION_DAYS` | 7 days |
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
