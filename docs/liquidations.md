# Liquidations page

The dashboard's **Liquidations** tab (`#/liquidations`) shows forced liquidations of perpetual positions in the style of Coinglass: what the exchanges reported, and an estimate of where open positions would be liquidated.

Added on 2026-11-22 at the user's request. The user chose (2026-11-22): build the Liquidation Level and Heatmap views as a clearly labelled estimate; cover the 100 monitored coins; keep 7 days for the estimate (it reads the per-minute snapshots) and 30 days of reported liquidations; no Telegram alerts for now.

The page has three views. The first shows **real data**; the other two show an **estimate**, and every part of them says so.

| View | URL | Content |
| --- | --- | --- |
| Overview | `#/liquidations` | Liquidations reported by the exchanges: totals, history, by exchange, by coin, latest |
| Heatmap (estimate) | `#/liquidations/heatmap/<coin>/<range>` | Estimated liquidation levels over time (price × time), with the current levels beside it |
| Level map (estimate) | `#/liquidations/map/<coin>/<range>` | Estimated liquidation value per price level now, stacked by exchange, and its cumulative sum from the current price |

## 1. Reported liquidations (Overview)

### What is on the page

| Part | Content |
| --- | --- |
| Summary bar | Liquidated value in the last 1 h, 4 h, 12 h and 24 h with the long / short split; the largest single liquidation of the last 24 h |
| Notes | Data problems and limits: how long data has been stored, feeds not connected right now, sampled feeds, exchanges without a feed |
| Liquidations over time | Shorts liquidated above the zero line (green), longs below (red), one shared scale; 12 h (15-min bars), 24 h (30 min), 7 d (4 h), 30 d (1 day); all coins or one coin. Periods in which nothing was recorded are hatched: their totals are unknown, not zero |
| By exchange | Per exchange for the chosen window: total and share, longs, shorts, long / short bar, **Recorded** (share of the window in which the feed was connected throughout) and the feed type (`all`, `sampled`, `no feed`); hover a row for the source and evidence |
| Latest liquidations | The newest 100 (40 shown, filter by minimum value), with coin, exchange, side, reported price and value |
| By coin | Sortable: 1 h, 4 h, 12 h, 24 h, longs and shorts 24 h, long / short bar, count, exchanges. A click opens the coin's estimated heatmap |

A **long** liquidation is a long position closed by force (a forced sell); a **short** liquidation is a forced buy. Values are price × size in USDT.

### Where the data comes from

The collector subscribes to each exchange's public liquidation stream for the tracked (universe) instruments, alongside its existing streams, and stores every event in PostgreSQL (`liquidations`) in batches every 2 s.

| Exchange | Stream | Coverage | Side | Price reported | Evidence |
| --- | --- | --- | --- | --- | --- |
| Bybit | `allLiquidation.{symbol}` (v5 public linear) | **every** liquidation, pushed every 500 ms | `S` = side of the liquidated position (`Buy` = long) | bankruptcy price | [D] |
| Binance | `!forceOrder@arr` (all symbols, `/market` route), filtered to tracked symbols | **sampled**: only the latest liquidation per symbol in each 1 s window | `S` = side of the liquidation **order** (`SELL` closes a long) | average fill price `ap`, size = filled `z` | coverage [D]; side [L] |
| Bitget | UTA public `liquidation` topic (`wss://ws.bitget.com/v3/ws/public`, `instType: usdt-futures`, no symbol = all), filtered to tracked symbols | **sampled**: once per second, only the largest liquidation per symbol and side | `side` = liquidated position (`buy` = long) | liquidation price; `amount` is the value in USDT, size = amount ÷ price | [D] |
| OKX | `liquidation-orders` (`instType: SWAP`, all swaps), filtered to tracked instruments (added Stage 7, Phase 3) | **sampled**: at most one liquidation per contract per second | `posSide` = liquidated position (`long` / `short`; in net mode the order side: `sell` = a long) | bankruptcy price; size = contracts × ctVal | [D]; replays on subscribe dropped [O] |
| Gate | `futures.public_liquidates` (per tracked contract) | **every** liquidation order, batched per contract each second | no side field; the sign of `size` is the order direction (negative = sell = a long was liquidated) | liquidation order price; size = contracts × `quanto_multiplier` | coverage [D]; side [L] |
| MEXC | — | no public liquidation feed in the futures API documentation (checked 2026-11-22) | | | [?] |
| BingX | — | no public liquidation feed in the swap API documentation (checked 2026-11-22) | | | [?] |
| Hyperliquid | — | none: public trades carry no liquidation flag; liquidations appear only in per-wallet subscriptions | | | [D] |

