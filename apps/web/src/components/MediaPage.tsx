import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type {
  MediaAddResult,
  MediaCategoryDto,
  MediaChannelDto,
  MediaChannelsResponse,
  MediaFeedResponse,
  TelegramPost,
  TelegramTextRun,
} from '@mip/core/types';
import { api, ApiError } from '../api';
import { formatAge, formatWhen } from '../format';
import { useNow, usePersistentState, useTopic } from '../hooks';

/**
 * Public Telegram channels side by side, in sections (tabs) and subcategories. The API reads each
 * channel's public web preview (t.me/s/<channel>) while its tile is on screen; the layout is edited
 * here.
 */
export function MediaPage({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [layout, setLayout] = useState<MediaChannelsResponse | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [view, setView] = usePersistentState<{ sectionId: number | null }>('mip.media', { sectionId: null });
  const [addTarget, setAddTarget] = useState<number | null>(null);
  const addInput = useRef<HTMLTextAreaElement>(null);

  const fail = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
      return err instanceof Error ? err.message : String(err);
    },
    [onUnauthorized],
  );

  /** Runs a layout change; the server answers with the whole new layout. */
  const change = useCallback(
    async (fn: () => Promise<MediaChannelsResponse>) => {
      try {
        setLayout(await fn());
        setProblem(null);
      } catch (err) {
        setProblem(fail(err));
      }
    },
    [fail],
  );

  useEffect(() => {
    void change(() => api.mediaLayout());
  }, [change]);

  if (!layout)
    return (
      <main className="home media">
        {problem ? <p className="form-error">{problem}</p> : <p className="empty">Loading channels…</p>}
      </main>
    );

  const { sections, categories, channels } = layout;
  const section = sections.find((s) => s.id === view.sectionId) ?? sections[0] ?? null;
  const sectionCategories = categories.filter((c) => c.sectionId === section?.id);
  const target = categories.find((c) => c.id === addTarget) ?? sectionCategories[0] ?? categories[0] ?? null;
  const countIn = (sectionId: number) => {
    const ids = new Set(categories.filter((c) => c.sectionId === sectionId).map((c) => c.id));
    return channels.filter((c) => ids.has(c.categoryId)).length;
  };
  const sectionTitle = (id: number) => sections.find((s) => s.id === id)?.title ?? '';

  const askTitle = (message: string, current = '') => {
    const v = window.prompt(message, current);
    return v === null || v.trim() === '' ? null : v.trim();
  };
  const addHere = (categoryId: number) => {
    setAddTarget(categoryId);
    addInput.current?.focus();
    addInput.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  };

  return (
    <main className="home media">
      <div className="home-head">
        <h2>Media</h2>
        <span className="muted small">
          Public Telegram channels, read from Telegram's public web preview while their tile is on screen.
          Newest posts first.
        </span>
        <button
          type="button"
          className={`btn media-edit ${editing ? 'btn-on' : ''}`}
          aria-pressed={editing}
          onClick={() => setEditing(!editing)}
        >
          {editing ? 'Done' : 'Edit layout'}
        </button>
      </div>

      <QuickAdd
        inputRef={addInput}
        layout={layout}
        target={target}
        onTarget={setAddTarget}
        onAdded={(l, shown) => {
          setLayout(l);
          // Show the section the channels went to.
          if (shown !== null) setView({ sectionId: shown });
        }}
        onFail={fail}
      />

      {problem && <p className="form-error">{problem}</p>}

      <nav className="tabs media-tabs" aria-label="Media sections">
        {sections.map((s) => (
          <button
            key={s.id}
            type="button"
            className={`tab ${s.id === section?.id ? 'tab-active' : ''}`}
            aria-current={s.id === section?.id ? 'page' : undefined}
            onClick={() => {
              setView({ sectionId: s.id });
              // The add box follows the open tab unless a subcategory is picked again.
              setAddTarget(null);
            }}
          >
            {s.title} <span className="muted">{countIn(s.id)}</span>
          </button>
        ))}
        {editing && (
          <button
            type="button"
            className="tab"
            onClick={() => {
              const title = askTitle('Name of the new section');
              if (title)
                void change(async () => {
                  const l = await api.addMediaSection(title);
                  const created = l.sections.find((s) => s.title.toLowerCase() === title.toLowerCase());
                  if (created) setView({ sectionId: created.id });
                  return l;
                });
            }}
          >
            + Section
          </button>
        )}
      </nav>

      {editing && section && (
        <div className="media-tools">
          <span className="muted small">Section “{section.title}”:</span>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              const title = askTitle('New name of the section', section.title);
              if (title) void change(() => api.updateMediaSection(section.id, { title }));
            }}
          >
            Rename
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={section.position === 0}
            onClick={() =>
              void change(() => api.updateMediaSection(section.id, { position: section.position - 1 }))
            }
          >
            ← Move
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={section.position === sections.length - 1}
            onClick={() =>
              void change(() => api.updateMediaSection(section.id, { position: section.position + 1 }))
            }
          >
            Move →
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              const title = askTitle(`Name of the new subcategory in “${section.title}”`);
              if (title) void change(() => api.addMediaCategory(section.id, title));
            }}
          >
            + Subcategory
          </button>
          <button
            type="button"
            className="btn btn-ghost neg"
            disabled={countIn(section.id) > 0}
            title={countIn(section.id) > 0 ? 'Move or remove its channels first' : undefined}
            onClick={() => {
              if (window.confirm(`Delete the section “${section.title}” and its empty subcategories?`))
                void change(() => api.removeMediaSection(section.id));
            }}
          >
            Delete section
          </button>
        </div>
      )}

      {!section && <p className="empty">No sections yet. Use Edit layout, then + Section.</p>}
      {section && sectionCategories.length === 0 && (
        <p className="empty">No subcategories in this section yet. Use Edit layout, then + Subcategory.</p>
      )}
      {sectionCategories.map((category, ci) => {
        const list = channels.filter((c) => c.categoryId === category.id);
        return (
          <section key={category.id} className="media-section" aria-label={category.title}>
            <div className="media-category-head">
              <h3 className="section-title">
                {category.title} <span className="small">· {list.length}</span>
              </h3>
              <button type="button" className="btn btn-ghost small" onClick={() => addHere(category.id)}>
                + Add channels here
              </button>
              {editing && (
                <CategoryTools
                  category={category}
                  first={ci === 0}
                  last={ci === sectionCategories.length - 1}
                  empty={list.length === 0}
                  sections={sections}
                  onRename={() => {
                    const title = askTitle('New name of the subcategory', category.title);
                    if (title) void change(() => api.updateMediaCategory(category.id, { title }));
                  }}
                  onMove={(to) => void change(() => api.updateMediaCategory(category.id, to))}
                  onDelete={() => {
                    if (window.confirm(`Delete the empty subcategory “${category.title}”?`))
                      void change(() => api.removeMediaCategory(category.id));
                  }}
                />
              )}
            </div>
            {list.length === 0 ? (
              <p className="empty">No channels here yet.</p>
            ) : (
              <div className="media-grid">
                {list.map((c, i) => (
                  <ChannelTile
                    key={c.id}
                    channel={c}
                    onUnauthorized={onUnauthorized}
                    edit={
                      editing
                        ? {
                            first: i === 0,
                            last: i === list.length - 1,
                            categories,
                            sectionTitle,
                            onLeft: () => void change(() => api.moveMediaChannel(c.id, { position: i - 1 })),
                            onRight: () => void change(() => api.moveMediaChannel(c.id, { position: i + 1 })),
                            onMoveTo: (categoryId) =>
                              void change(() => api.moveMediaChannel(c.id, { categoryId })),
                            onRemove: () => {
                              if (window.confirm(`Remove @${c.username} from the Media page?`))
                                void change(() => api.removeMediaChannel(c.id));
                            },
                          }
                        : null
                    }
                  />
                ))}
              </div>
            )}
          </section>
        );
      })}
    </main>
  );
}

