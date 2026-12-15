import type { ChannelPage, TelegramPreviewError } from '@mip/connectors';
import {
  MEDIA_TITLE_MAX,
  normaliseTelegramUsername,
  splitTelegramInput,
  type MediaAddResponse,
  type MediaAddResult,
  type MediaCategoryDto,
  type MediaChannelDto,
  type MediaChannelsResponse,
  type MediaFeedResponse,
  type MediaSectionDto,
  type TelegramChannelInfo,
  type TelegramPost,
} from '@mip/core';
import type { PrismaClient } from '@mip/db';

/** Upper bounds that keep the page and the load on Telegram reasonable. */
export const MEDIA_LIMITS = {
  /** Each channel is one page read per refresh while its tile is on screen. */
  channels: 80,
  sections: 12,
  categories: 60,
  /** Names in one "add" request; each is checked with a page read. */
  bulk: 25,
} as const;

type Layout = MediaChannelsResponse;

/** Where the Media layout lives (Postgres in production, memory in tests). */
export interface MediaStore {
  layout(): Promise<Layout>;
  createSection(title: string, position: number): Promise<MediaSectionDto>;
  createCategory(sectionId: number, title: string, position: number): Promise<MediaCategoryDto>;
  createChannel(username: string, categoryId: number, position: number): Promise<MediaChannelDto>;
  /** Writes the given rows' titles, parents and positions in one transaction. */
  save(changes: Partial<Layout>): Promise<void>;
  removeSection(id: number): Promise<void>;
  removeCategory(id: number): Promise<void>;
  removeChannel(id: number): Promise<void>;
}

/** Reads one channel's public page; throws `TelegramPreviewError` (or any Error) on failure. */
export type ChannelReader = (username: string) => Promise<ChannelPage>;

export type MediaResult<T> =
  { ok: true; value: T } | { ok: false; status: 400 | 404 | 409 | 502; message: string };

export interface MediaSource {
  layout(): Promise<Layout>;
  /** Adds one or more channels (names, @names or t.me links in one string or a list) to a subcategory. */
  addChannels(input: { usernames?: unknown; categoryId?: unknown }): Promise<MediaResult<MediaAddResponse>>;
  /** Moves a channel to `categoryId` (default: its own) at `position` (default: the end). */
  moveChannel(id: number, input: { categoryId?: unknown; position?: unknown }): Promise<MediaResult<Layout>>;
  removeChannel(id: number): Promise<MediaResult<Layout>>;
  addSection(input: { title?: unknown }): Promise<MediaResult<Layout>>;
  updateSection(id: number, input: { title?: unknown; position?: unknown }): Promise<MediaResult<Layout>>;
  /** Refused while any of its subcategories holds channels; empty subcategories go with it. */
  removeSection(id: number): Promise<MediaResult<Layout>>;
  addCategory(input: { sectionId?: unknown; title?: unknown }): Promise<MediaResult<Layout>>;
  updateCategory(
    id: number,
    input: { title?: unknown; sectionId?: unknown; position?: unknown },
  ): Promise<MediaResult<Layout>>;
  /** Refused while it holds channels. */
  removeCategory(id: number): Promise<MediaResult<Layout>>;
  /** Latest posts of a configured channel, or null for an unknown id. */
  feed(id: number): Promise<MediaFeedResponse | null>;
}

interface CacheEntry {
  info: TelegramChannelInfo | null;
  posts: TelegramPost[];
  fetchedAt: number | null;
  error: string | null;
  /** Last read attempt that counts against the refresh interval. */
  attemptAt: number;
  inflight: Promise<void> | null;
}

export interface MediaSourceOptions {
  store: MediaStore;
  read: ChannelReader;
  refreshMs: number;
  now?: () => number;
}

const fail = <S extends 400 | 404 | 409 | 502>(status: S, message: string) => ({
  ok: false as const,
  status,
  message,
});

/**
 * The Media page: sections (tabs), their subcategories and channels, and each channel's posts.
 * Posts are cached per channel and re-read at most every `refreshMs`, however many viewers there
 * are, and only when someone asks (the tile is on screen). A failed read keeps the last good posts
 * and says why; it is retried after the same interval, except when rate limited (nothing was sent,
 * so the next request may try again).
 */
