# HANDOFF — current state of the project

Snapshot date: **2026-11-22** (Stage 6 done on the development PC; the server soak is pending. Added after Stage 6: the view-only terminal, the home Proxmox deployment guide, the home page with a market overview, and the Liquidations page). This file describes where the project stands now. Permanent working rules are in [CLAUDE.md](CLAUDE.md). The full specification is [prompt.md](prompt.md). Design detail is in [README.md](README.md) and [docs/](docs/). Update this file when the state changes.

> **Stage 8 (2027-01-01): demo trading on virtual accounts.** Phases 0–4 are committed (Live tab `#/live`, backtest `npm run sim:backtest`). Phase 5 (spot on Bybit, Binance and OKX, strategy A1) is accepted by the owner and runs on the main stack. Afterwards the scene of the Live tab became a board that can be moved and zoomed (§16). Both are uncommitted. Since 2027-01-01 13:58 UTC the main stack runs on the **second PC** (host `qwerty`) with a fresh simulator ledger: the accounts of the first PC (started 2026-12-28) are not there. Only one PC may run the stack, or both post to Telegram. Dump of the second PC's database from before: `backups/mip-laptop-before-stage-8.dump`. Next is phase 6, the second wave: only after the owner's decision on the exploration results. Strategies B4 and C2 are written but not in the registry: they trade only after the owner starts the second wave. Read [docs/stage-8-demo-trading.md](docs/stage-8-demo-trading.md) (§15–16 for the Live tab, §17 for the backtest, §18 for spot and A1) and [docs/Problem-Solution.md](docs/Problem-Solution.md) first. The sections below describe Stages 1–7.

## 1. Purpose

The project is the "Crypto Market Intelligence Platform" from `prompt.md`:

- It collects real-time market data for USDT/USDC perpetuals from eight exchanges: Bybit, Binance, MEXC, Hyperliquid, Bitget, BingX, Gate and OKX (OKX since Stage 7, Phase 3).
- It normalises that data into one model.
- Twelve scanners look for market situations (five original ones, four added in Stage 7, Phase 3, three in Phase 4).
- Each scanner posts to its own Telegram bot.
- Everything is shown in a dark web dashboard.

**It is an analytical tool only.** It never places, changes or cancels orders. LONG / SHORT / BUY / SELL describe an observed situation and are not trading recommendations.

### Scope decisions (user, Stage 1, 2026-11-16)

| Topic            | Decision                                                                       |
| ---------------- | ------------------------------------------------------------------------------ |
| Dashboard access | Single local user; credentials in `.env`                                       |
| API keys         | Read-only keys, supplied by the user in `.env` (none are set yet)              |
| Universe         | The 100 largest crypto assets by CoinGecko market cap (configurable)           |
| Spread scanner   | Perp–perp only; spot is out of scope, so deposit/withdraw status is not needed. (Stage 8 uses spot for strategy A1 only, on one exchange.) |
| Instruments      | Crypto only; TradFi / RWA / stock / forex perps are excluded                   |
| Hosting          | A server from which all seven exchanges are reachable                          |
| Telegram         | One forum chat, five topics, one bot per topic                                 |

## 2. Development stages (from `prompt.md` §8)

| Stage | Content                                                                                              | State                                                                                            |
| ----- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 1     | API analysis, availability table, architecture, plan                                                 | Done: [docs/stage-1-analysis.md](docs/stage-1-analysis.md)                                       |
| 2     | Monorepo, backend/frontend skeletons, Postgres, Redis, Docker Compose, logging, connector base layer | Done                                                                                             |
| 3     | Seven exchange connectors, universe, live state with freshness and validation                        | Done: [docs/stage-3-exchanges.md](docs/stage-3-exchanges.md)                                     |
| 4     | Five scanners, signal lifecycle, Telegram notifier                                                   | Done: [docs/stage-4-scanners.md](docs/stage-4-scanners.md)                                       |
| 5     | Full dashboard: WebSocket push, settings editor, filters, history, detail views                      | Done: [docs/stage-5-dashboard.md](docs/stage-5-dashboard.md)                                     |
| 6     | Final testing: soak, load, Telegram live, production config                                          | Done on the dev PC: [docs/stage-6-testing.md](docs/stage-6-testing.md); 24 h server soak pending |
| +     | View-only terminal (chart, order book, trades); home Proxmox deployment guide (user request, 2026-11-20) | Done: [docs/terminal.md](docs/terminal.md), [docs/deployment-proxmox.md](docs/deployment-proxmox.md) |
| +     | Home page: market overview (user request, 2026-11-21; content chosen by the user) | Done: [docs/home.md](docs/home.md) |
| +     | Liquidations page: reported liquidations, estimated heatmap and level map (user request, 2026-11-22, "like Coinglass") | Done: [docs/liquidations.md](docs/liquidations.md) |
| 7     | Improvements (implementation prompt 2026-12-09): noise reduction, outcome tracking, bot accuracy, new data and bots; phases 0–4 | All work on branch `stage-7/main`. Phase 0, 1A (noise controls) and 1B (outcome tracking, Spread paper P&L, `/api/performance`, Performance tab) committed by the owner; 1C (OI backfill, funding settlements, 1-minute candles, daily partitions and roll-up) committed; Phase 2A (adaptive thresholds: robust z-scores from stored history; Open Interest bot with z-scores, ΔOI ÷ volume, CVD, liquidations, all-exchange change; book quotes stored for 2B) done on the dev PC, uncommitted; 2B Fair Price next: [docs/stage-7-improvements.md](docs/stage-7-improvements.md) |

## 3. Architecture (as built)

```
exchanges ──WS/REST──▶ collector ──▶ Redis ◀── engine (5 scanners → signals → Telegram)
                           │           ▲          │  also: on-demand order books (REST),
                           ▼           │          │  Hyperliquid userTwapHistory (WS)
                       PostgreSQL ◀── api (Fastify) ◀──▶ web (React, nginx in Docker)
```

| Process     | Main files                                                                                                                            | Does                                                                                                                                                                                                                                                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `collector` | `apps/collector/src/main.ts`, `market-state.ts`, `universe/`, `snapshots.ts`, `trades.ts`, `event-writer.ts`, `overview.ts`          | Runs the connectors under a supervisor and builds the universe. Keeps every field's live value with freshness and validation. Every 1 s it publishes snapshots and health to Redis. Writes per-minute snapshots and connection events to Postgres. Forwards trades to a Redis Stream. Persists exchange bans in Redis. History jobs (`history/`): OI backfill, funding settlements, 1-minute candles, daily partitions and roll-up. Polls CoinGecko for the home page every 2 min (`mip:overview`). |
| `engine`    | `apps/engine/src/main.ts`, `runner.ts`, `signals.ts`, `notifier.ts`, `scanners/*`, `history.ts`, `trades.ts`, `hl-twap.ts`, `view.ts` | Ticks every 1 s: reads the market view from Redis, runs each scanner on its own interval, and turns candidates into signals. Writes signals to Postgres and Redis and sends them to Telegram. Reloads settings when told to over pub/sub (60 s reload as fallback).                                                    |
| `api`       | `apps/api/src/server.ts`, `auth.ts`, `sessions.ts`, `status.ts`, `markets.ts`, `scanners.ts`, `assets.ts`, `realtime.ts`, `terminal.ts`, `overview.ts` | REST API and the `/ws` realtime WebSocket for the dashboard, with a single-user login and sessions stored in Redis. The realtime hub reads each followed topic once per interval and pushes changes. For the terminal: candles and order books from the exchanges' public REST APIs while an instrument is open (shared limiters, bans shared via Redis), trades from the trade stream. For the home page: CoinGecko figures joined to the universe, and a per-coin perpetual summary from the live snapshots. |
| `web`       | `apps/web/src/*`                                                                                                                      | React dashboard. One WebSocket per session (`realtime.ts`); while it is down every panel polls the matching REST route (2–5 s).                                                                                                                                                                                        |

