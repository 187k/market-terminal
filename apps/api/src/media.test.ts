import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChannelPage } from '@mip/connectors';
import {
  createLogger,
  normaliseTelegramUsername,
  splitTelegramInput,
  type MediaCategoryDto,
  type MediaChannelDto,
  type MediaChannelsResponse,
  type MediaSectionDto,
} from '@mip/core';
import { SESSION_COOKIE } from './auth.js';
import { createMediaSource, placeItem, type MediaSource, type MediaStore } from './media.js';
import { buildServer } from './server.js';
import { MemorySessionStore } from './sessions.js';

/** In-memory store seeded as `{ section: { subcategory: [channels] } }`. */
class MemoryStore implements MediaStore {
  sections: MediaSectionDto[] = [];
  categories: MediaCategoryDto[] = [];
  channels: MediaChannelDto[] = [];
  #id = 0;
  constructor(seed: Record<string, Record<string, string[]>> = {}) {
    for (const [st, cats] of Object.entries(seed)) {
      const s = { id: ++this.#id, title: st, position: this.sections.length };
      this.sections.push(s);
      for (const [ct, names] of Object.entries(cats)) {
        const c = {
          id: ++this.#id,
          sectionId: s.id,
          title: ct,
          position: this.categories.filter((x) => x.sectionId === s.id).length,
        };
        this.categories.push(c);
        names.forEach((u, i) =>
          this.channels.push({ id: ++this.#id, username: u, categoryId: c.id, position: i }),
        );
      }
    }
  }
  async layout(): Promise<MediaChannelsResponse> {
    return {
      sections: this.sections.map((r) => ({ ...r })),
      categories: this.categories.map((r) => ({ ...r })),
      channels: this.channels.map((r) => ({ ...r })),
    };
  }
  async createSection(title: string, position: number) {
    const row = { id: ++this.#id, title, position };
    this.sections.push(row);
    return { ...row };
  }
  async createCategory(sectionId: number, title: string, position: number) {
    const row = { id: ++this.#id, sectionId, title, position };
    this.categories.push(row);
    return { ...row };
  }
  async createChannel(username: string, categoryId: number, position: number) {
    const row = { id: ++this.#id, username, categoryId, position };
    this.channels.push(row);
    return { ...row };
  }
  async save(changes: Partial<MediaChannelsResponse>) {
    for (const r of changes.sections ?? [])
      Object.assign(
        this.sections.find((x) => x.id === r.id)!,
        r,
      );
    for (const r of changes.categories ?? [])
      Object.assign(
        this.categories.find((x) => x.id === r.id)!,
        r,
      );
    for (const r of changes.channels ?? [])
      Object.assign(
        this.channels.find((x) => x.id === r.id)!,
        r,
      );
  }
  async removeSection(id: number) {
    this.sections = this.sections.filter((r) => r.id !== id);
  }
  async removeCategory(id: number) {
    this.categories = this.categories.filter((r) => r.id !== id);
  }
  async removeChannel(id: number) {
    this.channels = this.channels.filter((r) => r.id !== id);
  }
  /** "Section/Subcategory/position:name" per channel, in page order. */
  view(): string[] {
    const sec = (id: number) => this.sections.find((s) => s.id === id)!;
    return [...this.channels]
      .map((ch) => {
        const c = this.categories.find((x) => x.id === ch.categoryId)!;
        return { ch, c, s: sec(c.sectionId) };
      })
      .sort(
        (a, b) => a.s.position - b.s.position || a.c.position - b.c.position || a.ch.position - b.ch.position,
      )
      .map(({ ch, c, s }) => `${s.title}/${c.title}/${ch.position}:${ch.username}`);
  }
}

const page = (username: string, postId = 1): ChannelPage => ({
  info: { username, title: username.toUpperCase(), avatarUrl: null, subscribers: '1K' },
  posts: [
    {
      id: postId,
      url: `https://t.me/${username}/${postId}`,
      date: 1,
      views: '10',
      text: [{ t: 'hello' }],
      media: [],
      linkPreview: null,
      forwardedFrom: null,
      unsupported: false,
    },
  ],
});

const err = (kind: string, message: string) => Object.assign(new Error(message), { kind });

const SEED = {
  Crypto: { Global: ['alpha_channel', 'beta_channel'], Quotes: [] as string[] },
  News: { World: ['news_channel'] },
};

describe('placeItem', () => {
  const rows = [
    { id: 1, g: 1, position: 0 },
    { id: 2, g: 1, position: 1 },
    { id: 3, g: 2, position: 0 },
  ];
  const order = (l: typeof rows) => l.map((r) => `${r.g}:${r.position}:${r.id}`);

  it('moves a row inside its group', () => {
    expect(order(placeItem(rows, 'g', 2, 1, 0))).toEqual(['1:0:2', '1:1:1', '2:0:3']);
  });

  it('moves a row to another group and closes the gap it left', () => {
    expect(order(placeItem(rows, 'g', 1, 2, 0))).toEqual(['1:0:2', '2:0:1', '2:1:3']);
  });

  it('clamps a position past the end, and works without groups', () => {
    expect(order(placeItem(rows, 'g', 1, 2, 99))).toEqual(['1:0:2', '2:0:3', '2:1:1']);
    expect(placeItem(rows, null, 3, null, 0).map((r) => [r.id, r.position])).toEqual([
      [3, 0],
      [1, 1],
      [2, 2],
    ]);
  });
});

describe('channel names', () => {
  it('accepts the forms people paste and rejects anything else', () => {
    expect(normaliseTelegramUsername('@BIoomberg')).toBe('BIoomberg');
    expect(normaliseTelegramUsername(' https://t.me/s/drops_daily?before=3 ')).toBe('drops_daily');
    expect(normaliseTelegramUsername('t.me/whitelist1')).toBe('whitelist1');
    expect(normaliseTelegramUsername('abc')).toBeNull();
    expect(normaliseTelegramUsername('1channel')).toBeNull();
    expect(normaliseTelegramUsername('bad-name')).toBeNull();
    expect(normaliseTelegramUsername('https://example.com/channel')).toBeNull();
  });

  it('splits a pasted list on spaces, commas, semicolons and new lines', () => {
    expect(splitTelegramInput(' @a_chan  @b_chan,t.me/c_chan;\n@d_chan ')).toEqual([
      '@a_chan',
      '@b_chan',
      't.me/c_chan',
      '@d_chan',
    ]);
  });
});

describe('createMediaSource', () => {
  let now = 1_000_000;
  let reads: string[] = [];
  let next: (u: string) => Promise<ChannelPage> = async (u) => page(u);
  let store: MemoryStore;
  let media: MediaSource;
  const cat = (title: string) => store.categories.find((c) => c.title === title)!.id;
  const sec = (title: string) => store.sections.find((s) => s.title === title)!.id;

  beforeEach(() => {
    now = 1_000_000;
    reads = [];
    next = async (u) => page(u);
    store = new MemoryStore(SEED);
    media = createMediaSource({
      store,
      read: (u) => {
        reads.push(u);
        return next(u);
      },
      refreshMs: 60_000,
      now: () => now,
    });
  });

  it('returns the layout in page order', async () => {
    const l = await media.layout();
    expect(l.sections.map((s) => s.title)).toEqual(['Crypto', 'News']);
    expect(l.categories.map((c) => c.title)).toEqual(['Global', 'Quotes', 'World']);
    expect(l.channels.map((c) => c.username)).toEqual(['alpha_channel', 'beta_channel', 'news_channel']);
  });

  it('reads a channel once per refresh interval however often it is asked', async () => {
    const id = store.channels[0]!.id;
    const [a, b] = await Promise.all([media.feed(id), media.feed(id)]);
    expect(a?.posts).toHaveLength(1);
    expect(b?.info?.title).toBe('ALPHA_CHANNEL');
    expect(reads).toEqual(['alpha_channel']);
    now += 59_000;
    await media.feed(id);
    expect(reads).toHaveLength(1);
    now += 2_000;
    await media.feed(id);
    expect(reads).toHaveLength(2);
    expect(await media.feed(999)).toBeNull();
  });

  it('keeps the last good posts when a read fails and says why', async () => {
    const id = store.channels[0]!.id;
    await media.feed(id);
    next = async () => {
      throw err('http', 'Telegram answered HTTP 500');
    };
    now += 61_000;
    const feed = await media.feed(id);
    expect(feed).toMatchObject({ fetchedAt: 1_000_000, error: 'Telegram answered HTTP 500' });
    expect(feed?.posts).toHaveLength(1);
    await media.feed(id);
    expect(reads).toHaveLength(2);
  });

  it('asks again on the next request after being rate limited (nothing was sent)', async () => {
    const id = store.channels[0]!.id;
    next = async () => {
      throw err('rate_limited', 'Too many channel reads this minute; trying again shortly');
    };
    expect(await media.feed(id)).toMatchObject({ posts: [], fetchedAt: null });
    next = async (u) => page(u);
    expect(await media.feed(id)).toMatchObject({ error: null, posts: [{ id: 1 }] });
  });

  it('adds several pasted channels at once and reports each one', async () => {
    next = async (u) => {
      if (u === 'ghost_group') throw err('not_public', '@ghost_group is a group, not a channel.');
      return page(u === 'mixed_case' ? 'Mixed_Case' : u);
    };
    const r = await media.addChannels({
      usernames: '@gamma_channel t.me/mixed_case, x\n@ALPHA_channel @ghost_group @gamma_channel',
      categoryId: cat('Quotes'),
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.results.map((x) => [x.input, x.ok, x.message ?? x.channel?.username])).toEqual([
      ['@gamma_channel', true, 'gamma_channel'],
      ['t.me/mixed_case', true, 'Mixed_Case'],
      ['x', false, 'Not a channel name (5–32 letters, digits or _, as in @name)'],
      ['@ALPHA_channel', false, '@ALPHA_channel is already on the page'],
      ['@ghost_group', false, '@ghost_group is a group, not a channel.'],
      ['@gamma_channel', false, '@gamma_channel is already on the page'],
    ]);
    expect(store.view()).toContain('Crypto/Quotes/1:Mixed_Case');
    // Adding filled the cache: no second read for the feed.
    await media.feed(r.value.results[0]!.channel!.id);
    expect(reads).toEqual(['gamma_channel', 'mixed_case', 'ghost_group']);
    expect(r.value.layout.channels).toHaveLength(5);
  });

  it('refuses an add without names or with an unknown subcategory', async () => {
    expect(await media.addChannels({ usernames: ' ', categoryId: cat('Global') })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await media.addChannels({ usernames: '@good_name', categoryId: 999 })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(reads).toEqual([]);
  });

  it('moves and removes channels, keeping positions without gaps', async () => {
    const alpha = store.channels.find((c) => c.username === 'alpha_channel')!.id;
    const moved = await media.moveChannel(alpha, { categoryId: cat('World'), position: 0 });
    expect(moved.ok).toBe(true);
    expect(store.view()).toEqual([
      'Crypto/Global/0:beta_channel',
      'News/World/0:alpha_channel',
      'News/World/1:news_channel',
    ]);
    expect(await media.moveChannel(alpha, { position: -1 })).toMatchObject({ ok: false, status: 400 });
    expect(await media.moveChannel(alpha, { categoryId: 999 })).toMatchObject({ ok: false, status: 400 });
    expect(await media.moveChannel(999, {})).toMatchObject({ ok: false, status: 404 });
    expect((await media.removeChannel(alpha)).ok).toBe(true);
    expect(await media.removeChannel(alpha)).toMatchObject({ ok: false, status: 404 });
    expect(store.view()).toEqual(['Crypto/Global/0:beta_channel', 'News/World/0:news_channel']);
  });

  it('adds, renames, reorders and removes sections', async () => {
    const r = await media.addSection({ title: '  Indonesia   news ' });
    expect(r.ok && r.value.sections.map((s) => [s.title, s.position])).toEqual([
      ['Crypto', 0],
      ['News', 1],
      ['Indonesia news', 2],
    ]);
    expect(await media.addSection({ title: 'news' })).toMatchObject({ ok: false, status: 409 });
    expect(await media.addSection({ title: '' })).toMatchObject({ ok: false, status: 400 });
    const indo = sec('Indonesia news');
    await media.updateSection(indo, { title: 'Asia', position: 0 });
    expect((await media.layout()).sections.map((s) => s.title)).toEqual(['Asia', 'Crypto', 'News']);
    // A section with channels stays; an empty one goes with its empty subcategories.
    expect(await media.removeSection(sec('News'))).toMatchObject({ ok: false, status: 409 });
    await media.addCategory({ sectionId: indo, title: 'Empty' });
    expect((await media.removeSection(indo)).ok).toBe(true);
    expect(store.sections.map((s) => [s.title, s.position])).toEqual([
      ['Crypto', 0],
      ['News', 1],
    ]);
    expect(store.categories.map((c) => c.title)).toEqual(['Global', 'Quotes', 'World']);
  });

  it('adds, renames, moves and removes subcategories', async () => {
    const r = await media.addCategory({ sectionId: sec('News'), title: 'Markets' });
    expect(r.ok && r.value.categories.map((c) => c.title)).toEqual(['Global', 'Quotes', 'World', 'Markets']);
    expect(await media.addCategory({ sectionId: sec('News'), title: 'world' })).toMatchObject({
      ok: false,
      status: 409,
    });
    expect(await media.addCategory({ sectionId: 999, title: 'X' })).toMatchObject({ ok: false, status: 400 });
    await media.updateCategory(cat('Markets'), { position: 0 });
    expect(
      store.categories.filter((c) => c.sectionId === sec('News')).map((c) => [c.title, c.position]),
    ).toEqual([
      ['World', 1],
      ['Markets', 0],
    ]);
    await media.updateCategory(cat('Quotes'), { sectionId: sec('News'), title: 'Prices' });
    expect(store.categories.find((c) => c.title === 'Prices')).toMatchObject({
      sectionId: sec('News'),
      position: 2,
    });
    expect(
      await media.updateCategory(cat('Global'), { sectionId: sec('News'), title: 'World' }),
    ).toMatchObject({
      ok: false,
      status: 409,
    });
    expect(await media.removeCategory(cat('Global'))).toMatchObject({ ok: false, status: 409 });
    expect((await media.removeCategory(cat('Prices'))).ok).toBe(true);
  });
});

describe('Media routes', () => {
  let app: FastifyInstance;
  let cookie: string;
  let store: MemoryStore;
  beforeEach(async () => {
    store = new MemoryStore(SEED);
    const media = createMediaSource({ store, read: async (u) => page(u), refreshMs: 60_000 });
    const stub = {} as never;
    app = await buildServer({
      logger: createLogger({ service: 'test', level: 'silent' }),
      auth: { username: 'admin', password: 'pw', ttlSeconds: 3600, cookieSecure: false },
      cookieSecret: 'x'.repeat(32),
      sessions: new MemorySessionStore(),
      status: stub,
      markets: stub,
      scanners: stub,
      assets: stub,
      terminal: stub,
      overview: stub,
      liquidations: stub,
      performance: stub,
      media,
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: 'pw' },
    });
    const c = res.cookies.find((x) => x.name === SESSION_COOKIE)!;
    cookie = `${c.name}=${c.value}`;
  });
  afterEach(async () => app.close());

  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });

  it('needs a session', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/media/channels' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/media/sections', payload: {} })).statusCode).toBe(
      401,
    );
  });

  it('serves the layout and edits channels', async () => {
    const layout = (await call('GET', '/api/media/channels')).json() as MediaChannelsResponse;
    expect(layout.channels.map((c) => c.username)).toEqual(['alpha_channel', 'beta_channel', 'news_channel']);
    const quotes = layout.categories.find((c) => c.title === 'Quotes')!.id;
    const added = await call('POST', '/api/media/channels', {
      usernames: '@gamma_channel @bad',
      categoryId: quotes,
    });
    expect(added.statusCode).toBe(200);
    expect(added.json().results.map((r: { ok: boolean }) => r.ok)).toEqual([true, false]);
    expect(
      (await call('POST', '/api/media/channels', { usernames: '', categoryId: quotes })).statusCode,
    ).toBe(400);
    const gamma = store.channels.find((c) => c.username === 'gamma_channel')!.id;
    const moved = await call('PATCH', `/api/media/channels/${gamma}`, {
      categoryId: layout.categories[0]!.id,
      position: 0,
    });
    expect(moved.json().channels[0].username).toBe('gamma_channel');
    expect((await call('GET', `/api/media/channels/${gamma}/posts`)).json()).toMatchObject({
      posts: [{ id: 1 }],
      error: null,
    });
    expect((await call('GET', '/api/media/channels/x/posts')).statusCode).toBe(400);
    expect((await call('GET', '/api/media/channels/999/posts')).statusCode).toBe(404);
    expect((await call('DELETE', `/api/media/channels/${gamma}`)).statusCode).toBe(200);
    expect((await call('DELETE', `/api/media/channels/${gamma}`)).statusCode).toBe(404);
  });

  it('edits sections and subcategories', async () => {
    const s = await call('POST', '/api/media/sections', { title: 'Indonesia news' });
    expect(s.statusCode).toBe(201);
    const indo = (s.json() as MediaChannelsResponse).sections.find((x) => x.title === 'Indonesia news')!.id;
    expect((await call('POST', '/api/media/sections', { title: 'indonesia NEWS' })).statusCode).toBe(409);
    const c = await call('POST', '/api/media/categories', { sectionId: indo, title: 'Local' });
    expect(c.statusCode).toBe(201);
    const local = (c.json() as MediaChannelsResponse).categories.find((x) => x.title === 'Local')!.id;
    expect(
      (await call('PATCH', `/api/media/categories/${local}`, { title: 'Jakarta' })).json().categories,
    ).toContainEqual(expect.objectContaining({ id: local, title: 'Jakarta' }));
    expect(
      (await call('PATCH', `/api/media/sections/${indo}`, { position: 0 })).json().sections[0].title,
    ).toBe('Indonesia news');
    expect(
      (await call('DELETE', `/api/media/sections/${store.sections.find((x) => x.title === 'News')!.id}`))
        .statusCode,
    ).toBe(409);
    expect((await call('DELETE', `/api/media/categories/${local}`)).statusCode).toBe(200);
    expect((await call('DELETE', `/api/media/sections/${indo}`)).statusCode).toBe(200);
    expect((await call('DELETE', `/api/media/sections/${indo}`)).statusCode).toBe(404);
  });
});
