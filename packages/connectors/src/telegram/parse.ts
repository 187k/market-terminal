// Parser for the public web preview of a Telegram channel (https://t.me/s/<channel>).
//
// The page is meant for browsers and its markup is not a documented API [O]: class names such as
// `tgme_widget_message_wrap` were read from live pages (fixtures recorded 2026-12-15 with
// tools/record-telegram.mjs). Anything the parser cannot find is reported as missing (null / empty),
// never filled in. Hand-written string scanning, no HTML library: the page is small (~150 KB) and
// only a handful of classes matter.
import type {
  TelegramChannelInfo,
  TelegramLinkPreview,
  TelegramMedia,
  TelegramPost,
  TelegramTextRun,
} from '@mip/core';

export interface ChannelPage {
  /** Null when the page has no channel header: not a channel page at all. */
  info: TelegramChannelInfo | null;
  /** Oldest first, as the page lists them. */
  posts: TelegramPost[];
}

const MESSAGE_WRAP = '<div class="tgme_widget_message_wrap';

export function parseChannelPage(html: string, username: string): ChannelPage {
  const info = parseChannelInfo(html, username);
  const chunks = html.split(MESSAGE_WRAP).slice(1);
  const posts: TelegramPost[] = [];
  for (const chunk of chunks) {
    const post = parsePost(chunk);
    if (post) posts.push(post);
  }
  return { info, posts };
}

function parseChannelInfo(html: string, username: string): TelegramChannelInfo | null {
  const title = between(html, 'class="tgme_channel_info_header_title">', '</div>');
  if (title === null) return null;
  const header = between(html, 'class="tgme_channel_info_header">', 'class="tgme_channel_info_counters"');
  const avatar = header === null ? null : /<img src="([^"]+)"/.exec(header)?.[1];
  const shownName = /class="tgme_channel_info_header_username"><a href="[^"]*">@([A-Za-z0-9_]+)</.exec(
    html,
  )?.[1];
  const subscribers =
    /<span class="counter_value">([^<]+)<\/span>\s*<span class="counter_type">subscribers?<\/span>/.exec(
      html,
    )?.[1];
  return {
    // Telegram shows the name in its own spelling (e.g. "BIoomberg"); prefer that to what was typed.
    username: shownName && shownName.toLowerCase() === username.toLowerCase() ? shownName : username,
    title: plainText(title),
    avatarUrl: httpsUrl(avatar ? decodeEntities(avatar) : null),
    subscribers: subscribers ? decodeEntities(subscribers).trim() : null,
  };
}

function parsePost(chunk: string): TelegramPost | null {
  const ref = /data-post="([A-Za-z0-9_]+)\/(\d+)"/.exec(chunk);
  if (!ref) return null;
  const [, channel, num] = ref as unknown as [string, string, string];
  const id = Number(num);

  const dateRaw = /class="tgme_widget_message_date"[^>]*>\s*<time datetime="([^"]+)"/.exec(chunk)?.[1];
  const date = dateRaw ? Date.parse(dateRaw) : Number.NaN;
  const views = /<span class="tgme_widget_message_views">([^<]+)<\/span>/.exec(chunk)?.[1];

  const forwardedBlock = between(chunk, 'class="tgme_widget_message_forwarded_from accent_color">', '</div>');
  const forwardedFrom =
    forwardedBlock === null
      ? null
      : plainText(forwardedBlock)
          .replace(/^Forwarded from\s*/i, '')
          .trim();

  // `js-message_text` is the post's own text; a quoted reply uses `js-message_reply_text`.
  const textHtml = elementBody(chunk, '<div class="tgme_widget_message_text js-message_text"');
  const text = textHtml === null ? [] : parseRichText(textHtml);
  const media = parseMedia(chunk);
  const linkPreview = parseLinkPreview(chunk);

  return {
    id,
    url: `https://t.me/${channel}/${id}`,
    date: Number.isFinite(date) ? date : null,
    views: views ? decodeEntities(views).trim() : null,
    text,
    media,
    linkPreview,
    forwardedFrom,
    // Polls, files, stickers, voice messages… have no web rendering we read; say so instead of
    // showing an empty post.
    unsupported: text.length === 0 && media.length === 0 && linkPreview === null,
  };
}