Shared packages (npm workspaces, in build order):

| Package           | Contents                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@mip/core`       | Shared types (`./types` is browser-safe), zod env schemas (`config.ts`), scanner settings schemas (`scanner-settings.ts`), pino logger with redaction, backoff, shutdown handling           |
| `@mip/bus`        | Every Redis key and channel (`keys.ts`); read/write helpers for market snapshots, instruments, universe, bans, signals, scanner status, trade stream, heartbeats, health; `TradeBuffer` / `TradeFeed` (trade stream reader used by the engine and the API) |
| `@mip/analytics`  | Pure math with no dependencies: `pctDiff`, `median`, `stdev`, `fairPriceMetrics`, `funding24h`, `bestFundingPair`, `sampleAt`, `oiChange`, `oiScenario`, `vwap`, `grossSpreadPct`, `profit`, `applyLastPrice`, `summarizeCandles`, `spreadPct`, `perpAggregate` |
| `@mip/connectors` | Base layer (rate limiter, REST client, managed WS, subscription sharding, base connector, supervisor), one folder per exchange, CoinGecko client (universe ranking, home page coin figures and `/global`, `coingecko/parse.ts`), `DepthFetcher`, `KlineFetcher`, `PUBLIC_REST` |
| `@mip/db`         | Prisma 7 schema, migrations, client factory (`pg` adapter), `signalRowToDto`                                                                                                                |

### Redis (no persistence; everything is rebuilt within seconds)

| Key                                     | Writer               | TTL / size                                             |
| --------------------------------------- | -------------------- | ------------------------------------------------------ |
| `mip:market:<ex>`                       | collector            | 60 s; readers treat a snapshot older than 5 s as stale |
| `mip:instruments`, `mip:universe`       | collector            | —                                                      |
| `mip:health:exchanges`                  | collector            | 10 s                                                   |
| `mip:proc:<name>`                       | each process         | heartbeat every 5 s, TTL 15 s                          |
| `mip:pause:<ex>`                        | collector and engine | until the ban ends                                     |
| `mip:signals:<scanner>`, `mip:scanners` | engine               | scanner status 15 s                                    |
| `mip:trades` (Stream)                   | collector            | MAXLEN ≈ 20,000 batches                                |
| `mip:overview`                          | collector            | 6 h; rewritten every `OVERVIEW_REFRESH_SEC` (120 s); stale after 3 missed polls |
| `mip:sess:<id>`                         | api                  | session TTL (default 168 h)                            |
| channel `mip:events:settings`           | api                  | engine reloads settings                                |
| channel `mip:events:connection`         | collector            | —                                                      |

### PostgreSQL tables (`packages/db/prisma/schema.prisma`)

| Table                | Contents                                                             |
| -------------------- | -------------------------------------------------------------------- |
| `connection_events`  | WS/REST connection state changes                                     |
| `universe_snapshots` | Universe builds; the latest is reused at startup                     |
| `instruments`        | Registry, rewritten on each universe build                           |
| `signals`            | One row per signal lifecycle                                         |
| `scanner_settings`   | Per-scanner JSON settings plus `enabled`                             |
| `market_snapshots`   | 1 row per instrument per minute, fresh values only; retention 7 days |
| `liquidations`       | Liquidations reported by Bybit, Binance, Bitget and Gate (universe instruments); retention 30 days |
| `liquidation_feed_minutes` | Minutes in which each liquidation feed was connected throughout (coverage); retention 30 days |
| `price_alerts`       | Price alerts set in the terminal; fired ones kept `ALERT_RETENTION_DAYS` (30) |

Migrations: `init`, `universe_and_instruments`, `signals_and_settings`, `market_snapshots`, `liquidations`, … (Stage 7), `price_alerts` (2026-12-16, applied to the local database; also adds `signals(asset, firstSeenAt)`).

## 4. Technology stack (versions in use)

- Node.js 22.22 (`>=22.12` required).
- TypeScript 7, ESM (`NodeNext`).
- npm workspaces (not pnpm, although Stage 1 proposed pnpm).
- Backend libraries: Fastify 5 with `@fastify/cookie` and `@fastify/websocket` 11.3.7, ioredis 6, pino 10, zod 4, `ws` 8, grammY 1.46 (the `Api` class only, send-only), Prisma 7.10.1 with `@prisma/adapter-pg`.
- Frontend: React 19 and Vite 8 (no router, no UI library, hand-written CSS).
- Tests: Vitest 5.
- Infrastructure: PostgreSQL 18 and Redis 8 in Docker Compose; nginx 1.29 serves the web build.
- No ESLint, no CI and no git hooks are set up. Prettier is the only formatter or linter.

## 5. Implemented features

**Data layer (Stage 3)**

- Seven connectors.
  - Each has a pure `parse.ts`, an `index.ts` that declares its capabilities and wires REST and WS, recorded real `fixtures/`, and tests that replay them end to end.
  - The field-by-field availability table is in `docs/stage-3-exchanges.md` §2.
- A normalised 12-field model. Each value is a `Field<T>`, either available or unavailable with a reason.
- Per-field freshness rules, connection-aware staleness, validation, and out-of-order protection within one connection.
- Universe: CoinGecko ranking with excluded categories, multiplier-aware mapping (`1000PEPE`, `kPEPE`) and a price-agreement check. It is stored in Postgres and has fallbacks.
- Rate limiting:
  - limiters are shared per exchange
  - Retry-After is honoured
  - bans persist across restarts via Redis
  - the engine and collector share ban state
- Live recovery test: all seven exchanges reconnected within 0.8–2.9 s. Two soaks (45 min and 24 min) passed.

**Scanners (Stage 4).** Formulas, defaults and message contents are in `docs/stage-4-scanners.md`.

| Scanner       | Interval | Notes                                                                                                                                                         |
| ------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fair Price    | 1 s      | last vs mark; executable-edge check against the book; risk level                                                                                              |
| Open Interest | 30 s     | 5 m / 30 m / 1 h / 4 h windows from per-minute snapshots; four price/OI scenarios                                                                             |
| Funding       | 15 s     | normalised to 24 h with each contract's real interval; extremes plus cross-exchange arbitrage pairs; last settled rate is observed from history               |
| Spread        | 2 s      | perp–perp; VWAP from on-demand order books; both taker fees and funding over the holding period; "preliminary" label; 5 % quarantine for implausible gaps     |
| TWAP / DCA    | 15 s     | Hyperliquid exchange-confirmed TWAPs (zero-hash slices plus `userTwapHistory`, up to 10 wallets); heuristic detector on all exchanges with a confidence score |

- Signal lifecycle: confirm → active (edits throttled) → resolved → cooling, with reopen inside the cooldown. Signals are restored from Postgres after a restart (7-day window, up to 5,000 rows), so nothing is announced twice.
- Telegram notifier:
  - one bot per scanner, posting with `message_thread_id`
  - paced at 1 message per 1.1 s and 18 per minute per bot
  - waits for `retry_after` on 429
  - merges pending edits and ignores "message is not modified"
  - checks tokens with `getMe`
  - a 401 or "chat not found" disables that bot with a reason
- Every scanner setting is stored in Postgres, validated with zod, editable through the API and applied within about 1 s.

**API routes** (all require a session except health and login):

- `GET /api/health`
- `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`
- `GET /api/system/status`, `GET /api/system/events?limit=`
- `GET /api/markets/:exchange`, `GET /api/universe`
- `GET /api/overview` (CoinGecko coin figures and global stats), `GET /api/overview/perps` (per-coin perpetual summary)
- `GET /api/scanners`
- `GET /api/signals?scanner=&status=active|resolved&asset=&exchange=&limit=&before=`, `GET /api/signals/live`
- `GET /api/assets/:asset` (coin details)
- `GET /api/scanners/:id/settings` (with defaults and JSON Schema), `PUT /api/scanners/:id/settings` (nested objects merged)
- `GET /api/terminal/:exchange/:symbol?interval=`, `GET /api/terminal/:exchange/:symbol/candles?interval=&limit=&before=`, `GET /api/terminal/:exchange/:symbol/context?interval=&from=&to=&origin=&scope=exchange|all`
- `GET /api/notifications`, `GET /api/alerts`, `POST /api/alerts`, `DELETE /api/alerts/:id`
- `GET /api/liquidations`, `GET /api/liquidations/history?range=&asset=`, `GET /api/liquidations/levels?asset=&range=&preset=&exchanges=`
- `GET /ws` (realtime topics: `status`, `scanners`, `signals`, `events`, `markets:<ex>`, `asset:<code>`, `terminal:<ex>:<symbol>:<interval>`, `overview`, `perps`, `liquidations`, `notifications`, `alerts`)

**Dashboard (Stage 5).** Details in `docs/stage-5-dashboard.md`.

- Login page; process badges; a **live / connecting / polling** badge for the WebSocket.
- Five scanner windows: status, key metrics (active, 24 h, checked, Telegram), warnings, main signals, latest updates, and **Filters / Settings / Details** buttons.
- View filters per window (exchange, pair, min 24 h turnover, scanner-specific min size), saved in the browser.
- Detailed view per scanner: sortable Active table with expandable per-scanner details, paginated History (server-side exchange/asset filter), Settings editor built from the JSON Schema.
- Coin view: live values on every exchange, open and recent signals, 24 h mark/OI sparklines.
- Exchange connection table with problems, connection event log, sortable market table with links to the coin view.
- Responsive down to phone width (checked at 375 px).

**Terminal (2026-11-20).** Details in `docs/terminal.md`.

- Page `#/terminal/<exchange>/<symbol>/<interval>` (hash routing; top-bar tabs Dashboard / Terminal; links from the market table and the coin view).
- TradingView Lightweight Charts 5.2.1 (Apache-2.0, attribution logo kept): candles and volume, 8 intervals, mark and index / oracle lines, log scale, crosshair legend, local-time axis, older pages on scroll.
- Header with live values and 24 h figures (last 24 hourly candles), exchange tabs with each exchange's last price, order book (12 levels, cumulative bars, spread), trades of at least `TRADES_MIN_NOTIONAL_USD` with Hyperliquid TWAP slices marked.
- View only: no order entry; a disclaimer on the page.

