# Problems and possible solutions

State: 2027-01-01, after Stage 8 phase 4. Every problem below was seen in the code, the database or the running system unless it is marked *expected*. Details of the demo trading are in [stage-8-demo-trading.md](stage-8-demo-trading.md).

**Who decides**: *owner* = needs your decision or action; *code* = can be built when you agree; *wait* = solves itself with time.

## What to do first

| # | Problem | Action | Who |
| --- | --- | --- | --- |
| 1 | [Every trade is on assumed fees](#21-every-trade-is-on-assumed-fees) | Enter your taker fees in `.env` | owner |
| 2 | [The PC sleeps](#11-the-pc-is-not-always-on) | Switch sleep off for the test period, or use a server | owner |
| 3 | [A2 fills its five places in half an hour](#31-a2-fills-its-five-places-within-half-an-hour) | Decide how A2 should choose | owner |
| 4 | [Backups contain the minute data](#41-backups-contain-the-minute-data) | Exclude the partitions | code |
| 5 | [Open Interest signals come almost only from BingX](#32-open-interest-signals-come-almost-only-from-bingx) | Check BingX open interest | code |

## 1. Operation

### 1.1 The PC is not always on

**Seen:** the second PC, which runs the stack since 2027-01-01, went to sleep after 45 minutes without use. Sleep on mains power was switched off on 2027-01-01 (`powercfg /change standby-timeout-ac 0`; the old value was 45). Left on by the owner: hibernation after 3 hours without use, and sleep after 10 minutes on battery. Between 12-10 and 12-17 the PC recorded about 14.5 h of live books. The test needs 14 + 28 days in a row.

**Effect:** missed entries, positions replayed from candles, or `failed` trades when candles are missing. More than 5 % failed trades exclude `passed`. Outages longer than 24 h always fail the open positions, because the collector refills at most 24 h of candles.

**Solutions**

1. Switch off sleep and automatic restarts for the test period (Windows power settings). Free, and enough for most of the problem.
2. Move the stack to the Proxmox server ([deployment-proxmox.md](deployment-proxmox.md)). This is the real solution. Moving restarts the statistics unless the `sim_` tables are taken along.
3. Raise `CANDLE_BACKFILL_HOURS` from 24 to 72, together with the matching limit in the simulator, so a weekend can be replayed.

### 1.2 Binance bans the shared WARP address

**Seen:** a ban of 68 minutes was in force before our first request today. Binance later came back by itself.

**Effect:** no Binance prices, books or signals meanwhile. A position on Binance is not checked and has to be replayed afterwards.

**Solutions:** exclude `fapi.binance.com` and `fstream.binance.com` from WARP, as already done for MEXC, if Binance is reachable from your network directly; or run on a server without WARP. Never retry during a ban: it gets longer.

### 1.3 Memory of the engine and the collector

**Seen:** the engine used 0.9 GB after an hour and 1.5 GB shortly after a restart; the collector 0.35 to 1.2 GB. Together with PostgreSQL about 3 GB. No long run has been measured.

**Solutions:** watch it for a day with `npm run soak -- --minutes 1440`. If it keeps growing, set `NODE_OPTIONS=--max-old-space-size` per service so a leak ends in a clean restart, and look for the cause with a heap snapshot.

### 1.4 The disk grows

**Expected:** minute candles are now kept for 35 days, about 0.36 GB a day. Snapshots and trade flow are kept for 21 days since 2027-01-01, about 0.68 GB a day. The database then ends near 28 GB (estimated from measured row sizes). The second PC has 49 GB free and is 90 % full.

**Solutions:** check the size weekly; if space gets short, lower the 21 days to 14 first (about 5 GB), then `CANDLE_RETENTION_DAYS` to 14. The weekly controls need at least that much.

### 1.5 The test moved to another PC

**Seen:** since 2027-01-01 the stack runs on the second PC with an empty simulator ledger. The accounts that started on 2026-12-28 stayed on the first PC.

**Effect:** the exploration period of 14 days starts again on 2027-01-01, unless the old ledger is brought over. Both cannot be merged: trades overlap in time and the accounts are the same.

**Solutions**

1. Leave it: the first PC had collected at most four days.
2. Bring the old ledger over with a dump of the `sim_` tables and drop the new one. Worth it only soon, and only if the first PC had really been running.

### 1.6 Heavy work on the PC makes holes in the trade flow

**Seen:** on 2027-01-01 nine minutes without any trade flow in two hours. Most fell on container rebuilds, the others probably on other load. The collector stores a minute only when it made nearly all of its one-second checks.

**Effect:** B1 needs five minutes without a hole and lost three of its first five opportunities to one missing minute. B3 and the volume ratios are affected as well.

**Solutions**

1. Rebuild containers rarely, and only the service that changed.
2. Run heavy jobs at quiet times. The backtest runs with low priority: during its replays one exchange lost one minute.
3. Move the stack to the server.

### 1.7 The clock of this PC is ahead

**Seen:** on 2027-01-01 it was 1.6 s ahead of Bybit's server time. The dashboard shows it as about 1,650 ms of delay on every exchange.

**Effect:** small. Freshness uses the time of arrival, so no price counts as old. Everything by the clock happens 1.6 s early: B6, the wait after a settlement, the time of an entry.

**Solution:** synchronise the clock in Windows: Settings → Time & language → Date & time → Sync now. It is a system setting, so it is left to you.

## 2. Trust in the results

### 2.1 Every trade is on assumed fees

**Seen:** all trades carry `feesAssumed`. No exchange key or wallet is set and `SIM_TAKER_FEES` is empty.

**Effect:** no variant can reach `passed`, whatever its result.

**Solutions:** read the taker rate on each exchange's fee page and set, for example, `SIM_TAKER_FEES=bybit:0.00055,okx:0.0005`, then run `docker compose --profile app up -d simulator`. Spot has its own list, `SIM_SPOT_TAKER_FEES`, for Bybit, Binance and OKX. Do it early: trades made before stay marked. If you do not have an account on an exchange, the honest alternative is to leave that exchange out of the test.

### 2.2 A1 and A2 collect trades slowly

**Expected:** five places and up to 72 h per trade give at most about 47 A2 trades in 28 days; A1 at most 10.

**Solution agreed:** confirmation runs until 50 trades and 20 clusters are reached. For A1 that is more than half a year. Faster: more places for group A. Its margin would allow nine, but the rule would change and count as a new version.

**Since A1 runs (2027-01-01):** it will be slower still. Entries are rare, because funding must pay four fees of 0.30 % and more ([stage-8-demo-trading.md](stage-8-demo-trading.md), §18). With real fees below the published ones more coins qualify: set `SIM_SPOT_TAKER_FEES` and `SIM_TAKER_FEES`.

### 2.3 B8 will be rare

**Seen:** Hyperliquid lets one address follow ten wallets, so most TWAP signals never get their order details. Of 40 known orders, two met the size rule.

**Solutions:** accept a long `insufficient_data`; or fetch order details over REST for orders that are large enough, as far as the documentation allows it; or lower the 5 % threshold as a new version with your consent.

### 2.4 Controls come once a week and are simplified

**By design:** random, late and flipped entries are computed after the calendar week closes, from minute candles, with the costs of the real trade. They have no order book, and a stop always takes the worst price of its minute. The real trade is recomputed the same way, so the comparison is fair, but its absolute figures are not the real result.

**Limits:** coins with hourly funding may have no minute 4 h away from a signal. Such trades are left out of the comparison, and the page shows how many were compared.

**Solutions:** none needed now. If B6 loses too many trades this way, a gap of 2 h instead of 4 h would help.

### 2.5 Variants are not independent

**By design:** the plain and the hedged version trade the same signals, and the three delays are the same trades again. Eleven variants are closer to five ideas.

**Effect:** several green rows at once are not several proofs.

**Solution:** judge by the 30 s delay and by strategy. The adjustment for several tests covers the variants in confirmation; move only the ones you believe in, not all eleven.

### 2.6 A gap hides strategy exits

**By design:** stops, targets and time limits are replayed from candles after an outage. The exits "price gap widened" (A2) and "TWAP over" (B8) are not, because their inputs are not stored densely enough.

**Effect:** after an outage such a position may be held longer than its rules say. It is marked `gap`.

**Solutions:** fewer outages (1.1); or replay A2's gap rule from the candles of both legs, which is possible and not built.

### 2.7 "No delay" is really a few seconds

**Seen:** the first live entries came 1.8 to 9.3 s after the signal. The Carry bot itself needs about a second per round, and the order books are fetched within a small request budget. When many coins are due at once it was up to 22 s; since entries run side by side it is about 5 s.

**Solutions:** nothing for the main delay of 30 s. The true time is stored with every trade. A larger request budget would help the 0 s account at the cost of the scanners.

## 3. Strategies

### 3.1 A2 fills its five places within half an hour

**Seen:** the five places were taken 28 minutes after the start, by coins such as INIT, BARD and TRUST. Until they close, every later signal is skipped as `limit`.

**Effect:** A2 tests the first five signals, not the best ones, and its trades overlap in time.

**Solutions**

1. Leave it: first come, first served is a clean rule.
2. A higher entry threshold, for example 0.3 % expected net instead of 0.1 %: fewer, better trades.
3. Decide every few hours and take the best signals of that time.

Options 2 and 3 change the rule: new version, new account. **Recommended:** decide this now, before statistics exist.

### 3.2 Open Interest signals come almost only from BingX

**Seen:** 123 of 128 Open Interest triggers came from BingX, none with a z-score. B3 declines all of them, so it has not traded yet. The bot polls BingX once a minute and converts a dollar figure with the mark price, so price moves can look like changes in open interest.

**Solutions**

1. Wait: from 72 h of continuous history on, BingX gets z-scores and most of these signals should disappear.
2. Compare BingX open interest with the other exchanges for the same coins. If it is noise, exclude BingX from that bot (a setting; it starts a new version of B3).

### 3.3 Hedged versions start after three days

**Seen:** beta to BTC needs three days of candles; one day is stored. B1-H, B3-H, B6-…-H and B8-H decline until about 12-30 to 12-31.

**Solution:** wait. From then on the plain and the hedged versions can be compared; before it the plain ones have extra trades.

### 3.4 B5 contradicts its own signal

**Seen:** the Crowd bot fires only when open interest rose in the last hour, B5 wants it not to rise.

**Solution agreed:** the signal arms the coin for 24 h, and the entry follows when both conditions hold. To be built in phase 6.

### 3.5 B6 on hourly contracts

**Seen:** more than half of the expensive settlements belong to contracts that pay every hour. For them the exit "60 minutes after" falls on the next settlement, which is paid as well, and "before" and "after" overlap.

**Solutions:** read the result by funding interval before judging; or exclude hourly contracts; or leave two minutes earlier. The last two are new versions.

### 3.6 A3 starts from bad figures

**Seen:** 73 closed paper trades of the Spread bot lost $397.77, on average 0.54 % each; the ones closed on resolution lost $5.64, of which $2.20 was fees.

**Solutions:** keep A3 in the second wave as planned, but expect a failure; look first at why the gap is already gone when the trade is entered.

## 4. Data

### 4.1 Backups contain the minute data

**Seen:** `docker/backup.sh` means to leave out the market snapshots. Since the tables are partitioned, the option no longer matches, and candles and trade flow were never excluded. A dump was already 224 MB with only a few days of data.

**Effect:** with 35 days of candles each daily dump becomes several gigabytes, 14 of them are kept. The `sim_` tables are included, as required.

**Solution:** exclude the data of the schema `partitions` (`--exclude-table-data='partitions.*'`). One line, then one test restore.

### 4.2 Holes in old BingX candles

**Fixed today:** one BingX minute in five was never stored. New candles are complete, old holes stay.

**Effect:** volatility and beta on BingX are slightly less exact until the old candles have expired. A gap that reaches back before the fix cannot be replayed there.

### 4.3 The verification tool reports INIT as an error

**Seen:** INIT trades 7 to 30 % apart between exchanges. The prices are real, but `npm run verify` treats more than 5 % as a mapping mistake and ends with an error.

**Effect:** a real mistake could be overlooked among false ones.

**Solution:** report a price gap as a warning when it is confirmed by several exchanges on each side, and keep the error for a single outlier.

### 4.4 Many TWAP updates

**Seen:** about 400 update rows an hour, because order details appear and disappear with the ten followed wallets. Unknown states are no longer recorded, but the number is still high.

**Solutions:** record only a change of status, not a repeated known one; estimated saving about half of the trigger table (now roughly 10 MB a day).

## 5. Project

### 5.1 The whole stage is uncommitted

**Solved:** phases 1–3 were committed on 2026-12-28 (`41cc31c`).

### 5.2 Known weaknesses in packages

**Seen:** `npm audit --omit=dev` lists 5 findings: 1 critical, 4 high, among them `effect` and `mysql2`. Both belong to the Prisma command-line tool, which only applies migrations; the services do not call them. Not examined further.

**Solution:** look at them in a separate step. `npm audit fix` on Windows also removes entries that the Linux build needs from `package-lock.json`, as seen today, so do it inside the Docker image.

### 5.3 The dashboard has no automatic tests

**Seen:** page errors are found only by looking. The Demo page was checked by hand at desktop and phone width.

**Solution:** a few component tests for the Demo page, before the Live tab makes the front end much larger.

### 5.4 No daily message yet

**By design:** the message is sent only when `TELEGRAM_DEMO_BOT_TOKEN` and `TELEGRAM_DEMO_TOPIC_ID` are set. They are empty.

**Solution:** create a bot and a topic as for the other bots, enter both values and recreate the `simulator` service.

### 5.5 Changing a bot's settings restarts a strategy

**By design:** a detection setting of Carry, Liquidations, Open Interest or TWAP is part of the strategy's frozen rules. Saving a change in the dashboard starts a new version with an empty account.

**Solutions:** do not touch those four bots during the test. A warning in the settings form would help and is not built.