function parseMedia(chunk: string): TelegramMedia[] {
  const out: TelegramMedia[] = [];
  const re =
    /<a class="tgme_widget_message_(photo_wrap|video_player)[^"]*"[^>]*>|<div class="tgme_widget_message_roundvideo_player[^"]*"[^>]*>/g;
  for (const m of chunk.matchAll(re)) {
    const tag = m[0];
    const at = m.index;
    if (m[1] === 'photo_wrap') {
      const href = attr(tag, 'href');
      if (!href) continue;
      out.push({ kind: 'photo', thumbUrl: backgroundUrl(tag), href, duration: null });
    } else if (m[1] === 'video_player') {
      const href = attr(tag, 'href');
      if (!href) continue;
      const end = chunk.indexOf('</a>', at);
      const body = chunk.slice(at, end < 0 ? undefined : end);
      const thumb = /class="tgme_widget_message_video_thumb"[^>]*>/.exec(body)?.[0];
      out.push({
        kind: 'video',
        thumbUrl: thumb ? backgroundUrl(thumb) : null,
        href,
        duration: /class="message_video_duration[^"]*">([^<]+)</.exec(body)?.[1] ?? null,
      });
    } else {
      // Round video messages have no link of their own; the post link opens them.
      const body = chunk.slice(at, at + 4_000);
      const thumb = /class="tgme_widget_message_roundvideo_thumb"[^>]*>/.exec(body)?.[0];
      const href = /href="(https:\/\/t\.me\/[^"]+)" class="message_media_view_in_telegram"/.exec(body)?.[1];
      if (!href) continue;
      out.push({
        kind: 'round_video',
        thumbUrl: thumb ? backgroundUrl(thumb) : null,
        href,
        duration: /class="tgme_widget_message_roundvideo_duration[^"]*">([^<]+)</.exec(body)?.[1] ?? null,
      });
    }
  }
  return out;
}

function parseLinkPreview(chunk: string): TelegramLinkPreview | null {
  const start = chunk.indexOf('<a class="tgme_widget_message_link_preview"');
  if (start < 0) return null;
  const end = chunk.indexOf('</a>', start);
  const body = chunk.slice(start, end < 0 ? undefined : end);
  const url = httpsUrl(attr(body.slice(0, body.indexOf('>') + 1), 'href'));
  if (!url) return null;
  const field = (cls: string) => {
    const v = between(body, `class="${cls}`, '</div>');
    if (v === null) return null;
    const t = plainText(v.slice(v.indexOf('>') + 1)).trim();
    return t.length > 0 ? t : null;
  };
  const image = /class="link_preview_(?:right_)?image"[^>]*>/.exec(body)?.[0];
  return {
    url,
    siteName: field('link_preview_site_name'),
    title: field('link_preview_title'),
    description: field('link_preview_description'),
    imageUrl: image ? backgroundUrl(image) : null,
  };
}

type Flag = 'bold' | 'italic' | 'code' | 'spoiler' | 'emoji' | 'link' | null;

const VOID_TAGS = new Set(['br', 'img', 'wbr', 'hr']);