Bitget's classic v2 API (used for its market data) has no liquidation channel, so the connector opens one extra connection to the UTA public socket for this topic only.

**Side conventions checked live (2026-11-22).** For a five-minute cross-check all four feeds were recorded side by side. After a rise, every exchange reported only short liquidations; in the minute BTC fell from 61,327 to 61,064, every exchange reported only long liquidations. Under the mappings above the four agree; with Binance's or Gate's sign reversed they would not. Bybit and Bitget document their side field; Binance and Gate do not.

**Units.** Prices are stored per asset unit (instrument price ÷ multiplier, e.g. 1000PEPE ÷ 1000) and sizes in asset units (× multiplier), so the feed shows comparable prices across exchanges. The value (price × size) is unchanged by the multiplier.

**Coverage ("Recorded").** Totals only count what was received. On every 1 s publish tick the collector samples each exchange's connection state; a minute in which the exchange's connections were open at (nearly) every sample — at least 50 of 60 — is stored in `liquidation_feed_minutes`. The page divides those minutes by the window's minutes. A collector that was stopped, a sleeping PC or a dropped connection lowers the figure; the history chart hatches periods with nothing recorded. Binance and Bitget are additionally **sampled** by the exchange itself, so even at 100 % recorded their figures undercount.

**Coins.** Only instruments of the monitored universe are recorded (the price-checked mapping exists only for them), so totals mean "monitored coins", not the whole market.

## 2. Estimated liquidation levels (Heatmap and Level map)

No exchange publishes where open positions would be liquidated. Coinglass's heatmap and liquidation map are model estimates too. This platform builds its own from the data it already stores. The page labels it **Estimate** everywhere, lists the assumptions under the chart, and keeps it apart from the reported liquidations.

### Model (`estimateLiquidationMap` in `packages/analytics/src/liquidation.ts`)

Inputs: the per-minute snapshots in PostgreSQL (`market_snapshots`) of every instrument of the coin: mark price (÷ multiplier) and open interest (one side, × multiplier), for the chosen range (12 h, 24 h, 3 d or 7 d; the snapshot retention is 7 days).

1. **New positions.** Each rise in open interest between two consecutive minutes is treated as new positions: the same amount long **and** short (every contract has a buyer and a seller), at the average of the two minutes' prices.
2. **Leverage.** New positions are split evenly over the assumed leverage tiers. The page offers three mixes: low (5×, 10×, 20×), mixed (10×, 25×, 50×, 100×, default) and high (25×, 50×, 100×). Tiers above the instrument's published maximum leverage are dropped (if all are above it, the maximum itself is used). Binance (without an API key) and BingX publish no maximum, so all tiers are used there.
3. **Liquidation price** (isolated margin, linear contract, fees and funding ignored), with a maintenance margin rate `mmr` of 0.5 %:
   - long: entry × (1 − 1/L) / (1 − mmr)
   - short: entry × (1 + 1/L) / (1 + mmr)
   A level the price has already passed is not added (it would have been liquidated at once).
4. **Closing.** A fall in open interest closes positions proportionally across all modelled positions. This is also applied across a gap in the snapshots, because at least that much was closed.
5. **Liquidation.** When the per-minute mark price reaches a level, the positions there are removed (long levels sit below the price, short levels above).
6. **Value.** A level's value is its size × liquidation price, in the exchange's quote currency.

Positions opened before the start of the range, or while snapshots were missing, are unknown and not shown. A rise in open interest across a gap of more than 3 minutes is not attributed.

### Output

- **Heatmap:** 200 price steps over a range wide enough for the lowest tier, columns of 3 min (12 h), 5 min (24 h), 15 min (3 d) or 30 min (7 d). Each cell is the estimated value still open at that price at the end of the column, summed over the included exchanges, sent as bytes (0–255 of the 99th percentile; brighter = more, square-root colour scale). Columns without any snapshot are hatched. The white line is the reference price (median over the exchanges of the last mark in each column). On the right: the current estimated levels as horizontal bars (shorts above the price in green, longs below in red).
- **Level map:** the current levels per price step within ±5 / 10 / 20 % (or the whole range), stacked by exchange; below it, a separate chart with the cumulative value from the current price outwards (longs as the price falls, shorts as it rises).
- **Summary:** estimated longs liquidated if the price falls 2 / 5 / 10 %, shorts if it rises 2 / 5 / 10 %.
- **Exchange filter:** each exchange listing the coin can be switched off; the model and charts then use the rest.