/** Subcategory choices grouped by section, for <select>. */
function CategoryOptions({ layout }: { layout: MediaChannelsResponse }) {
  return (
    <>
      {layout.sections.map((s) => (
        <optgroup key={s.id} label={s.title}>
          {layout.categories
            .filter((c) => c.sectionId === s.id)
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
        </optgroup>
      ))}
    </>
  );
}

/** Always-visible bar: paste one or many channels, pick a subcategory, add. */
function QuickAdd({
  inputRef,
  layout,
  target,
  onTarget,
  onAdded,
  onFail,
}: {
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  layout: MediaChannelsResponse;
  target: MediaCategoryDto | null;
  onTarget: (categoryId: number) => void;
  onAdded: (layout: MediaChannelsResponse, sectionId: number | null) => void;
  onFail: (err: unknown) => string;
}) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<MediaAddResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!value.trim() || !target) return;
    setBusy(true);
    setError(null);
    setResults(null);
    try {
      const res = await api.addMediaChannels(value, target.id);
      setResults(res.results);
      // Keep only what failed in the box, so it can be fixed and sent again.
      setValue(
        res.results
          .filter((r) => !r.ok)
          .map((r) => r.input)
          .join(' '),
      );
      onAdded(res.layout, res.results.some((r) => r.ok) ? target.sectionId : null);
    } catch (err) {
      setError(onFail(err));
    } finally {
      setBusy(false);
    }
  };

  const added = results?.filter((r) => r.ok) ?? [];
  const refused = results?.filter((r) => !r.ok) ?? [];
  return (
    <form className="panel media-quick-add" onSubmit={(e) => void submit(e)}>
      <label className="media-quick-row">
        <span className="small muted">Add channels</span>
        <textarea
          ref={inputRef}
          rows={1}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) void submit(e);
          }}
          placeholder="Paste one or several: @channel t.me/channel https://t.me/s/channel …"
          disabled={busy}
        />
      </label>
      <label className="media-quick-row">
        <span className="small muted">to</span>
        <select
          value={target?.id ?? ''}
          onChange={(e) => onTarget(Number(e.target.value))}
          disabled={busy || layout.categories.length === 0}
          aria-label="Subcategory to add to"
        >
          <CategoryOptions layout={layout} />
        </select>
      </label>
      <button type="submit" className="btn btn-primary" disabled={busy || !value.trim() || !target}>
        {busy ? 'Checking…' : 'Add'}
      </button>
      {error && <p className="form-error media-quick-note">{error}</p>}
      {results && (
        <div className="media-quick-note small">
          {added.length > 0 && (
            <p className="pos">
              Added {added.length}: {added.map((r) => `@${r.channel?.username}`).join(', ')}
            </p>
          )}
          {refused.map((r) => (
            <p key={r.input} className="warn">
              {/* Messages about a real name start with it; show what was typed only otherwise. */}
              {r.message?.startsWith('@') ? r.message : `${r.input}: ${r.message}`}
            </p>
          ))}
        </div>
      )}
    </form>
  );
}

