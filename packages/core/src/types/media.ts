// Media page: public Telegram channels read from their web preview (https://t.me/s/<channel>).
// Browser-safe: types and constants only.

/**
 * A Telegram username as Telegram allows it: 5–32 letters, digits and underscores, starting with a
 * letter. Accepts the forms people paste ("@name", "t.me/name", "https://t.me/s/name") and returns
 * the bare name, or null.
 */
export function normaliseTelegramUsername(input: string): string | null {
  const name = input
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^(www\.)?(t\.me|telegram\.me)\/(s\/)?/i, '')
    .replace(/^@/, '')
    .replace(/[/?#].*$/, '');
  return /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(name) ? name : null;
}

/** Pieces of pasted text that may be channel names: split on spaces, commas, semicolons, new lines. */
export function splitTelegramInput(text: string): string[] {
  return text.split(/[\s,;]+/).filter((t) => t.length > 0);
}

/** Titles of Media sections and subcategories: 1–40 characters after trimming. */
export const MEDIA_TITLE_MAX = 40;

/** A tab of the Media page ("Cryptocurrency", "Russia news"…). */
export interface MediaSectionDto {
  id: number;
  title: string;
  /** Tab order, 0 first. */
  position: number;
}

/** A subcategory inside a section ("Global News", "Influencers"…). */
export interface MediaCategoryDto {
  id: number;
  sectionId: number;
  title: string;
  /** Order inside the section, 0 first. */
  position: number;
}

/** One channel on the Media page (stored in Postgres, edited on the page). */
export interface MediaChannelDto {
  id: number;
  /** Telegram username without "@". */
  username: string;
  categoryId: number;
  /** Order inside the subcategory, 0 first. */
  position: number;
}

/** The whole Media layout, each list sorted by position (channels by subcategory, then position). */
export interface MediaChannelsResponse {
  sections: MediaSectionDto[];
  categories: MediaCategoryDto[];
  channels: MediaChannelDto[];
}

/** Outcome of one name in a bulk add. */
export interface MediaAddResult {
  /** What was typed for this channel. */
  input: string;
  ok: boolean;
  /** The saved channel when `ok`. */
  channel?: MediaChannelDto;
  /** Why it was not added when not `ok`. */
  message?: string;
}

export interface MediaAddResponse {
  results: MediaAddResult[];
  layout: MediaChannelsResponse;
}

/** A run of post text. Line breaks are "\n" inside `t`; only http(s) links are kept. */
export interface TelegramTextRun {
  t: string;
  href?: string;
  bold?: true;
  italic?: true;
  code?: true;
  /** Hidden in Telegram until tapped. */
  spoiler?: true;
}

export interface TelegramMedia {
  kind: 'photo' | 'video' | 'round_video';
  /** Picture (photo) or still frame (video) on Telegram's CDN; null when the page has none. */
  thumbUrl: string | null;
  /** Opens this item in Telegram. */
  href: string;
  /** Video length as Telegram shows it ("0:42"), when shown. */
  duration: string | null;
}

export interface TelegramLinkPreview {
  url: string;
  siteName: string | null;
  title: string | null;
  description: string | null;
  imageUrl: string | null;
}

export interface TelegramPost {
  /** Message number in the channel. */
  id: number;
  /** https://t.me/<channel>/<id> */
  url: string;
  /** Unix ms; null when the page gave no parseable time. */
  date: number | null;
  /** View count as Telegram prints it ("8.98K"); null when not shown. */
  views: string | null;
  text: TelegramTextRun[];
  media: TelegramMedia[];
  linkPreview: TelegramLinkPreview | null;
  /** Name of the source when the post was forwarded ("" when Telegram hides it). */
  forwardedFrom: string | null;
  /** The post has content the web preview cannot show (poll, file, sticker…). */
  unsupported: boolean;
}

export interface TelegramChannelInfo {
  username: string;
  title: string;
  avatarUrl: string | null;
  /** Subscriber count as Telegram prints it ("72.9K"); null when not shown. */
  subscribers: string | null;
}

/**
 * Latest posts of one Media channel, oldest first (as Telegram lists them). `fetchedAt` is when
 * the shown posts were read; when the last read failed, `error` says why and the posts (if any)
 * are the last good ones, so the page can show them as out of date instead of hiding them.
 */
export interface MediaFeedResponse {
  channel: MediaChannelDto;
  info: TelegramChannelInfo | null;
  posts: TelegramPost[];
  fetchedAt: number | null;
  error: string | null;
}