### Limits

- It is a model. The leverage of open positions, their entry prices and which positions close are unknown; the defaults are assumptions, and the presets show how much the picture depends on them.
- Levels are cleared by per-minute mark samples; a wick between two samples is not seen, so some levels stay that were in fact liquidated.
- Cross margin, partial liquidations, insurance funds and auto-deleveraging are not modelled.
- Open interest units of Bitget and BingX are inferred, not documented ([docs/stage-3-exchanges.md](stage-3-exchanges.md)); the notes say so when they are included.
- Hyperliquid values are in USDC, the others in USDT; they are added as they are.
- After a restart or a long gap the estimate needs time: only positions opened while snapshots were recorded appear.

## 3. API and delivery

| Endpoint | Notes |
| --- | --- |
| `GET /api/liquidations` | `LiquidationOverviewResponse`: totals per window, exchanges (feed info, coverage, connection state), coins, largest 24 h, latest 100, oldest stored time, notes. Realtime topic `liquidations`, re-read every 2 s while followed (polled every 3 s while the WebSocket is down) |
| `GET /api/liquidations/history?range=12h\|24h\|7d\|30d&asset=` | `LiquidationHistoryResponse`: every bucket of the range with long, short, count and coverage. Cached 15 s; the page polls every 30 s |
| `GET /api/liquidations/levels?asset=&range=12h\|24h\|3d\|7d&preset=low\|mixed\|high&exchanges=a,b` | `LiquidationLevelsResponse`: the estimate. 404 for a coin outside the universe, 400 with `problems` for invalid parameters. Snapshots are read once per coin and range and the result is cached for 60 s (snapshots change once a minute); the page polls every 60 s |

Types: `packages/core/src/types/liquidations.ts`.

## 4. Storage and configuration

| Table | Content | Retention |
| --- | --- | --- |
| `liquidations` | One row per reported liquidation: time, exchange, symbol, coin, side, price and size per asset unit, value, quote | `LIQUIDATION_RETENTION_DAYS` (default 30, minimum 30), purged hourly by the collector |
| `liquidation_feed_minutes` | One row per exchange and minute in which its feed was connected throughout | same |

| Variable | Process | Default | Meaning |
| --- | --- | --- | --- |
| `LIQUIDATIONS_ENABLED` | collector | `true` | Subscribe to and store the liquidation feeds |
| `LIQUIDATION_RETENTION_DAYS` | collector | 30 | Days of reported liquidations kept (the page shows up to 30 days) |
| `MARKET_SNAPSHOT_RETENTION_DAYS` | collector | 7 | Also bounds the estimate's longest range (7 days) |

The leverage presets and the maintenance margin rate are constants in `packages/core/src/types/liquidations.ts` (`LEVERAGE_PRESETS`, `DEFAULT_MAINTENANCE_MARGIN_RATE`); the presets are chosen on the page.

## 5. Code

| Where | What |
| --- | --- |
| `packages/connectors/src/{bybit,binance,bitget,gate}/parse.ts` | `parseLiquidations` / `parseForceOrder` / `parseLiquidates`, tested against recorded payloads (`fixtures/ws-liquidations.json`, re-record with `node tools/record-liquidations.mjs [seconds]`) |
| `packages/connectors/src/*/index.ts`, `registry.ts` | Subscriptions (only when the sink consumes liquidations), `*_LIQUIDATIONS` feed descriptions, `LIQUIDATION_FEEDS` |
| `apps/collector/src/liquidations.ts` | `LiquidationRecorder`: universe mapping, batched writes, coverage minutes, retention |
| `packages/analytics/src/liquidation.ts` | `liquidationPrice`, `allowedLeverages`, `liquidationGrid`, `estimateLiquidationMap`, `quantizeHeat` |
| `apps/api/src/liquidations.ts` | Aggregation (SQL), history buckets, the estimate's inputs and response |
| `apps/web/src/components/LiquidationsPage.tsx`, `LiquidationCharts.tsx` | The page and its charts (SVG; canvas for the heatmap) |