export function createMediaSource(options: MediaSourceOptions): MediaSource {
  const { store, read, refreshMs } = options;
  const now = options.now ?? Date.now;
  const cache = new Map<string, CacheEntry>();
  const key = (username: string) => username.toLowerCase();

  const refresh = (username: string): Promise<void> => {
    const k = key(username);
    let entry = cache.get(k);
    if (!entry) {
      entry = { info: null, posts: [], fetchedAt: null, error: null, attemptAt: 0, inflight: null };
      cache.set(k, entry);
    }
    if (entry.inflight) return entry.inflight;
    if (entry.attemptAt > 0 && now() - entry.attemptAt < refreshMs) return Promise.resolve();
    const e = entry;
    e.inflight = read(username)
      .then((page) => {
        e.info = page.info;
        e.posts = page.posts;
        e.fetchedAt = now();
        e.error = null;
        e.attemptAt = now();
      })
      .catch((err: unknown) => {
        e.error = (err as Error).message;
        if ((err as Partial<TelegramPreviewError>).kind !== 'rate_limited') e.attemptAt = now();
      })
      .finally(() => {
        e.inflight = null;
      });
    return e.inflight;
  };

  /** Saves what `next` changed compared with `before`, then returns the fresh layout. */
  const commit = async (before: Layout, next: Partial<Layout>): Promise<MediaResult<Layout>> => {
    const changes: Partial<Layout> = {};
    if (next.sections) changes.sections = changedRows(before.sections, next.sections);
    if (next.categories) changes.categories = changedRows(before.categories, next.categories);
    if (next.channels) changes.channels = changedRows(before.channels, next.channels);
    if (Object.values(changes).some((rows) => rows.length > 0)) await store.save(changes);
    return { ok: true, value: sortLayout(await store.layout()) };
  };

  const addOne = async (
    input: string,
    categoryId: number,
    taken: Set<string>,
    count: number,
  ): Promise<MediaAddResult> => {
    const username = normaliseTelegramUsername(input);
    if (!username)
      return { input, ok: false, message: 'Not a channel name (5–32 letters, digits or _, as in @name)' };
    if (taken.has(key(username))) return { input, ok: false, message: `@${username} is already on the page` };
    if (count >= MEDIA_LIMITS.channels)
      return { input, ok: false, message: `At most ${MEDIA_LIMITS.channels} channels` };
    // Check the channel exists and is public before saving it (this also fills the cache).
    let page: ChannelPage;
    try {
      page = await read(username);
    } catch (err) {
      return { input, ok: false, message: (err as Error).message };
    }
    const name = page.info?.username ?? username;
    const layout = await store.layout();
    const position = layout.channels.filter((c) => c.categoryId === categoryId).length;
    const channel = await store.createChannel(name, categoryId, position);
    taken.add(key(name));
    cache.set(key(name), {
      info: page.info,
      posts: page.posts,
      fetchedAt: now(),
      error: null,
      attemptAt: now(),
      inflight: null,
    });
    return { input, ok: true, channel };
  };

  return {
    async layout() {
      return sortLayout(await store.layout());
    },

    async addChannels(input) {
      const raw = Array.isArray(input.usernames)
        ? input.usernames.filter((u): u is string => typeof u === 'string').flatMap(splitTelegramInput)
        : typeof input.usernames === 'string'
          ? splitTelegramInput(input.usernames)
          : [];
      if (raw.length === 0) return fail(400, 'Enter at least one channel, as in @name or t.me/name');
      if (raw.length > MEDIA_LIMITS.bulk) return fail(400, `At most ${MEDIA_LIMITS.bulk} channels at a time`);
      const layout = await store.layout();
      const categoryId = input.categoryId;
      if (typeof categoryId !== 'number' || !layout.categories.some((c) => c.id === categoryId))
        return fail(400, 'Choose a subcategory to add the channels to');
      const taken = new Set(layout.channels.map((c) => key(c.username)));
      const results: MediaAddResult[] = [];
      // One at a time: each is a page read, and the shared per-minute budget is small.
      for (const name of raw)
        results.push(
          await addOne(name, categoryId, taken, layout.channels.length + results.filter((r) => r.ok).length),
        );
      return { ok: true, value: { results, layout: sortLayout(await store.layout()) } };
    },

    async moveChannel(id, input) {
      const before = await store.layout();
      const channel = before.channels.find((c) => c.id === id);
      if (!channel) return fail(404, `No channel with id ${id}`);
      const categoryId = input.categoryId ?? channel.categoryId;
      if (typeof categoryId !== 'number' || !before.categories.some((c) => c.id === categoryId))
        return fail(400, 'Unknown subcategory');
      const position = parsePosition(input.position);
      if (position === null) return fail(400, 'position must be a whole number, 0 or more');
      const channels = placeItem(before.channels, 'categoryId', id, categoryId, position);
      return commit(before, { channels });
    },

    async removeChannel(id) {
      const before = await store.layout();
      const channel = before.channels.find((c) => c.id === id);
      if (!channel) return fail(404, `No channel with id ${id}`);
      await store.removeChannel(id);
      cache.delete(key(channel.username));
      return commit(before, {
        channels: renumber(
          before.channels.filter((c) => c.id !== id),
          'categoryId',
        ),
      });
    },

    async addSection(input) {
      const before = await store.layout();
      const title = checkTitle(input.title, before.sections);
      if (typeof title !== 'string') return title;
      if (before.sections.length >= MEDIA_LIMITS.sections)
        return fail(400, `At most ${MEDIA_LIMITS.sections} sections`);
      await store.createSection(title, before.sections.length);
      return { ok: true, value: sortLayout(await store.layout()) };
    },

    async updateSection(id, input) {
      const before = await store.layout();
      const section = before.sections.find((s) => s.id === id);
      if (!section) return fail(404, `No section with id ${id}`);
      let sections = before.sections;
      if (input.title !== undefined) {
        const title = checkTitle(input.title, before.sections, id);
        if (typeof title !== 'string') return title;
        sections = sections.map((s) => (s.id === id ? { ...s, title } : s));
      }
      if (input.position !== undefined) {
        const position = parsePosition(input.position);
        if (position === null) return fail(400, 'position must be a whole number, 0 or more');
        sections = placeItem(sections, null, id, null, position);
      }
      return commit(before, { sections });
    },

    async removeSection(id) {
      const before = await store.layout();
      if (!before.sections.some((s) => s.id === id)) return fail(404, `No section with id ${id}`);
      const categoryIds = new Set(before.categories.filter((c) => c.sectionId === id).map((c) => c.id));
      const held = before.channels.filter((c) => categoryIds.has(c.categoryId)).length;
      if (held > 0) return fail(409, `The section still has ${held} channel(s): move or remove them first`);
      for (const categoryId of categoryIds) await store.removeCategory(categoryId);
      await store.removeSection(id);
      return commit(before, {
        sections: renumber(
          before.sections.filter((s) => s.id !== id),
          null,
        ),
      });
    },

    async addCategory(input) {
      const before = await store.layout();
      const sectionId = input.sectionId;
      if (typeof sectionId !== 'number' || !before.sections.some((s) => s.id === sectionId))
        return fail(400, 'Unknown section');
      const siblings = before.categories.filter((c) => c.sectionId === sectionId);
      const title = checkTitle(input.title, siblings);
      if (typeof title !== 'string') return title;
      if (before.categories.length >= MEDIA_LIMITS.categories)
        return fail(400, `At most ${MEDIA_LIMITS.categories} subcategories`);
      await store.createCategory(sectionId, title, siblings.length);
      return { ok: true, value: sortLayout(await store.layout()) };
    },

    async updateCategory(id, input) {
      const before = await store.layout();
      const category = before.categories.find((c) => c.id === id);
      if (!category) return fail(404, `No subcategory with id ${id}`);
      const sectionId = input.sectionId ?? category.sectionId;
      if (typeof sectionId !== 'number' || !before.sections.some((s) => s.id === sectionId))
        return fail(400, 'Unknown section');
      const title =
        input.title === undefined
          ? category.title
          : checkTitle(
              input.title,
              before.categories.filter((c) => c.sectionId === sectionId),
              id,
            );
      if (typeof title !== 'string') return title;
      if (
        input.title === undefined &&
        sectionId !== category.sectionId &&
        before.categories.some(
          (c) => c.sectionId === sectionId && c.title.toLowerCase() === title.toLowerCase(),
        )
      )
        return fail(409, `That section already has a subcategory called "${title}"`);
      const position =
        input.position === undefined && sectionId === category.sectionId
          ? category.position
          : parsePosition(input.position);
      if (position === null) return fail(400, 'position must be a whole number, 0 or more');
      const categories = placeItem(
        before.categories.map((c) => (c.id === id ? { ...c, title } : c)),
        'sectionId',
        id,
        sectionId,
        position,
      );
      return commit(before, { categories });
    },

    async removeCategory(id) {
      const before = await store.layout();
      if (!before.categories.some((c) => c.id === id)) return fail(404, `No subcategory with id ${id}`);
      const held = before.channels.filter((c) => c.categoryId === id).length;
      if (held > 0)
        return fail(409, `The subcategory still has ${held} channel(s): move or remove them first`);
      await store.removeCategory(id);
      return commit(before, {
        categories: renumber(
          before.categories.filter((c) => c.id !== id),
          'sectionId',
        ),
      });
    },

    async feed(id) {
      const channel = (await store.layout()).channels.find((c) => c.id === id);
      if (!channel) return null;
      await refresh(channel.username);
      const entry = cache.get(key(channel.username))!;
      return {
        channel,
        info: entry.info,
        posts: entry.posts,
        fetchedAt: entry.fetchedAt,
        error: entry.error,
      };
    },
  };
}