function CategoryTools({
  category,
  first,
  last,
  empty,
  sections,
  onRename,
  onMove,
  onDelete,
}: {
  category: MediaCategoryDto;
  first: boolean;
  last: boolean;
  empty: boolean;
  sections: MediaChannelsResponse['sections'];
  onRename: () => void;
  onMove: (to: { position?: number; sectionId?: number }) => void;
  onDelete: () => void;
}) {
  return (
    <div className="media-tile-tools">
      <button type="button" className="btn btn-ghost" onClick={onRename}>
        Rename
      </button>
      <button
        type="button"
        className="btn btn-ghost"
        disabled={first}
        title="Move up"
        onClick={() => onMove({ position: category.position - 1 })}
      >
        ↑
      </button>
      <button
        type="button"
        className="btn btn-ghost"
        disabled={last}
        title="Move down"
        onClick={() => onMove({ position: category.position + 1 })}
      >
        ↓
      </button>
      {sections.length > 1 && (
        <select
          value=""
          aria-label={`Move “${category.title}” to another section`}
          onChange={(e) => e.target.value && onMove({ sectionId: Number(e.target.value) })}
        >
          <option value="">Move to section…</option>
          {sections
            .filter((s) => s.id !== category.sectionId)
            .map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
        </select>
      )}
      <button
        type="button"
        className="btn btn-ghost neg"
        disabled={!empty}
        title={empty ? undefined : 'Move or remove its channels first'}
        onClick={onDelete}
      >
        Delete
      </button>
    </div>
  );
}

interface TileEdit {
  first: boolean;
  last: boolean;
  categories: MediaCategoryDto[];
  sectionTitle: (sectionId: number) => string;
  onLeft: () => void;
  onRight: () => void;
  onMoveTo: (categoryId: number) => void;
  onRemove: () => void;
}

/** True once the element is within a screen of the viewport; false again when it leaves. */
function useNearViewport(ref: React.RefObject<HTMLElement | null>): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const io = new IntersectionObserver(([entry]) => setNear(entry?.isIntersecting ?? false), {
      rootMargin: '400px 0px',
    });
    io.observe(el);
    return () => io.disconnect();
  }, [ref]);
  return near;
}

