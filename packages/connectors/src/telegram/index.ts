import { systemNow, type Logger, type Now } from '@mip/core';
import { RateLimiter } from '../base/rate-limiter.js';
import { parseChannelPage, parseProfilePage, type ChannelPage } from './parse.js';

export {
  parseChannelPage,
  parseProfilePage,
  parseRichText,
  decodeEntities,
  type ChannelPage,
  type ProfilePage,
} from './parse.js';

/**
 * Why a channel page could not be read:
 * - `not_public`: Telegram redirected: a group, a channel with the preview off, a person, a bot or
 *   no such name [O]; the message says which
 * - `layout`: the page came back but has no channel header (markup changed?)
 * - `rate_limited`: Telegram answered 429, or our own limit is used up; try again later
 * - `http` / `network` / `timeout`: anything else
 */
export type TelegramPreviewErrorKind =
  'not_public' | 'layout' | 'rate_limited' | 'http' | 'network' | 'timeout';

export class TelegramPreviewError extends Error {
  constructor(
    readonly kind: TelegramPreviewErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'TelegramPreviewError';
  }
}

export interface TelegramPreviewOptions {
  logger: Logger;
  baseUrl?: string;
  /** Page reads per minute across all channels (default 30). */
  perMinute?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: Now;
}

/**
 * Reads the public web preview of a Telegram channel (https://t.me/s/<channel>): the latest ~20
 * posts, no account or key needed. It is a web page, not an API, so its layout is undocumented [O].
 *
 * Polite by construction: one page per channel per refresh (the caller caches), a shared per-minute
 * budget that never waits (a busy budget is an error the caller shows), no retries, and a 429 pauses
 * every read for Telegram's Retry-After (60 s when absent).
 */
export class TelegramPreviewClient {
  readonly #log: Logger;
  readonly #baseUrl: string;
  readonly #limiter: RateLimiter;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #now: Now;
  #loggedPause = 0;

  constructor(options: TelegramPreviewOptions) {
    this.#log = options.logger.child({ component: 'telegram-preview' });
    this.#baseUrl = options.baseUrl ?? 'https://t.me';
    this.#now = options.now ?? systemNow;
    this.#limiter = new RateLimiter({
      name: 'telegram-preview',
      windows: [{ limit: options.perMinute ?? 30, windowMs: 60_000 }],
      headroom: 1,
      now: this.#now,
    });
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  get pausedUntil(): number | null {
    return this.#limiter.pausedUntil;
  }

  /**
   * Latest posts of a public channel. A name without a web preview costs one more read, of its
   * profile page, so the error can say why (a group, a channel with the preview off, or no channel).
   */
  async channel(username: string): Promise<ChannelPage> {
    const res = await this.#get(`/s/${encodeURIComponent(username)}`);
    if (res.status >= 300 && res.status < 400) {
      const why = await this.#whyNoPreview(username).catch(() => null);
      throw new TelegramPreviewError('not_public', why ?? `@${username} has no public web preview`);
    }
    if (res.status !== 200) throw new TelegramPreviewError('http', `Telegram answered HTTP ${res.status}`);
    const page = parseChannelPage(res.html, username);
    if (!page.info)
      throw new TelegramPreviewError(
        'layout',
        'The channel page did not look as expected (no channel header found)',
      );
    return page;
  }

  async #whyNoPreview(username: string): Promise<string | null> {
    const res = await this.#get(`/${encodeURIComponent(username)}`);
    if (res.status !== 200) return null;
    const profile = parseProfilePage(res.html);
    if (profile.kind === 'group')
      return `@${username} is a group, not a channel. Telegram shows only channels on the web, so its messages and topics cannot be read here.`;
    if (profile.kind === 'channel')
      return `@${username} is a channel whose owner has turned off the public web preview, so its posts cannot be read here.`;
    return `@${username} is not a public channel (it does not exist, or it is a person or a bot).`;
  }

  /** One page read: budget first (never waits), no redirects followed, 429 pauses every read. */
  async #get(path: string): Promise<{ status: number; html: string }> {
    if (!this.#limiter.tryAcquire()) {
      const until = this.#limiter.pausedUntil;
      throw new TelegramPreviewError(
        'rate_limited',
        until
          ? `Telegram asked us to slow down; reading again after ${new Date(until).toISOString().slice(11, 19)} UTC`
          : 'Too many channel reads this minute; trying again shortly',
      );
    }
    let res: Response;
    let html: string;
    try {
      res = await this.#fetch(`${this.#baseUrl}${path}`, {
        // A redirect to t.me/<name> means there is no public preview; following it gains nothing.
        redirect: 'manual',
        headers: { accept: 'text/html' },
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      html = await res.text();
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } };
      if (e.name === 'TimeoutError')
        throw new TelegramPreviewError('timeout', `No answer within ${this.#timeoutMs / 1000} s`);
      throw new TelegramPreviewError('network', `Network error: ${e.cause?.code ?? e.message}`);
    }
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const pauseMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1_000 : 60_000;
      this.#limiter.pause(pauseMs);
      const until = this.#now() + pauseMs;
      if (until > this.#loggedPause)
        this.#log.warn({ pauseMs }, 'Telegram answered 429; pausing channel reads');
      this.#loggedPause = until;
      throw new TelegramPreviewError('rate_limited', `Telegram asked us to slow down (HTTP 429)`);
    }
    return { status: res.status, html };
  }
}