function parsePosition(v: unknown): number | null {
  if (v === undefined) return Number.MAX_SAFE_INTEGER;
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
}

/** A trimmed title of 1–MEDIA_TITLE_MAX characters, unique (ignoring case) among `siblings`. */
function checkTitle(
  v: unknown,
  siblings: { id: number; title: string }[],
  selfId?: number,
): string | { ok: false; status: 400 | 409; message: string } {
  const title = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  if (title.length === 0 || title.length > MEDIA_TITLE_MAX)
    return fail(400, `A title needs 1–${MEDIA_TITLE_MAX} characters`);
  if (siblings.some((s) => s.id !== selfId && s.title.toLowerCase() === title.toLowerCase()))
    return fail(409, `"${title}" already exists here`);
  return title;
}

type Ordered = { id: number; position: number };
type GroupKey<T> = { [K in keyof T]: T[K] extends number ? K : never }[keyof T] & string;

/** Sorted by group (when `groupKey`), then position, then id: a stable order even with ties. */
function sortRows<T extends Ordered>(rows: T[], groupKey: GroupKey<T> | null): T[] {
  return [...rows].sort(
    (a, b) =>
      (groupKey ? (a[groupKey] as number) - (b[groupKey] as number) : 0) ||
      a.position - b.position ||
      a.id - b.id,
  );
}