/** Telegram's message HTML → text runs. Unknown tags keep their text and lose their formatting. */
export function parseRichText(html: string): TelegramTextRun[] {
  const runs: TelegramTextRun[] = [];
  const stack: { tag: string; flag: Flag; href?: string }[] = [];
  const push = (t: string) => {
    if (t.length === 0) return;
    const has = (f: Flag) => stack.some((s) => s.flag === f);
    // Emoji are drawn as <i class="emoji"><b>😀</b></i>: the <b>/<i> there is not formatting.
    const emoji = has('emoji');
    const link = [...stack].reverse().find((s) => s.flag === 'link');
    const run: TelegramTextRun = { t };
    if (link?.href) run.href = link.href;
    if (!emoji && has('bold')) run.bold = true;
    if (!emoji && has('italic')) run.italic = true;
    if (has('code')) run.code = true;
    if (has('spoiler')) run.spoiler = true;
    const last = runs.at(-1);
    if (last && sameFormat(last, run)) last.t += t;
    else runs.push(run);
  };

  for (const m of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)([^>]*)>|([^<]+)/g)) {
    if (m[4] !== undefined) {
      push(decodeEntities(m[4]));
      continue;
    }
    const closing = m[1] === '/';
    const tag = m[2]!.toLowerCase();
    const attrs = m[3] ?? '';
    if (tag === 'br') {
      push('\n');
      continue;
    }
    if (VOID_TAGS.has(tag) || attrs.endsWith('/')) continue;
    if (closing) {
      const i = stack.map((s) => s.tag).lastIndexOf(tag);
      if (i >= 0) stack.length = i;
      if (tag === 'blockquote' || tag === 'pre') push('\n');
      continue;
    }
    let flag: Flag = null;
    let href: string | undefined;
    if (tag === 'b' || tag === 'strong') flag = 'bold';
    else if (tag === 'i' && /class="emoji"/.test(attrs)) flag = 'emoji';
    else if (tag === 'i' || tag === 'em') flag = 'italic';
    else if (tag === 'code' || tag === 'pre') flag = 'code';
    else if (tag === 'tg-spoiler' || /class="tg-spoiler"/.test(attrs)) flag = 'spoiler';
    else if (tag === 'a') {
      flag = 'link';
      href = httpsUrl(attr(`<a${attrs}>`, 'href'), true) ?? undefined;
    }
    if (tag === 'blockquote' || tag === 'pre') {
      const last = runs.at(-1);
      if (last && !last.t.endsWith('\n')) push('\n');
    }
    stack.push({ tag, flag, ...(href ? { href } : {}) });
  }

  // Drop leading / trailing blank lines.
  const first = runs[0];
  if (first) first.t = first.t.replace(/^\s+/, '');
  const last = runs.at(-1);
  if (last) last.t = last.t.replace(/\s+$/, '');
  return runs.filter((r) => r.t.length > 0);
}

function sameFormat(a: TelegramTextRun, b: TelegramTextRun): boolean {
  return (
    a.href === b.href &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.code === b.code &&
    a.spoiler === b.spoiler
  );
}

/** Inner HTML of the element whose opening tag starts with `open`, matching nested <div>s. */
function elementBody(html: string, open: string): string | null {
  const start = html.indexOf(open);
  if (start < 0) return null;
  const bodyStart = html.indexOf('>', start) + 1;
  let depth = 1;
  const re = /<(\/?)div\b[^>]*>/g;
  re.lastIndex = bodyStart;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[1] === '/' ? -1 : 1;
    if (depth === 0) return html.slice(bodyStart, m.index);
  }
  return null;
}

function between(s: string, start: string, end: string): string | null {
  const i = s.indexOf(start);
  if (i < 0) return null;
  const from = i + start.length;
  const j = s.indexOf(end, from);
  return j < 0 ? null : s.slice(from, j);
}

function attr(tag: string, name: string): string | null {
  const v = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  return v === undefined ? null : decodeEntities(v);
}

function backgroundUrl(tag: string): string | null {
  const v = /background-image:url\('([^']+)'\)/.exec(tag)?.[1];
  return httpsUrl(v ? decodeEntities(v) : null);
}

/**
 * Only absolute http(s) URLs leave the parser (protocol-relative ones become https). Images must be
 * https; links may be http when `allowHttp`. Anything else (javascript:, tg:, relative) is dropped.
 */
function httpsUrl(raw: string | null | undefined, allowHttp = false): string | null {
  if (!raw) return null;
  const url = raw.startsWith('//') ? `https:${raw}` : raw;
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' || (allowHttp && u.protocol === 'http:')) return u.href;
  } catch {
    // not a URL
  }
  return null;
}

function plainText(html: string): string {
  return decodeEntities(html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '')).trim();
}

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const code =
        body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED[body] ?? whole;
  });
}

/**
 * What a name is, from its profile page (https://t.me/<name>), for names without a web preview:
 * - `group`: "N members" (groups and forums; Telegram has no web preview for them) [O]
 * - `channel`: "N subscribers" (a channel whose owner turned the preview off) [O]
 * - `other`: neither (no such name, a person or a bot: the page is a "Contact @name" card) [O]
 */
export interface ProfilePage {
  kind: 'group' | 'channel' | 'other';
  title: string | null;
}

export function parseProfilePage(html: string): ProfilePage {
  const extra = /<div class="tgme_page_extra">([^<]*)</.exec(html)?.[1];
  const title = /<meta property="og:title" content="([^"]*)"/.exec(html)?.[1];
  const text = extra ? decodeEntities(extra) : '';
  const kind = /\bmembers?\b/i.test(text) ? 'group' : /\bsubscribers?\b/i.test(text) ? 'channel' : 'other';
  return { kind, title: kind === 'other' || !title ? null : decodeEntities(title) };
}