**Chart context and notification centre (2026-12-16, user request).** Details in `docs/terminal.md` §8 and `docs/notifications.md`. Uncommitted.

- Terminal chart: bot-signal markers (grouped per candle and scanner, Telegram-only filter) and reported-liquidation markers per candle; EMA ×3, anchored VWAP, RSI pane, volume SMA, computed in the browser with `@mip/analytics/indicators.ts`; panes for OI, ΔOI, CVD, funding and long / short, for one exchange or all exchanges (`buildPanels` in `@mip/analytics/terminal-panels.ts`; OI sum leaves out BingX and OKX; partial sums faded with a count). The route takes a time and a signal id (`#/terminal/<ex>/<sym>/<iv>/<time>/<signalId>`) and scrolls there.
- API `terminal-context.ts`: reads `market_snapshots`, `trade_flow_1m`, `market_bars`, `long_short_ratios`, `liquidations` and `signals` with `date_bin` aligned to the chart's candles; never an exchange. 7–180 ms per request against the local database.
- Notification centre (bell in the top bar): signals of the last 24 h, fired price alerts, exchange / process state changes seen while the page is open; settings per browser (signal filters by Telegram, importance, coin and scanner; pop-ups, sound, desktop notifications). Clicking an item opens the terminal at that candle.
- Price alerts: set in the terminal (**Alert**), stored in `price_alerts`, checked by the API every second against the fresh last price (`startAlertWatcher`), drawn as dashed lines; dashboard only, not Telegram. `ALERT_RETENTION_DAYS` (default 30) for fired alerts.
- The web app now imports `@mip/analytics` (Vite alias to its source) so the chart uses the bots' formulas.
- Checked on 2026-12-16 in the browser (local dev API and web against the Docker database, throwaway login): markers, indicators, all panes for one exchange and all exchanges, marker hover, the bell, tabs and settings, an alert created in the terminal (line on the chart), an alert firing within a second and opening the terminal at its time, a signal opening the terminal with its marker enlarged. The two test alerts were deleted. Docker api and web rebuilt on 2026-12-16 08:24 UTC (migrations up to date); the new routes answer 401 without a session through nginx. **Not done:** logging in to `localhost:8080` itself (the real password was not used).

**Liquidations page (2026-11-22).** Details in `docs/liquidations.md`. User choices: the Liquidation Level and Heatmap views as a labelled estimate; the 100 monitored coins; 7 days for the estimate and 30 days of reported liquidations; no Telegram alerts for now.

- Top-bar tab **Liquidations** (`#/liquidations`) with three views: Overview (reported), Heatmap (estimate), Level map (estimate).
- **Reported liquidations:** the collector subscribes to Bybit `allLiquidation.{symbol}` (every liquidation), Binance `!forceOrder@arr` (sampled: latest per symbol per second), Bitget UTA `liquidation` on `wss://ws.bitget.com/v3/ws/public` (sampled: largest per symbol and side per second) and Gate `futures.public_liquidates` (every order). MEXC, BingX and Hyperliquid publish none. Side conventions were checked live on 2026-11-22 (all four agree in rising and falling minutes; Binance and Gate do not document theirs). Stored in `liquidations` in 2 s batches with price and size per asset unit; per-minute feed coverage in `liquidation_feed_minutes` (feed connected at 50+ of 60 samples).
- Overview: totals 1h / 4h / 12h / 24h with long / short split, largest 24 h, history chart (shorts above, longs below, unrecorded periods hatched; 12h / 24h / 7d / 30d, all coins or one), by exchange (with Recorded % and feed type), latest liquidations (minimum value filter), sortable by-coin table.
- **Estimate** (`estimateLiquidationMap`, `@mip/analytics`): from per-minute mark and open interest in `market_snapshots`, each OI rise = new long and short positions at that minute's price, split evenly over a leverage preset (low 5/10/20, mixed 10/25/50/100, high 25/50/100; tiers above the instrument maximum dropped), isolated margin, 0.5 % maintenance margin; OI falls close proportionally (also across gaps); levels cleared when the per-minute mark reaches them. Heatmap (canvas, 200 price steps, current levels on the right) and level map (stacked by exchange, cumulative chart below). An "Estimate" banner and the assumptions are shown with the charts.
- Checked on 2026-11-22: all API routes against the real database (local dev API, throwaway login via curl); the page rendered from saved real responses in a temporary local preview (removed afterwards) at 800 px and 375 px (no horizontal page scroll), heatmap and level-map tooltips, no console errors from the page. Docker collector, api and web rebuilt; the new routes answer 401 without a session through nginx. **Not done:** logging in to the page itself, either on the dev server (the permission check blocked reading the throwaway password) or on `localhost:8080` (the real password was not used).

**Home page (2026-11-21).** Details in `docs/home.md`.

