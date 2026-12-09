# Stage 7 — Improvements: noise, measurement, accuracy, new data

Stage 7 follows the implementation prompt of 2026-12-09 ("Market Terminal — Implementation Prompt"). Its goals: cut signal noise, measure whether signals work, make the five bots find real inefficiencies, and add free data sources and bots. Work goes phase by phase (0 → 4); this file has one section per phase.

Owner answers that shape the work (2026-12-09): the live system runs only on the development PC for now (no server yet), so Phase 1 starts without waiting for the 24 h server soak; the default position size becomes $1,000; Claude does not commit (one branch per phase, `stage-7/phase-N-<name>`, committed by the owner).

Evidence tags as elsewhere: [L] live, [D] documented, [O] observed but undocumented, [?] unverified.

## Phase 0 — Foundation

Branch `stage-7/phase-0-foundation`.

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