function ChannelTile({
  channel,
  edit,
  onUnauthorized,
}: {
  channel: MediaChannelDto;
  edit: TileEdit | null;
  onUnauthorized: () => void;
}) {
  const ref = useRef<HTMLElement>(null);
  // Only tiles near the screen ask for posts, so a long page does not read every channel.
  const near = useNearViewport(ref);
  const fetchFeed = useCallback(() => api.mediaPosts(channel.id), [channel.id]);
  const feed = useTopic<MediaFeedResponse>(
    near ? `media:${channel.id}` : null,
    fetchFeed,
    30_000,
    onUnauthorized,
  );
  // Keep the last posts while the tile is off screen.
  const [kept, setKept] = useState<MediaFeedResponse | null>(null);
  useEffect(() => {
    if (feed.data) setKept(feed.data);
  }, [feed.data]);
  const now = useNow(10_000);
  const data = feed.data ?? kept;
  const info = data?.info ?? null;
  const posts = data ? [...data.posts].reverse() : [];
  const problem = data?.error ?? feed.error;

  return (
    <article ref={ref} className="panel media-tile">
      <header className="media-tile-head">
        {info?.avatarUrl ? (
          <img
            className="media-avatar"
            src={info.avatarUrl}
            alt=""
            referrerPolicy="no-referrer"
            loading="lazy"
          />
        ) : (
          <span className="media-avatar media-avatar-empty" aria-hidden>
            {channel.username.slice(0, 1).toUpperCase()}
          </span>
        )}
        <div className="media-tile-title">
          <a href={`https://t.me/${channel.username}`} target="_blank" rel="noopener noreferrer">
            <b>{info?.title ?? `@${channel.username}`}</b>
          </a>
          <span className="muted small">
            @{info?.username ?? channel.username}
            {info?.subscribers ? ` · ${info.subscribers} subscribers` : ''}
          </span>
        </div>
        {edit ? (
          <div className="media-tile-tools">
            <button
              type="button"
              className="btn btn-ghost"
              disabled={edit.first}
              onClick={edit.onLeft}
              title="Move left"
            >
              ←
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={edit.last}
              onClick={edit.onRight}
              title="Move right"
            >
              →
            </button>
            <select
              value=""
              aria-label={`Move @${channel.username} to another subcategory`}
              onChange={(e) => e.target.value && edit.onMoveTo(Number(e.target.value))}
            >
              <option value="">Move to…</option>
              {edit.categories
                .filter((c) => c.id !== channel.categoryId)
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {edit.sectionTitle(c.sectionId)} › {c.title}
                  </option>
                ))}
            </select>
            <button type="button" className="btn btn-ghost neg" onClick={edit.onRemove}>
              Remove
            </button>
          </div>
        ) : (
          <span
            className="muted small"
            title={data?.fetchedAt ? `Read ${formatWhen(data.fetchedAt)}` : undefined}
          >
            {data?.fetchedAt ? formatAge(data.fetchedAt, now) : ''}
          </span>
        )}
      </header>
      {problem && (
        <p className="media-problem warn small">
          {data && data.posts.length > 0 ? `Showing the last posts read. ${problem}` : problem}
        </p>
      )}
      <div className="media-posts">
        {data === null && !problem && <p className="empty">{near ? 'Loading posts…' : ''}</p>}
        {data !== null && posts.length === 0 && !problem && <p className="empty">No posts in the preview.</p>}
        {posts.map((p) => (
          <Post key={p.id} post={p} />
        ))}
      </div>
    </article>
  );
}