- The dashboard opens on **Home** (`#/`); the scanner windows moved to `#/dashboard`. Top-bar tabs: Home / Dashboard / Liquidations / Terminal.
- Market bar (total cap and 24 h change, volume, BTC / ETH dominance, CoinGecko Fear & Greed [O], perpetual OI, turnover and median funding); 20 coin cards in the style of the user's screenshot (price, 24 h and 7 d change, 7-day area chart, market cap, volume, median funding, OI and its 24 h change, freshness dot and age); top movers (1h / 24h / 7d); scanner states, latest signal updates and exchange states; market map (treemap by market cap, coloured by change); sortable table of all 100 coins with spot and perpetual columns.
- Checked in the browser on 2026-11-21 (local dev API and web against the rebuilt Docker stack, throwaway test login): desktop 1440 px and phone 375 px (no horizontal scroll), WebSocket `live`, card click opens the coin view, `#/dashboard` unchanged, no console errors after login. Production images rebuilt; `/api/overview` and `/api/overview/perps` answer 401 without a session through nginx. **Not done:** logging in to `localhost:8080` itself (the real password was not used).

## 6. Project structure

```
apps/
  collector/src/   main.ts, market-state.ts, snapshots.ts, trades.ts, event-writer.ts, overview.ts, liquidations.ts,
                   universe/{select,service}.ts
  engine/src/      main.ts, runner.ts, signals.ts, notifier.ts, format.ts, store.ts, settings.ts, view.ts,
                   history.ts, trades.ts, hl-twap.ts, scanners/{types,fair-price,open-interest,funding,spread,twap}.ts,
                   fixtures/market-view.json
  api/src/         main.ts, server.ts, auth.ts, sessions.ts, status.ts, markets.ts, scanners.ts, assets.ts, realtime.ts,
                   terminal.ts, overview.ts, liquidations.ts
  web/src/         App.tsx, api.ts, hooks.ts, realtime.ts, route.ts, filters.ts, signalView.tsx, format.ts, treemap.ts,
                   styles.css, components/{DashboardPage,HomePage,CoinCard,Heatmap,ScannerWindow,ScannerDrawer,
                   SignalDetails,SettingsForm,FilterBar,AssetDrawer,Drawer,SortableTable,ExchangePanel,MarketPanel,
                   EventsPanel,LoginPage,Badge,TerminalPage,CandleChart,OrderBook,LiquidationsPage,
                   LiquidationCharts}.tsx
packages/
  core/src/        config.ts, scanner-settings.ts, logger.ts, backoff.ts, process.ts, time.ts,
                   types/* (signal-data.ts holds the scanner payloads stored in SignalDto.data)
  bus/src/         keys.ts, redis.ts, heartbeat.ts, health.ts, market.ts, signals.ts, trades.ts, trade-feed.ts, overview.ts
  analytics/src/   basic.ts, fair-price.ts, funding.ts, open-interest.ts, spread.ts, candles.ts, perps.ts, liquidation.ts
  connectors/src/  base/*, supervisor.ts, registry.ts, public-rest.ts, coingecko/, depth/, klines/, test-support/,
                   {bybit,binance,mexc,hyperliquid,bitget,bingx,gate}/{parse.ts,index.ts,fixtures/,*.test.ts},
                   live.test.ts (opt-in), trades.test.ts, liquidations.test.ts
  db/              prisma/schema.prisma, prisma/migrations/, prisma.config.ts, src/{index,signals}.ts
tools/             dev.mjs, record.mjs, record-klines.mjs, record-trades.mjs, record-view.mjs, record-coingecko.mjs,
                   record-liquidations.mjs, test-live.mjs
docker/nginx.conf  serves the web build and proxies /api and /ws to the api service
docs/              stage-1-analysis.md, stage-3-exchanges.md, stage-4-scanners.md, stage-5-dashboard.md,
                   stage-6-testing.md, deployment.md, deployment-proxmox.md, terminal.md, home.md
docker-compose.prod.yml, docker/Caddyfile, docker/backup.sh   production override (HTTPS, backups, log rotation)
tools/verify-live.ts, tools/soak.ts   read-only live verification and soak monitor (npm run verify / soak)
```

## 7. Current runtime state (checked 2026-11-18 about 05:55 local, UTC+7; Git, Docker and tests updated 2026-11-22 19:50)

