# Media page (Telegram channels)

The Media page (`#/media`) shows public Telegram channels side by side as tiles, so several channels can be read on one screen.

- **Sections** are tabs at the top (for example Cryptocurrency, Russia news, Indonesia news), each with its channel count.
- Inside a section, **subcategories** (for example Global News, Influencers, Quotes) are headings, each with its own row of tiles.
- Tiles are three per row on a wide screen (two, then one on narrower screens). A tile is as tall as the screen (at least 720 px). It shows the channel's latest posts, newest first, and scrolls on its own.

## Where the posts come from

Telegram does not allow a channel page to be framed on another site (`t.me/s/<channel>` sends `X-Frame-Options: SAMEORIGIN` [L]), so the dashboard cannot simply embed Telegram. Instead:

1. The API reads the channel's **public web preview**, `https://t.me/s/<channel>` [L]. It is a public page that needs no account or key and lists about the last 20 posts.
2. `packages/connectors/src/telegram/parse.ts` turns the page into posts: text (bold, italic, code, links, spoilers), photos, video and round-video thumbnails with their length, link previews, the forwarded-from name, views and time.
3. The dashboard draws the posts in its own dark tiles.

The page is meant for browsers, not programs: its layout is **undocumented** [O]. If Telegram changes it, a tile says "The channel page did not look as expected" instead of showing guessed content. Re-record the fixtures with `node tools/record-telegram.mjs` and fix the parser against them.

Limitations, shown honestly on the page:

- **Public channels only.** For any other name Telegram redirects `t.me/s/<name>` to `t.me/<name>` [L]. The API then reads that profile page once to say why [O]:
  - "N members" means a **group**. Telegram has no web preview for groups or their topics, so they cannot be read without logging in to a Telegram account. Examples: `@hunter_ovrtk` (a group with topics) and `@forum_indonesia`.
  - "N subscribers" means a **channel whose owner turned the preview off**, for example `@maxshitpostit`.
  - Anything else does not exist, or is a person or a bot.
- Some posts (polls, files, stickers, some edited posts) are not shown by Telegram on the web ("Please open Telegram to view this post" [L]). The tile says so and links to the post.
- Videos are not played on the page: the thumbnail opens the post in Telegram.
- Pictures load in the viewer's browser straight from Telegram's CDN (`cdn*.telesco.pe`), with no referrer.

## Refresh and load on Telegram

- Posts are read **only for tiles on or near the screen** (within 400 px), and only while the page is open. A tile subscribes to the `media:<id>` realtime topic, or polls `GET /api/media/channels/:id/posts` while the socket is down. A tile that scrolls away keeps its last posts.
- Each channel is read at most every `MEDIA_REFRESH_SECONDS` (default 60, 30–3600), however many viewers there are: the API caches the last read per channel.
- A shared budget of 30 page reads per minute never waits. When it is used up, or Telegram answers 429, the tile says so and the read is tried again on a later request. A 429 pauses every read for Telegram's `Retry-After` (60 s if absent). There are no retries.
- When a read fails, the tile keeps the last posts it had and shows the reason above them.

## Adding channels

The **Add channels** bar is always at the top of the page:

1. Paste one or several channels, separated by spaces, commas or new lines: `@name`, `name`, `t.me/name` or `https://t.me/s/name` (at most 25 at a time).
2. Choose the subcategory in **to** (it follows the open tab; **+ Add channels here** next to a subcategory picks it).
3. Press **Add** or Enter.

The API checks each channel by reading it, then saves it at the end of the subcategory under Telegram's spelling. The bar lists what was added and why anything was refused (invalid name, already on the page, a group, preview turned off…). Refused names stay in the box to fix and send again.

## Editing the layout

**Edit layout** (top right) shows the editing tools:

- **Sections:** **+ Section** after the tabs. For the open tab: **Rename**, **← Move / Move →**, **+ Subcategory**, and **Delete section**. Deleting works only when the section has no channels; its empty subcategories are deleted with it.
- **Subcategories:** **Rename**, **↑ / ↓**, **Move to section…**, and **Delete**, which works only when the subcategory is empty.
- **Tiles:** **← / →** within the subcategory, **Move to…** any subcategory, and **Remove**, after a confirmation.

Titles are 1–40 characters and unique within their parent, ignoring case.

The layout is stored in Postgres (`media_sections`, `media_categories`, `media_channels`), so it is the same in every browser and survives restarts. The open tab is remembered in the browser. Limits: 80 channels, 12 sections, 60 subcategories.

Migration `20261215120000_media_categories` created the starting layout (owner's list, 2026-12-15):

| Section        | Subcategory        | Channels                                                                                                                       |
| -------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Cryptocurrency | Global News        | investcoin_free, crypton_off, kripta_ne_spit, ne_investor, CryptoEarnImp, drops_daily, whitelist1, cryptoskreps, idoresearch |
| Cryptocurrency | Influencers        | OVRTKK, jteam, blacktaraxacum, ProMintChannel, ikigaimain                                                                      |
| Cryptocurrency | Quotes             | whale_alert_io                                                                                                                 |
| Russia news    | Russia news        | if_market_news, bbcrussian, BIoomberg                                                                                          |
| Russia news    | Russia market      | marketPENA, profit1, daycapital3                                                                                               |
| Russia news    | Russia Influencers | tuzov_invest                                                                                                                   |
| Indonesia news | Indonesia news     | Idxtradingcomm, nusantarum                                                                                                     |

Not added, because Telegram does not show them on the web [L, 2026-12-15]:

- `@maxshitpostit`: the channel's preview is turned off.
- `@hunter_ovrtk` and its topics (74026, 31072, 2184, 7, 74024): a group.
- `@forum_indonesia`: a group.

## API

All routes need a session. Every change answers with the whole new layout (`MediaChannelsResponse`), except adding channels.

| Route                                                 | Purpose                                                                         |
| ----------------------------------------------------- | ------------------------------------------------------------------------------- |
| `GET /api/media/channels`                             | The layout: sections, subcategories, channels, each in page order               |
| `POST /api/media/channels`                            | `{ usernames, categoryId }`: one string or a list. Answers `MediaAddResponse`, one result per name |
| `PATCH /api/media/channels/:id`                       | `{ categoryId?, position? }`; no position = the end                             |
| `DELETE /api/media/channels/:id`                      | Remove a channel                                                                |
| `GET /api/media/channels/:id/posts`                   | `MediaFeedResponse`: channel, header info, posts, `fetchedAt`, `error`          |
| `POST /api/media/sections`                            | `{ title }`; 201                                                                |
| `PATCH /api/media/sections/:id`                       | `{ title?, position? }`                                                         |
| `DELETE /api/media/sections/:id`                      | 409 while it holds channels                                                     |
| `POST /api/media/categories`                          | `{ sectionId, title }`; 201                                                     |
| `PATCH /api/media/categories/:id`                     | `{ title?, sectionId?, position? }`                                             |
| `DELETE /api/media/categories/:id`                    | 409 while it holds channels                                                     |

Only channels on the page can be read, so the API is not an open proxy to Telegram.