function Post({ post }: { post: TelegramPost }) {
  const [open, setOpen] = useState(false);
  const length = post.text.reduce((n, r) => n + r.t.length, 0);
  const long = length > 600;
  return (
    <div className="media-post">
      {post.forwardedFrom !== null && (
        <div className="muted small">Forwarded{post.forwardedFrom ? ` from ${post.forwardedFrom}` : ''}</div>
      )}
      {post.media.length > 0 && (
        <div className={`media-thumbs media-thumbs-${Math.min(post.media.length, 3)}`}>
          {post.media.map((m, i) => (
            <a
              key={i}
              href={m.href}
              target="_blank"
              rel="noopener noreferrer"
              className={`media-thumb ${m.kind === 'round_video' ? 'media-thumb-round' : ''}`}
              title={m.kind === 'photo' ? 'Open the photo in Telegram' : 'Play the video in Telegram'}
            >
              {m.thumbUrl ? (
                <img src={m.thumbUrl} alt="" loading="lazy" referrerPolicy="no-referrer" />
              ) : (
                <span className="muted small">{m.kind === 'photo' ? 'Photo' : 'Video'}</span>
              )}
              {m.kind !== 'photo' && (
                <span className="media-play" aria-hidden>
                  ▶{m.duration ? ` ${m.duration}` : ''}
                </span>
              )}
            </a>
          ))}
        </div>
      )}
      {post.text.length > 0 && (
        <div className={`media-text ${long && !open ? 'media-text-clamped' : ''}`}>
          {post.text.map((r, i) => (
            <Run key={i} run={r} />
          ))}
        </div>
      )}
      {long && (
        <button type="button" className="link small" onClick={() => setOpen(!open)}>
          {open ? 'Show less' : 'Show more'}
        </button>
      )}
      {post.linkPreview && (
        <a className="media-preview" href={post.linkPreview.url} target="_blank" rel="noopener noreferrer">
          {post.linkPreview.imageUrl && (
            <img src={post.linkPreview.imageUrl} alt="" loading="lazy" referrerPolicy="no-referrer" />
          )}
          {post.linkPreview.siteName && <span className="info small">{post.linkPreview.siteName}</span>}
          {post.linkPreview.title && <b>{post.linkPreview.title}</b>}
          {post.linkPreview.description && <span className="small">{post.linkPreview.description}</span>}
        </a>
      )}
      {post.unsupported && (
        <p className="muted small">
          Telegram does not show this post on the web (for example a poll, file or sticker). Open it in
          Telegram.
        </p>
      )}
      <div className="media-post-foot muted small">
        <span>{formatWhen(post.date)}</span>
        {post.views && <span>{post.views} views</span>}
        <a href={post.url} target="_blank" rel="noopener noreferrer">
          Open in Telegram ↗
        </a>
      </div>
    </div>
  );
}

function Run({ run }: { run: TelegramTextRun }) {
  const [shown, setShown] = useState(false);
  let node = <>{run.t}</>;
  if (run.code) node = <code>{node}</code>;
  if (run.italic) node = <i>{node}</i>;
  if (run.bold) node = <b>{node}</b>;
  if (run.href)
    node = (
      <a href={run.href} target="_blank" rel="noopener noreferrer">
        {node}
      </a>
    );
  if (run.spoiler && !shown)
    return (
      <span
        className="media-spoiler"
        role="button"
        tabIndex={0}
        title="Hidden text: click to show"
        onClick={() => setShown(true)}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && setShown(true)}
      >
        {run.t}
      </span>
    );
  return node;
}
