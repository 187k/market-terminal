# Notification centre and price alerts

The bell in the dashboard's top bar collects what happened while you were looking elsewhere: bot signals, price alerts that fired, and exchange or process state changes. It only shows things: nothing is traded, and directions are analytical, not trading advice.

## 1. What it shows

| Tab | Content | Source |
| --- | --- | --- |
| All | Everything below, newest first | |
| Signals | Every signal opened in the last 24 h (at most 100), with its scanner, exchange, importance and Telegram outcome (posted, in a digest, dashboard only, waiting for a digest) | `signals` table through `GET /api/notifications` |
| Alerts | Active price alerts with **Delete**, then alerts that fired in the last 24 h (at most 100) | `price_alerts` table through `GET /api/alerts` and `GET /api/notifications` |
| System | An exchange whose state changes (for example `ok` → `degraded`) and a process that stops or resumes sending heartbeats | Worked out in the browser from `/api/status`, so only while a dashboard tab is open |
| Settings | The filters and how new items are announced (§3) | Stored in the browser |

The number on the bell counts unread items; opening an item or **Mark all read** clears them. Read state is kept per browser (`mip.notify.read.v1`).

Clicking a signal or a fired alert opens the terminal on that instrument, scrolled to the candle in which it happened, with the signal's marker enlarged (docs/terminal.md §8). A cross-exchange signal (Spread, Carry, Lead-Lag) opens the coin on Binance, or on the first exchange that lists it. The chart interval is the one last used in the terminal.

Both lists arrive through the realtime topics `notifications` and `alerts` (read every 2 s while followed), with the REST routes as fallback while the socket is down.

## 2. Price alerts

Set them in the terminal with **Alert** next to the instrument name: a level, an optional note, and the side.

- **reaches** picks the side from the current last price: a level above it waits for a rise, a level below it for a fall.
- **is at or above** / **is at or below** set the side explicitly. If the price is already there, the form says so and the alert fires right away.

The API checks every active alert once a second against the instrument's fresh live last price (a snapshot older than 5 s does not count, so a stale feed never fires an alert). An alert fires once, is marked triggered with the time and price, and then appears in the notification centre. Active alerts on the open instrument are drawn on the chart as dashed purple lines.

Limits: at most 200 active alerts (`MAX_ACTIVE_ALERTS`), notes up to 200 characters, only instruments of the monitored universe. Alerts that fired are deleted after `ALERT_RETENTION_DAYS` (default 30), purged hourly by the API.

Alerts are shown only in the dashboard; they are not posted to Telegram.

## 3. Settings

Stored in the browser (`mip.notify.v1`); they change only what this dashboard shows and announces. What the bots post to Telegram is set per scanner in Dashboard → Settings.

| Setting | Default | Effect |
| --- | --- | --- |
| Show signals | on | |
| Only those posted to Telegram | off | Own message or digest |
| Only high importance | off | |
| Coins | all | Comma-separated list, for example `BTC, ETH` |
| Scanners | all | Chips per scanner; none selected means all |
| Price alerts that fired | on | |
| Exchange and process changes | on | |
| Pop-up in the corner | on | New items appear at the top right for 10 s (at most 5), hidden while the panel is open; pointing at them keeps them open. **Show a test pop-up** shows a sample |
| Sound | off | A short tone; higher for high-importance signals and alerts |
| Desktop notification | off | Asks the browser for permission; shows whether it is blocked |

Only items that arrive after the page loaded are announced; the existing list is not replayed.

A pop-up looks like a desktop messenger notification: a round icon, the source in bold (the scanner's name, **Price alert**, or **Market Intelligence** for system changes), the message, and a short line with the exchange and where the signal went. The icon is a paper plane for a signal posted to Telegram (own message or digest), a green or red arrow for a LONG or SHORT signal shown only in the dashboard, a purple bell for a price alert, and a screen for system changes. Clicking a pop-up opens the item like the panel does.

## 4. API

| Endpoint | Notes |
| --- | --- |
| `GET /api/notifications` | `NotificationsResponse`: signals and fired alerts of the last 24 h, newest first |
| `GET /api/alerts` | `AlertsResponse`: active alerts and those that fired in the last 24 h |
| `POST /api/alerts` | Body `CreateAlertRequest` (`exchange`, `symbol`, `price`, optional `condition`, `note`). 201 with the alert; 400 for an invalid body, or, without `condition`, when there is no fresh last price or the level equals it; 404 for an untracked instrument; 409 at the active-alert limit |
| `DELETE /api/alerts/:id` | 204, or 404 |

Types: `packages/core/src/types/notifications.ts`. Code: `apps/api/src/alerts.ts` (source, watcher, Prisma store), `packages/analytics/src/alerts.ts` (`priceAlertHit`, `alertConditionFor`), `apps/web/src/components/NotificationCenter.tsx`, `AlertMenu.tsx`, `apps/web/src/notifySettings.ts`.