/** Positions 0, 1, 2… inside each group, keeping the current order. */
export function renumber<T extends Ordered>(rows: T[], groupKey: GroupKey<T> | null): T[] {
  const next = new Map<number, number>();
  return sortRows(rows, groupKey).map((r) => {
    const g = groupKey ? (r[groupKey] as number) : 0;
    const position = next.get(g) ?? 0;
    next.set(g, position + 1);
    return { ...r, position };
  });
}

/**
 * All rows after moving row `id` into group `group` (ignored without `groupKey`) at `position`
 * (clamped to the group's end), every group renumbered from 0.
 */
export function placeItem<T extends Ordered>(
  rows: T[],
  groupKey: GroupKey<T> | null,
  id: number,
  group: number | null,
  position: number,
): T[] {
  const ordered = renumber(rows, groupKey);
  const moving = ordered.find((r) => r.id === id);
  if (!moving) return ordered;
  const moved = groupKey && group !== null ? { ...moving, [groupKey]: group } : moving;
  const inGroup = (r: T) => !groupKey || r[groupKey] === moved[groupKey];
  const rest = ordered.filter((r) => r.id !== id);
  const target = rest.filter(inGroup);
  target.splice(Math.min(position, target.length), 0, moved);
  const others = rest.filter((r) => !inGroup(r));
  return renumber([...others, ...target.map((r, i) => ({ ...r, position: i }))], groupKey);
}