- **Git:** `main` has the user's commits ("v1", then two "terminal" commits that include the terminal and the Proxmox guide) and a GitHub remote `origin`. The user committed the home page ("main page"); the **Liquidations page is uncommitted** in the working tree (the migration `20261122122445_liquidations` is already applied to the local database). `.env` is gitignored. Claude has not committed anything.
- **Docker stack** (`docker compose --profile app`, local, without the production override): collector, api and web rebuilt with the Liquidations page on 2026-11-22 (collector 19:33 local, api and web 19:50); reported liquidations are stored from 12:33 UTC that day, and within minutes all four feeds were recording with full coverage. Before that: collector, api and web rebuilt with the home page on 2026-11-21 04:18 (the collector's first CoinGecko poll returned 100 coins and the global stats); engine rebuilt with the terminal on 2026-11-20 21:23; postgres and redis unchanged. The `market_snapshots` history starts at 2026-11-20 13:00 UTC, so the home page's OI 24 h change appears from about 13:00 UTC on 2026-11-21. The dashboard is on `http://localhost:8080`. The engine restarted cleanly on the moved `TradeFeed` (251 signals restored, 333k trades replayed). API memory 89 MB.
- **Exchanges:** all seven `ok` and fully fresh, **including MEXC**: the user added WARP split-tunnel host exclusions for `contract.mexc.com` and `api.mexc.com`, and they apply to Docker Desktop containers (verified, 88/88).
  - Binance: the collector was restarted at 04:06 during a 418 ban on the shared WARP IP. It waited, sending nothing, until the ban ended at 05:45:49 and was `ok` again by 05:46:20 (87/87), by itself.
- **Telegram works.** All five bots are administrators of the forum group "Infinitick". The user replaced the TWAP bot (the old one returned 502 for every call). From 03:56 to about 05:55: 39 messages sent, 0 failed (open interest 10, funding 4, spread 2, TWAP 23). That includes edits after significant changes and "resolved" edits. **Not yet seen:** a fair-price message (no fair-price signal since the fix), so that topic ID is unconfirmed.
- **`.env`** (names only; values must never be printed): Telegram chat ID (corrected; the old value is kept as a comment), five tokens and five topic IDs. No exchange keys, no CoinGecko key, no MEXC overrides. `POSTGRES_PASSWORD` is the default `mip`, and `COOKIE_SECURE=false`; the API warns about both, which is fine locally.
- **Tests:** 400 passed and 7 skipped (opt-in live tests), in 49 files. `npm run typecheck` and `prettier --check .` are clean.
- **Soak on this PC** (04:09–05:54, `docs/stage-6-testing.md` §5): no sampling gaps; six exchanges `ok` in 210/210 samples; no process restart (except a deliberate API restart); no stalled scanner; `/api/health` p50 6 ms. **Collector memory rose 154 → 318 MB**, at a slowing rate (127 → 44 MB/h with constant instruments). Engine, API and PostgreSQL levelled off. Likely heap warm-up, but this must be confirmed on the 24 h server soak.
- **Dev network:** Cloudflare WARP (consumer client 2026.7, mode `Warp`); split tunnel excludes the default private ranges plus the two MEXC hosts. The PC slept from 01:03 to 02:43 (100-minute gap in the snapshots). The quirks are listed in CLAUDE.md.

## 8. Recent changes and decisions (with reasons)

| Decision                                                                                                                                             | Reason                                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chart indicators are computed in the browser from the chart's candles with `@mip/analytics`, and the web app imports that package (2026-12-16) | The user asked that the chart's formulas match the bots'. The package is pure and browser-safe, so sharing it is safer than a copy. |
| All-exchange OI on the chart is a partial sum with a count when some exchanges have no value; BingX and OKX are left out | Only Bybit, Binance and Gate are backfilled, so a strict sum would be empty most of the time; the count and fading make the partial sum visible instead of passing for a total. BingX and OKX OI sides are not confirmed. |
| Price alerts are checked by the API (every second, live Redis prices) and shown only in the dashboard | The API already reads live prices and holds the session; no new process. A Telegram alert bot is a possible follow-up. |
| Media page (2026-12-15): public Telegram channels as tiles in sections (tabs) and subcategories; the API reads `t.me/s/<channel>` (undocumented page [O]) and the dashboard draws the posts; layout in Postgres, edited on the page; a bulk "Add channels" bar ([docs/media.md](docs/media.md)). Groups (`@hunter_ovrtk` topics, `@forum_indonesia`) and `@maxshitpostit` (preview off) cannot be read | Telegram refuses framing (`X-Frame-Options: SAMEORIGIN` [L]) and has no web preview for groups; reading those would need a logged-in Telegram account. User choices 2026-12-15 |
| Liquidation Level / Heatmap are built as a **model estimate** from stored per-minute open interest and mark price, labelled "Estimate" everywhere, with the assumptions listed | No exchange publishes where open positions would be liquidated (Coinglass's maps are models too); user choice 2026-11-22 |
| Every OI rise counts as the same amount of new longs **and** shorts; leverage tiers split evenly; tiers above the instrument maximum dropped | OI is one side and every contract has both a buyer and a seller, so no long/short split has to be assumed. Maximum leverage is real data where published |
| A fall in OI is applied across snapshot gaps; a rise is not; columns without snapshots are hatched, never painted | A fall proves at least that much closed; when and where a rise happened during a gap is unknown |
| Reported liquidations are stored per event in Postgres with per-minute feed coverage (`liquidation_feed_minutes`) | Totals must say how much of a window was actually recorded; a sleeping PC or a dropped feed would otherwise read as "no liquidations" |
| Binance and Bitget liquidation figures are labelled **sampled** | Both exchanges push at most one liquidation per symbol (and side) per second, so their totals undercount |
| Bitget liquidations come from its UTA (v3) public socket, one extra connection with one all-market topic | The classic v2 API used for Bitget's market data has no liquidation channel |
| Liquidation history and coverage use raw SQL (`date_bin`, `FILTER`) through Prisma tagged templates | Bucketing 30 days of events by time is not expressible in Prisma `groupBy`; parameters stay bound |
| Home page CoinGecko figures are polled by the **collector** (`MarketOverviewPoller`) through the existing CoinGecko client, low priority, no retries, every 120 s, and stored in `mip:overview` | One process and one rate limiter own the keyless CoinGecko budget (≈ 5 calls/min per IP), so the poll can never starve or 429 the universe build; a poll costs 2 calls. |
| CoinGecko coins are matched to the universe by CoinGecko id; a volume-ranked universe gets no coin figures | Tickers are not unique (the universe already ties assets by id for the same reason). |
| A failed CoinGecko poll keeps the last figures with their fetch time and records the error; the API marks them stale after 3 missed polls | Old figures shown as old beat a blank page; nothing is presented as current when it is not. |
| Perpetual figures on the home page (premium, median funding, OI sum and 24 h change, turnover) are computed by the API from the live snapshots, math in `perpAggregate` (`@mip/analytics`) | Reuses the collector's freshness rules; stale exchanges drop out and are named. |
| No perp-vs-CoinGecko "basis"; the premium uses each exchange's own index (Hyperliquid oracle) | CoinGecko's aggregate price is minutes old; comparing it with a live price would show a gap that is not there. |
| The home page's two topics (`overview`, `perps`) are separate | The CoinGecko payload (100 coins with 168-point charts) changes once per poll and is pushed only then; the small perpetual payload changes every few seconds. |
| CoinGecko's Fear & Greed reading is shown only when `/global` sends it, labelled undocumented [O] | Observed on 2026-11-21 but not in the documented schema. |
| No coin logos on the home page | They would make every browser request images from CoinGecko's CDN. |
| Home is the default page (`#/`); the scanner dashboard moved to `#/dashboard` | The user asked for a home page; old `#/` links now open it. |
| Terminal candles and order books are requested by the **API** from the exchanges' public REST APIs, only while an instrument is open, throttled per instrument (book 2 s, newest candles 10 s and at candle close, 24 h figures 60 s) | A WebSocket kline and depth client for seven exchanges would be a large new subsystem; on-demand REST through the shared limiters costs a few requests per minute per open chart and honours bans (`mip:pause:<ex>`). |
| The forming candle follows the live last price between syncs; it never opens a new candle by itself and keeps the exchange's volume | No invented OHLCV: the exchange's own candle replaces it at the next sync. |
| The trade list shows the collector's trade stream (at least `TRADES_MIN_NOTIONAL_USD`), labelled as filtered, instead of polling recent-trade endpoints | WebSocket-sourced and already in Redis; seven more REST endpoints would be needed otherwise. |
| `TradeBuffer` / `TradeFeed` moved from the engine to `@mip/bus`; `PUBLIC_REST` / `createPublicRestClient` extracted from `DepthFetcher` | The API reuses them instead of copying; one place for public REST hosts and limits. |
| A failed order-book refresh shows no book (with the reason); candles already loaded stay | An old book would look current; candles are history and stay true. |
| Hash routing (`#/terminal/…`) and TradingView Lightweight Charts 5.2.1 | No router or server routes needed, shareable links; the library is small (Apache-2.0) and gives the requested TradingView look. |
| Production = base compose + `docker-compose.prod.yml` (Caddy for HTTPS, backup service, log rotation, forced `COOKIE_SECURE`), not a separate stack  | One stack definition; the override only adds what a server needs. Only Caddy is public.                                                                       |
| Backups exclude `market_snapshots` data by default (`BACKUP_INCLUDE_SNAPSHOTS`)                                                                      | Snapshots are a 7-day rolling window that refills by itself and most of the database (47 of 58 MB); settings, signals and the universe are what must survive. |
| Retention: connection events 30 days (collector), resolved signals 90 days with a minimum of 8 (engine), both purged hourly                          | Both tables grew without bound; restarts restore 7 days of signals for cooldowns.                                                                             |
| Telegram retries 5xx and failed connections (3 times: 2, 4, 8 s), never a timed-out request                                                          | A 502 lost messages for good; a timed-out send may have been posted, and a duplicate is worse than a missed edit.                                             |
| Weak production settings produce startup warnings (`apiSecurityWarnings`) instead of refusing to start                                               | Docker sets `NODE_ENV=production` locally too; refusing would break the local stack, which legitimately has no HTTPS.                                         |
| Verification and soak tools import the workspace packages (tsx), and are read-only                                                                   | No duplicated key names or formulas; safe to run on a live server.                                                                                            |
| Realtime: the API re-reads each followed topic every 1–5 s and pushes only changes; each topic carries the same payload as a REST route              | The collector already rewrites Redis every second; a second publishing path would add code without lowering latency. REST stays the fallback.                 |
| WS auth closes the socket with 4401 (no session) or 4403 (foreign Origin) after the upgrade instead of rejecting the handshake                       | Browsers cannot read a failed handshake's HTTP status; a close code lets the dashboard log out instead of retrying forever.                                   |
| The settings form is generated from `settingsJsonSchema()` (zod → JSON Schema); labels and units live in the web app                                 | Types and bounds stay defined once, in `scanner-settings.ts`.                                                                                                 |
| `PUT` settings merges nested objects (`mergeSettings`)                                                                                               | A partial `thresholds` / `takerFees` update used to reset the omitted keys to defaults.                                                                       |
| Signal payload types (`FairPriceData` and the others) moved to `@mip/core/types/signal-data.ts`; the engine re-exports them                          | The dashboard renders them and may only import `@mip/core/types`.                                                                                             |
| `DepthFetcher` fails at once while the exchange's REST is paused, and after 10 s otherwise                                                           | During a Binance ban the spread scanner waited on the paused limiter and blocked the whole engine tick for the length of the ban (found live on 2026-11-18).  |
| A disabled scanner's open signals resolve after `resolveAfterSec`                                                                                    | They stayed "active" for as long as the scanner was off.                                                                                                      |
| Telegram requests time out after 20 s                                                                                                                | grammY's default is 500 s; one hanging `getMe` held up engine startup for minutes.                                                                            |
| A REST snapshot only fills gaps in fields a live WS maintains, and expires after 30 s (`REST_SNAPSHOT_MAX_AGE_MS`)                                   | The 15-min re-sync relabelled stream fields as REST, and they aged out. MEXC looked "fresh" from REST while its WS was down.                                  |
| The out-of-order guard compares timestamps only within one connection                                                                                | REST response time and WS "last changed" time are not comparable; comparing them discarded fresh data.                                                        |
| Change-driven freshness is tracked per connection (`seenAt[conn]`)                                                                                   | One busy stream must not vouch for a silent one.                                                                                                              |
| Binance uses top-5 depth every 500 ms, not bookTicker                                                                                                | bookTicker sent ~1,000 messages/s for 3 symbols.                                                                                                              |
| Exchange bans are persisted in `mip:pause:<ex>` and also honoured by the engine                                                                      | Binance stretched a WARP ban from 81 min to 5.7 h because restarts kept sending requests.                                                                     |
| MEXC REST defaults to the documented `api.mexc.com`; `MEXC_REST_URL` / `MEXC_WS_URL` can override it                                                 | `contract.mexc.com` returns 403 from WARP exits.                                                                                                              |
| Universe startup uses the stored ranking at once and refreshes in the background if it is outdated; the refresh skips connectors that aren't running | CoinGecko keyless 429s blocked collector startup.                                                                                                             |
| Universe price check is against the cross-exchange median and against CoinGecko (50 % tolerance when CoinGecko data is over 1 h old)                 | A stale CoinGecko price rejected a valid mapping.                                                                                                             |
| TWAP progress uses `elapsedPct` plus observed slices while active; the exchange's executed size is used only at a final state                        | Hyperliquid reports execution only when the order finishes; "0 % executed" was wrong.                                                                         |
| The dashboard shows "loading" until the first status response (`engineAlive` / `collectorAlive` are `null`)                                          | It showed "engine down" while loading.                                                                                                                        |
| Per-minute snapshots and candles are partitioned by UTC day (Stage 7, 1C); partitions in schema `partitions`, managed by the collector              | Dropping a day is cheaper than deleting rows, and Prisma does not see the `partitions` schema, so daily changes are not schema drift.                        |
| Hand-written parsers on the hot path; zod only for config, settings and REST                                                                         | About 2,500 updates/s.                                                                                                                                        |
| Signals are processed per evaluation, with deduplication by `key`                                                                                    | One open signal per key; cooldown reopens the same message.                                                                                                   |
| Spread and funding-carry fees are base-tier defaults unless a fee tier was fetched (Stage 7, 2C: Bybit with a read-only key, Hyperliquid with the wallet); defaults are labelled _preliminary_ | Other exchanges' fee endpoints were not verified; no keys are set on the dev PC.                                                                              |

### Stage 7 decisions (owner, 2026-12-09)

- The live system runs only on the dev PC; Phase 1 starts without waiting for the server soak.
- Default `positionUsd` becomes $1,000 (Phase 1/2).
- Claude does not commit; the owner commits. One branch `stage-7/main` for all of Stage 7 (owner, 2026-12-10); no per-phase branches. Origin also still has the old `stage-7/phase-0-foundation` and `stage-7/phase-1-noise-outcomes` branches.
- Phase 1A noise controls: hysteresis, one signal per coin and direction, importance (high = own message with sound), hourly digest for normal signals, 20 own messages per bot per 24 h. Defaults and rules in [docs/stage-7-improvements.md](docs/stage-7-improvements.md#1a-noise-controls). Old per-exchange signal keys are adopted into the coin key on the first run. The first deploy re-sent 7 already-announced signals that became high importance; fixed the same day (an announced signal is now edited, never re-sent).
- Phase 1B outcome tracking: `signal_outcomes` (7 horizons per signal, reasons instead of guesses), `paper_trades` for Spread, `GET /api/performance`, dashboard tab **Performance**. Signals opened before the 1B deploy (2026-12-09 17:25 UTC) are untracked.
- Phase 1C history and storage (collector): exchange OI history backfilled at start for Bybit, Binance, Gate (`OI_BACKFILL_HOURS`, gaps only, engine reloads on `mip:events:history`); every settled funding rate in `funding_settlements` (30 days at first, then per settlement), used by Spread paper trades; exchange 1-minute candles in `candles_1m` (BingX volume NULL); daily partitions for snapshots and candles; daily roll-up into `market_bars` (5 m kept 180 days, 1 h forever). Live funding rate = estimate of the next settlement, but exactly equal only on Bitget (and mostly BingX); `npm run check:funding`.
- Phase 2 is split 2A (shared adaptive thresholds + Open Interest), 2B Fair Price, 2C Funding + Spread, 2D TWAP. Adaptive thresholds: `thresholdMode` `both` by default (z-score AND the old fixed threshold as floor; while an instrument has under `minBaselineHours` = 72 h of history the fixed threshold is used alone and the signal says so). Baselines live in the engine (`baselines.ts`), loaded from snapshots / 5-minute bars at start. `OI_BACKFILL_HOURS` default raised to 168 so Bybit, Binance and Gate have 7 days at once. Binance OI history pages backwards by `endTime` [O]. Read-only keys for 2C fee tiers: Bybit, Binance, MEXC, Bitget, BingX, Gate; Hyperliquid needs only the wallet address.
- Phase 2B–2D (2026-12-10, uncommitted, deployed on the dev PC; details in [docs/stage-7-improvements.md](docs/stage-7-improvements.md#2b-fair-price-executable-premium-consensus-price-funding-alignment)): Fair Price adds the executable premium (z-score), a leave-one-out consensus price and funding alignment (signals against funding stay normal importance); Funding adds settlement persistence, interval-change signals and carry net of entry spread and fees; Spread compares latency-corrected quotes (`maxQuoteSkewMs` 1000 ms), converts USDC with the live Bybit USDCUSDT rate and adds a pair z-score; account fee tiers for Bybit (read-only key) and Hyperliquid (wallet) only, other exchanges use defaults; TWAP adds price impact, remaining size and Hyperliquid fill history (`userTwapSliceFills`, one request a minute); the trade filter is per instrument ($100–$2,000 by turnover). Phase 3 not started.
- Finding (2026-12-09): BingX OI rises 20–70 % in 4 h on many coins while the other exchanges stay flat (smooth trend, not a jump). Real or a reporting quirk is open (unit question 0.5); the OI message's all-exchange line shows it.
- Phase 3 (2026-12-10, uncommitted, deployed on the dev PC; details in [docs/stage-7-improvements.md](docs/stage-7-improvements.md#phase-3--new-data-and-new-bots)), run in parallel with the Phase 2 statistics at the owner's request:
  - **OKX** is the eighth exchange (WS port 443; OI one side vs both undocumented, so in `OI_SIDES_UNCONFIRMED`; liquidations sampled; no OI backfill because its rubik endpoint allows 5 requests / 2 s). `.env` `EXCHANGES_ENABLED` on the dev PC now lists `okx`.
  - **Trade flow** (`trade_flow_1m`): every received trade summed per minute before the trade filter (volume, taker buys, trades, high, low), receive-time minutes, rows only for fully connected minutes. Rolled up into `market_bars` flow columns.
  - **Long/short ratios** (`long_short_ratios`) from Binance, Bybit, Gate and OKX every 5 minutes. Bitget left out: its docs could not be read, so its endpoints' meaning is unverified.
  - **New bots**: `liquidations` (cascade + exhausting), `carry` (funding over 1/3/9 settlements of the slower leg, persistence-weighted, VWAP round trip, four fees), `activity` (same time of day, 2+ exchanges; silent for its first 3 days of flow history), `crowd` (crowded side, top traders vs everyone). Telegram for these four needs new tokens and topics (`TELEGRAM_LIQUIDATIONS_*`, `_CARRY_*`, `_ACTIVITY_*`, `_CROWD_*`); until then they are dashboard only.
  - The Funding bot's arbitrage block was removed (Carry replaces it); its four settings are dropped on load.
  - Phase 3 was committed by the owner (`8f441df`, built on another device).
- Phase 4 (2026-12-11, committed by the owner as `6115d63`, **deployed and checked live on the dev PC**; details in [docs/stage-7-improvements.md](docs/stage-7-improvements.md#phase-4--expansion)):
  - Phase 3 review fixes: `scopeGroup` keeps cascade / exhausting and long / short findings of the cross-exchange bots as separate signals (they had merged into one `asset:X:pair` signal); Activity needs a trade-flow metric (`requireFlowMetric`); Liquidations wording and `priceBefore`.
  - **Tier 2**: 100 more coins by summed perp turnover on ≥ 2 exchanges, price-checked against the cross-exchange median; common setting `tiers`; long/short and the home overview stay tier 1.
  - **New bots**: `listings` (collector diffs instrument lists into `instrument_listings`; new listings join tier 2 at once; delistings of monitored instruments), `whales` (Hyperliquid wallets from large trades and TWAP slices, `clearinghouseState` one wallet every 1.5 s, first poll = baseline), `lead-lag` (collector times every book update by exchange event time, stores moves in `lead_lag_moves`; signal = a venue that has not followed the leader; statistics tab and `GET /api/lead-lag`; Spread names a leg that usually trails).
  - 4.5 combined signals not built (owner). OKX `instruments` push not built (needs a recorded payload).
  - Migration `20261212090000_phase4` applied; no schema drift.
- Whole-project live check (2026-12-11, uncommitted; [docs/stage-7-improvements.md](docs/stage-7-improvements.md#fixes-from-the-live-check-2026-12-11)). The dev PC is now the only machine (owner: "Now I work only with this device"). `npm run verify` passes. Fixed:
  - I/O-bound scanners (Spread, Carry, OI) run in the background, so the 1 s scanners run every second.
  - Activity no longer blocks the event loop for 0.6–0.85 s.
  - After a Redis restart the collector re-publishes the universe and instrument list within 5 s, and the engine evaluates nothing until they are back. A rebuild that recreated Redis had produced symbol-keyed OI signals and **5 repeated Telegram messages** (TRX, ADA, ETH, UNI).
  - Binance's IP-wide `X-MBX-USED-WEIGHT-1M` pauses requests at 85 %.
  - Lead-lag judges the first venue by each feed's update interval (provable vs not; "at least" delays). The first version made the fastest feed (Gate) look first.
  - Lead-lag follow-ups stay inside the detection window.
  - Listings: ticker collisions are no longer treated as the same coin.
  - Verify checks the Phase 4 bots.
- Bitget `holdingAmount` counts both sides (live evidence) and is now halved; stored Bitget snapshots were halved by a migration. BingX OI is USDT notional (confirmed), sides unknown: left out of cross-exchange OI sums.

## 9. Known bugs, issues and limitations

### Open

1. **Universe overrides are in code, not configuration** (`OVERRIDES` in `apps/collector/src/universe/select.ts`: aliases, excluded ids and a volume-mode stablecoin list).
2. **A Telegram bot disabled by "chat not found" stays disabled until the engine restarts.** This is intended (no retry storm), but after fixing the chat the engine must be restarted.
3. **A collector restarted during an exchange ban keeps that exchange offline until the ban ends**, because it needs REST to load the instrument list. Intended (requests during a ban extend it); documented in docs/deployment.md.
4. **Stale wording in the docs:** `stage-3-exchanges.md` says trades are "not subscribed in Stage 3 (Stage 4.5)", but they are subscribed. Stage 1 proposes pnpm, raw-SQL bulk writes and daily partitions; pnpm and raw-SQL bulk writes were not adopted, daily partitions came in Stage 7 (1C).
5. **The web app has almost no automated tests** (only the market-map layout, `treemap.test.ts`). It was checked by hand in the browser (Stage 5 list below, the polling fallback in Stage 6, the terminal on 2026-11-20, the home page on 2026-11-21).
6. **BingX candle volume unit is inferred** (base units; not documented). Shown as a note under the terminal chart.
7. **Home page OI 24 h change needs 24 h of stored snapshots**; until then (and after the PC slept through t − 24 h) it shows a dash and a note. OI totals include Bitget and BingX, whose units are inferred.
8. **On a phone the 20 coin cards make a long scroll** before the movers and the market map (one card per row at 375 px).
9. **Liquidations: Binance and Bitget are sampled by the exchange** (one per symbol and side per second), and MEXC, BingX and Hyperliquid publish no liquidations, so totals cover four exchanges and undercount on two. Labelled on the page.
10. **The liquidation estimate needs history.** It shows only positions opened while snapshots were recorded within the range (up to 7 days); after the PC slept or the collector was down, the gaps are hatched and the estimate is thinner. Levels are cleared by per-minute mark samples, so a wick between samples is missed.
11. **Liquidations page not checked logged in.** Verified through the API and a temporary preview rendered from real responses, not by logging in to the dashboard (see §5).

### Fixed in Stage 6

- No retention for `signals` and `connection_events` (now 90 and 30 days, configurable).
- The engine ignored `MEXC_REST_URL` for order books.
- Telegram 5xx and connection failures lost messages (now retried).
- CLAUDE.md and the coin view said to multiply prices by the multiplier; the code divides prices (and multiplies sizes), which is correct; the texts are fixed.

### Fixed in Stage 5

- A disabled scanner froze its open signals; they now resolve.
- `PUT` settings merged shallowly; nested objects now merge.
- The engine tick blocked for the length of an exchange ban; order-book fetches now fail fast.
- Telegram `getMe` could hold up engine startup; it now times out after 20 s.
- The README's "Stage 3 state" and "empty until Stage 4" wording.

### Terminal checked in the browser (2026-11-20, local dev API and web against the Docker stack, throwaway test login)

- Bybit BTCUSDT 5m; Hyperliquid ETH 1h (USDC, Oracle line, five-significant-figure prices, TWAP slices marked); Bybit 1000PEPEUSDT 15m at 375 px (no horizontal scroll, `×1000` on the exchange tabs); Gate BTC_USDT 1m (older page loaded on scroll); MEXC ETH_USDT order book (contracts converted to ETH).
- Links from the market table and the coin view; the Dashboard tab is unchanged. No console errors after login; no API warnings or errors.
- Production images rebuilt; `/api/terminal/...` answers 401 without a session through nginx. **Not done:** logging in to `localhost:8080` itself (the real dashboard password was not used), the polling fallback on the terminal page, a real exchange ban while the terminal is open (unit-tested only).

### Checked in the browser (2026-11-18, Docker stack, desktop 1440 px and phone 375 px)

- The WebSocket connects (badge **live**). Windows, metrics, main signals and latest updates update without a reload.
- Spread Details: the Active table, and row expansion with the profit breakdown and the "preliminary" reasons (Binance book unavailable during the ban, default fees).
- The Settings tab renders every group. An out-of-range value is blocked by the schema bound and nothing is saved; Discard restores the stored values. A real save was **not** done in the browser; the API tests cover it.
- Funding History: 16 resolved signals, sorting, end of history.
- Coin view (XMR): six exchanges, stale Binance REST fields labelled, open and recent signals, 24 h sparklines.
- No console errors.
- Stage 6: **polling fallback** with every WebSocket failing (stubbed in the tab, API restarted): badge **polling**, data kept refreshing over REST every 2 s. After the stub was removed, it was back to **live** within 16 s.

### Environment and data limitations (known, documented)

General dev-machine quirks (WARP, Binance 418, sleep, clock offset) are in CLAUDE.md. Their current effect:

- **No 24 h soak has been run**, because the PC sleeps. It belongs on the server (`npm run soak -- --minutes 1440`).
- **Verified live in Stage 6** (`npm run verify`): the 4 h OI window is covered, funding settlements are observed (86 of 146 legs), and every signal recomputes exactly. Telegram delivery, edits and the resolved edit work (§7).
- **Not verified:** Caddy with a real certificate (needs a domain); the fair-price Telegram topic (no signal yet); collector memory beyond 105 minutes.
- **Not collected:** long/short ratio. **Not available:** MEXC bid/ask sizes; BingX max leverage (not public); Binance max leverage (needs a key; signing is unit-tested but has never run live).
- **Inferred or unconfirmed:**
  - BingX OI unit (treated as USDT notional ÷ mark)
  - whether Bitget `holdingAmount` is one side
  - MEXC per-connection subscription limit (50 topics used)
  - whether Gate's WS honours `X-Gate-Size-Decimal`
  - absolute OI is not comparable across exchanges until the Bitget and BingX conventions are confirmed
- **Redis has no persistence.** Restarting Redis logs everyone out and empties the trade stream, so an engine started afterwards has no trades to replay. The universe and instrument list come back within 5 s (collector check); the engine's bots show "not running: …" until then.

## 10. Pending user actions and requests

0. **Stage 7 Telegram:**
   - Add the Liquidations and Carry bots (`liquidations_infini_bot`, `carry_infini_bot`) to the group: Telegram answers "chat not found" for both. Then recreate the engine (a bot disabled by that error stays disabled until a restart).
   - Create bots or topics for New Listings, Hyperliquid Whales and Lead-Lag (`TELEGRAM_LISTINGS_*`, `_WHALES_*`, `_LEAD_LAG_*` in `.env`). Recreate the engine.
   - Check the new windows, detail views and settings in the dashboard (logged in).
1. **Server:** the user's target is a home Proxmox server. Follow docs/deployment-proxmox.md (VM, Docker, git, `.env`, SSH tunnel / LAN / Tailscale / public HTTPS); stop the PC stack first so Telegram messages are not sent twice. Then run `npm run verify` and the 24 h soak there.
2. **Commit:** the user committed the terminal and the home page themselves; the Liquidations page is uncommitted. If asked to commit, create a feature branch first (Claude works on a branch when on `main`).
3. Optional: read-only exchange keys (Binance max leverage; account fee tiers would make spreads non-preliminary); a CoinGecko key (faster universe builds).
4. Done in Stage 6: MEXC excluded from WARP by the user (verified); Telegram chat ID fixed and the TWAP bot replaced by the user. The user asked Claude to change the WARP setting; Claude does not change system network settings, so the user ran the `warp-cli` commands.

## 11. TODO

### Stage 6 leftovers (need the server)

- 24 h soak (`npm run soak -- --minutes 1440`) and `npm run verify` on the server. Watch the collector's second-half memory growth rate in the summary: near zero = warm-up; steady = leak (take a heap snapshot).
- Caddy certificate for the real domain; dashboard over HTTPS.
- Telegram: first fair-price message (topic ID); the user confirming messages land in the right topics.
- Copy backups off the server (depends on the hosting).

### Other open items

- Universe overrides into configuration (§9.1). Web component tests (Vitest + jsdom) for the filters and the settings form.
- Account fee tiers for the spread scanner (needs read-only keys).
- Confirm the BingX / Bitget OI units.
- Long/short ratio, if wanted.
- OI backfill from exchange history endpoints, to shorten warm-up.

## 12. Next steps (suggested order)

0. Stage 7: after a day of running, check the Phase 4 accept (Telegram volume inside the daily budget) and the lead-lag statistics with the provable / unprovable split. Then let outcome data collect for two weeks and calibrate thresholds per bot from the Performance tab.
1. Open the Liquidations page on `localhost:8080` (logged in) and check it; ask whether to commit it (on a feature branch; `main` is the default branch). After 24 h of recording, check that the Recorded column reads near 100 % and the 24 h totals look plausible against another source.
2. Deploy on the home Proxmox server (docs/deployment-proxmox.md), then `npm run verify` and a 24 h soak there; record the results in docs/stage-6-testing.md.
3. Confirm the fair-price Telegram topic once that scanner opens a signal.

## 13. Important technical details and nuances

Units, formulas, the staleness rule, the Windows migration workaround, the Docker rebuild and recreate rules, and the WARP quirks are permanent rules, so they are in [CLAUDE.md](CLAUDE.md). This section covers how the current implementation behaves.

- **Starting the engine:**
  - It replays the last hour of trades from `mip:trades` and loads 9 h of `market_snapshots` into memory.
  - It restores open and cooling signals.
  - It reads persisted bans and pre-pauses the shared limiters.
- **Exchange traffic from the engine:** order books on demand (`DepthFetcher`, 50 levels, cached 5 s, never requested while that exchange's REST is paused, at most 10 s per book) and a Hyperliquid WS for TWAP history. Bans hit both processes.
- **Collector startup order:** load markets → select universe symbols → set tracked → forward bootstrap updates → start streams.
- **Universe refresh:** daily (`UNIVERSE_REFRESH_HOURS`); only running connectors; 60 s timeout each. Without a CoinGecko key the first build takes about 90 s (5 calls per 65 s).
- **Signal mirror in Redis:** `mip:signals:<scanner>` holds `active` plus up to 50 `recent` resolved signals. It is rewritten only when the scanner's state changed (`takeDirty`). Active signals in Postgres can lag by up to 30 s, which is why the API reads active signals from Redis and history from Postgres.
- **Realtime hub:** one read per topic per interval regardless of how many clients follow it, and only while someone does. Unchanged payloads are not re-sent. `status` always changes (`serverTime`), so it is pushed every second. Coin-view history is cached for 60 s per asset.
- **Dashboard state in the browser:** window filters (`mip.filters.v1`) and the market-table sort (`mip.marketSort.v1`) are kept in `localStorage`; everything works without it.
- **Verification tools:** `npm run verify` exits 1 on a hard failure (price gap > 5 %, signal mismatch, an exchange reported ok with a stale snapshot). `npm run soak` writes `soak/<start>.jsonl` and `soak/<start>-summary.md` (gitignored); sampling gaps in the summary mean the machine slept.
- **Production warnings:** the API logs `insecure setting: …` lines at startup (never the values).
