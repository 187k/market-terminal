import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { silentLogger, startHttpServer, type TestHttpServer } from '../test-support/servers.js';
import {
  decodeEntities,
  parseChannelPage,
  parseProfilePage,
  parseRichText,
  TelegramPreviewClient,
} from './index.js';

// Public web previews (https://t.me/s/<channel>) recorded on 2026-12-15 with
// tools/record-telegram.mjs: BIoomberg (photos, albums, videos, a hidden forward), daycapital3
// (code, a reply quote, a link preview) and whitelist1 (links and link previews on every post).
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}.html`, import.meta.url), 'utf8');

describe('parseChannelPage (recorded pages)', () => {
  it('reads the channel header', () => {
    const { info } = parseChannelPage(fixture('BIoomberg'), 'bioomberg');
    expect(info).toMatchObject({ username: 'BIoomberg', title: 'Bloomberg', subscribers: '72.9K' });
    expect(info?.avatarUrl).toMatch(/^https:\/\/cdn\d\.telesco\.pe\/file\//);
  });

  it('reads every post with its number, time, views and link, oldest first', () => {
    const { posts } = parseChannelPage(fixture('BIoomberg'), 'BIoomberg');
    expect(posts).toHaveLength(12);
    expect(posts.map((p) => p.id)).toEqual([...posts.map((p) => p.id)].sort((a, b) => a - b));
    const first = posts[0]!;
    expect(first.id).toBe(54174);
    expect(first.url).toBe('https://t.me/BIoomberg/54174');
    expect(first.date).toBe(Date.parse('2026-12-15T07:51:42Z'));
    expect(first.views).toBe('9.02K');
    for (const p of posts) {
      expect(p.date).not.toBeNull();
      expect(p.views).not.toBeNull();
      expect(p.unsupported).toBe(false);
    }
  });

  it('reads albums of photos and videos with thumbnails and durations', () => {
    const { posts } = parseChannelPage(fixture('BIoomberg'), 'BIoomberg');
    const album = posts.find((p) => p.id === 54174)!;
    expect(album.media.map((m) => m.kind)).toEqual(['video', 'photo', 'photo', 'photo']);
    expect(album.media[0]).toMatchObject({ href: 'https://t.me/BIoomberg/54174?single', duration: '0:42' });
    for (const m of album.media) expect(m.thumbUrl).toMatch(/^https:\/\/cdn\d\.telesco\.pe\/file\//);
    expect(posts.find((p) => p.id === 54189)!.media).toHaveLength(5);
  });

  it('keeps bold text, links and emoji, without emoji markup turning bold', () => {
    const { posts } = parseChannelPage(fixture('BIoomberg'), 'BIoomberg');
    const post = posts.find((p) => p.id === 54182)!;
    expect(post.text[0]).toEqual({ t: '☄️🇺🇸' });
    expect(post.text[1]).toEqual({ t: 'GOOGLE ', bold: true });
    expect(post.text[2]).toEqual({
      t: 'ПРЕДСТАВИЛА',
      href: 'https://blog.google/innovation-and-ai/products/gemini-app/new-gemini-agent/',
      bold: true,
    });
  });

  it('reports a forward whose source Telegram hides as an empty name', () => {
    const { posts } = parseChannelPage(fixture('BIoomberg'), 'BIoomberg');
    expect(posts.find((p) => p.id === 54185)!.forwardedFrom).toBe('');
    expect(posts.find((p) => p.id === 54186)!.forwardedFrom).toBeNull();
  });

  it('reads code, and takes the post text rather than a quoted reply', () => {
    const { posts } = parseChannelPage(fixture('daycapital3'), 'daycapital3');
    const post = posts.find((p) => p.id === 10702)!;
    expect(post.text.slice(0, 4)).toEqual([
      { t: '🤑' },
      { t: '$GAZP (Газпром)', bold: true },
      { t: ' только что открыли ' },
      { t: 'ЛОНГ', code: true },
    ]);
    // Every post's text is its own: the quoted reply's spoiler text never leaks in.
    for (const p of posts) expect(p.text.some((r) => r.t.includes('Update Financial System'))).toBe(false);
  });

  it('reads link previews', () => {
    const { posts } = parseChannelPage(fixture('daycapital3'), 'daycapital3');
    expect(posts.find((p) => p.id === 10700)!.linkPreview).toEqual({
      url: 'https://t.me/addemoji/daycapital3',
      siteName: 'Telegram',
      title: '@daycapital3',
      description: 'Emojipack with 125 emoji for Telegram Premium subscribers.',
      imageUrl: null,
    });
    const wl = parseChannelPage(fixture('whitelist1'), 'whitelist1').posts;
    expect(wl).toHaveLength(20);
    const withImage = wl.filter((p) => p.linkPreview?.imageUrl);
    expect(withImage.length).toBeGreaterThan(10);
    for (const p of withImage) expect(p.linkPreview!.imageUrl).toMatch(/^https:\/\//);
  });

  it('returns no channel for a page without a channel header', () => {
    expect(parseChannelPage('<html><body>Something else</body></html>', 'x')).toEqual({
      info: null,
      posts: [],
    });
  });
});

describe('parseProfilePage (recorded pages)', () => {
  // Profile pages (https://t.me/<name>) of names without a web preview, recorded 2026-12-15.
  it('tells a group, a channel with its preview off and an unknown name apart', () => {
    expect(parseProfilePage(fixture('hunter_ovrtk.profile'))).toEqual({ kind: 'group', title: 'HUNTER' });
    expect(parseProfilePage(fixture('maxshitpostit.profile'))).toEqual({
      kind: 'channel',
      title: 'Секретный',
    });
    expect(parseProfilePage(fixture('nonexistent_qq_zz_123.profile'))).toEqual({
      kind: 'other',
      title: null,
    });
  });
});

describe('parseRichText', () => {
  it('turns line breaks into newlines, decodes entities and trims the ends', () => {
    expect(parseRichText('<br/>Price &#036;5&amp;up<br/>next&#33;<br/>')).toEqual([
      { t: 'Price $5&up\nnext!' },
    ]);
  });

  it('drops links that are not http(s), keeping their text', () => {
    expect(parseRichText('<a href="javascript:alert(1)">x</a> <a href="?q=%23btc">#btc</a>')).toEqual([
      { t: 'x #btc' },
    ]);
  });

  it('marks spoilers and italics, and separates quotes from the text around them', () => {
    expect(parseRichText('a<blockquote><i>q</i></blockquote>b <tg-spoiler>s</tg-spoiler>')).toEqual([
      { t: 'a\n' },
      { t: 'q', italic: true },
      { t: '\nb ' },
      { t: 's', spoiler: true },
    ]);
  });

  it('leaves unknown entities alone', () => {
    expect(decodeEntities('&bogus; &#0; &#x1F600;')).toBe('&bogus; &#0; 😀');
  });
});

describe('TelegramPreviewClient', () => {
  let server: TestHttpServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it('reads /s/<channel> and parses it', async () => {
    server = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(fixture('BIoomberg'));
    });
    const client = new TelegramPreviewClient({ logger: silentLogger, baseUrl: server.baseUrl });
    const page = await client.channel('BIoomberg');
    expect(server.hits[0]!.path).toBe('/s/BIoomberg');
    expect(page.info?.title).toBe('Bloomberg');
    expect(page.posts).toHaveLength(12);
  });

  it.each([
    ['hunter_ovrtk', /is a group, not a channel/],
    ['maxshitpostit', /turned off the public web preview/],
    ['nonexistent_qq_zz_123', /does not exist, or it is a person or a bot/],
  ])('explains why @%s has no preview, without following the redirect', async (name, why) => {
    server = await startHttpServer((req, res) => {
      if (req.url?.startsWith('/s/')) {
        res.writeHead(302, { location: `/${name}` });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(fixture(`${name}.profile`));
    });
    const client = new TelegramPreviewClient({ logger: silentLogger, baseUrl: server.baseUrl });
    const err = await client.channel(name).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'not_public' });
    expect((err as Error).message).toMatch(why);
    expect(server.hits.map((h) => h.path)).toEqual([`/s/${name}`, `/${name}`]);
  });

  it('pauses every read after a 429 for Retry-After, without retrying', async () => {
    let now = 1_000_000;
    server = await startHttpServer((_req, res) => {
      res.writeHead(429, { 'retry-after': '30' });
      res.end();
    });
    const client = new TelegramPreviewClient({
      logger: silentLogger,
      baseUrl: server.baseUrl,
      now: () => now,
    });
    await expect(client.channel('first_one')).rejects.toMatchObject({ kind: 'rate_limited' });
    expect(client.pausedUntil).toBe(now + 30_000);
    await expect(client.channel('second_one')).rejects.toMatchObject({ kind: 'rate_limited' });
    expect(server.hits).toHaveLength(1);
    now += 31_000;
    expect(client.pausedUntil).toBeNull();
  });

  it('refuses reads beyond its per-minute budget instead of queueing them', async () => {
    server = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(fixture('daycapital3'));
    });
    const client = new TelegramPreviewClient({ logger: silentLogger, baseUrl: server.baseUrl, perMinute: 2 });
    await client.channel('daycapital3');
    await client.channel('daycapital3');
    await expect(client.channel('daycapital3')).rejects.toMatchObject({ kind: 'rate_limited' });
    expect(server.hits).toHaveLength(2);
  });

  it('reports a page without a channel header as a layout problem', async () => {
    server = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>changed</html>');
    });
    const client = new TelegramPreviewClient({ logger: silentLogger, baseUrl: server.baseUrl });
    await expect(client.channel('some_channel')).rejects.toMatchObject({ kind: 'layout' });
  });
});