/** Rows of `after` that differ from the row with the same id in `before`. */
function changedRows<T extends { id: number }>(before: T[], after: T[]): T[] {
  const old = new Map(before.map((r) => [r.id, JSON.stringify(r)]));
  return after.filter((r) => old.has(r.id) && old.get(r.id) !== JSON.stringify(r));
}

/** Sections by position; subcategories by section order, then position; channels likewise. */
export function sortLayout(layout: Layout): Layout {
  const sections = sortRows(layout.sections, null);
  const sectionRank = new Map(sections.map((s, i) => [s.id, i]));
  const categories = [...layout.categories].sort(
    (a, b) =>
      (sectionRank.get(a.sectionId) ?? 0) - (sectionRank.get(b.sectionId) ?? 0) ||
      a.position - b.position ||
      a.id - b.id,
  );
  const categoryRank = new Map(categories.map((c, i) => [c.id, i]));
  const channels = [...layout.channels].sort(
    (a, b) =>
      (categoryRank.get(a.categoryId) ?? 0) - (categoryRank.get(b.categoryId) ?? 0) ||
      a.position - b.position ||
      a.id - b.id,
  );
  return { sections, categories, channels };
}

/** The Media layout in Postgres (`media_sections`, `media_categories`, `media_channels`). */
export function prismaMediaStore(prisma: PrismaClient): MediaStore {
  const channelDto = (r: MediaChannelDto & Record<string, unknown>): MediaChannelDto => ({
    id: r.id,
    username: r.username,
    categoryId: r.categoryId,
    position: r.position,
  });
  return {
    async layout() {
      const [sections, categories, channels] = await Promise.all([
        prisma.mediaSection.findMany({ select: { id: true, title: true, position: true } }),
        prisma.mediaCategory.findMany({ select: { id: true, sectionId: true, title: true, position: true } }),
        prisma.mediaChannel.findMany({
          select: { id: true, username: true, categoryId: true, position: true },
        }),
      ]);
      return { sections, categories, channels };
    },
    async createSection(title, position) {
      return prisma.mediaSection.create({
        data: { title, position },
        select: { id: true, title: true, position: true },
      });
    },
    async createCategory(sectionId, title, position) {
      return prisma.mediaCategory.create({
        data: { sectionId, title, position },
        select: { id: true, sectionId: true, title: true, position: true },
      });
    },
    async createChannel(username, categoryId, position) {
      return channelDto(await prisma.mediaChannel.create({ data: { username, categoryId, position } }));
    },
    async save(changes) {
      await prisma.$transaction([
        ...(changes.sections ?? []).map((s) =>
          prisma.mediaSection.update({ where: { id: s.id }, data: { title: s.title, position: s.position } }),
        ),
        ...(changes.categories ?? []).map((c) =>
          prisma.mediaCategory.update({
            where: { id: c.id },
            data: { sectionId: c.sectionId, title: c.title, position: c.position },
          }),
        ),
        ...(changes.channels ?? []).map((c) =>
          prisma.mediaChannel.update({
            where: { id: c.id },
            data: { categoryId: c.categoryId, position: c.position },
          }),
        ),
      ]);
    },
    async removeSection(id) {
      await prisma.mediaSection.deleteMany({ where: { id } });
    },
    async removeCategory(id) {
      await prisma.mediaCategory.deleteMany({ where: { id } });
    },
    async removeChannel(id) {
      await prisma.mediaChannel.deleteMany({ where: { id } });
    },
  };
}
