import type { SimLiveDto, SimTradeDto } from '@mip/core/types';
import type { Selection } from './LivePanel';

export interface SearchItem {
  key: string;
  kind: 'strategy' | 'source' | 'position' | 'trade';
  title: string;
  note: string;
  /** Lower-case text that is searched. */
  text: string;
  /** Opens a panel here, or a finished trade on the Demo page. */
  open: Selection | { trade: string; variant: string };
}

/** Everything that can be found: strategies with their versions, sources, open and finished trades. */
export function searchItems(data: SimLiveDto, trades: readonly SimTradeDto[]): SearchItem[] {
  const item = (x: Omit<SearchItem, 'text'>, ...more: string[]): SearchItem => ({
    ...x,
    text: [x.title, x.note, ...more].join(' ').toLowerCase(),
  });
  const open = new Set(data.positions.map((p) => p.id));
  return [
    ...data.strategies.map((s) =>
      item(
        {
          key: `strategy-${s.id}`,
          kind: 'strategy',
          title: `${s.id} ${s.name}`,
          note: `${s.open} open, ${s.trades} closed`,
          open: { kind: 'strategy', id: s.id },
        },
        ...s.variants.map((v) => `${v.id} ${v.name}`),
      ),
    ),
    ...data.sources.map((s) =>
      item({
        key: `source-${s.id}`,
        kind: 'source',
        title: s.name,
        note: `${s.events.length} in the last hour`,
        open: { kind: 'source', id: s.id },
      }),
    ),
    ...data.positions.map((p) =>
      item(
        {
          key: `position-${p.id}`,
          kind: 'position',
          title: p.asset,
          note: `${p.variantId}, open, trade ${p.id}`,
          open: { kind: 'position', id: p.id },
        },
        ...p.legs.map((l) => `${l.exchange} ${l.symbol}`),
      ),
    ),
    ...trades
      .filter((t) => t.status !== 'open' && !open.has(t.id))
      .map((t) =>
        item(
          {
            key: `trade-${t.id}`,
            kind: 'trade',
            title: t.asset,
            note: `${t.variantId}, ${t.status}, trade ${t.id}`,
            open: { trade: t.id, variant: t.variantId },
          },
          ...t.legs.map((l) => `${l.exchange} ${l.symbol}`),
        ),
      ),
  ];
}

/** Items that hold every word of the query; those whose title begins with it come first. */
export function search(items: readonly SearchItem[], query: string, limit = 12): SearchItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = items.filter((i) => words.every((w) => i.text.includes(w)));
  const first = (i: SearchItem) => (words[0] && i.title.toLowerCase().startsWith(words[0]) ? 0 : 1);
  return hits
    .map((i, n) => ({ i, n }))
    .sort((a, b) => first(a.i) - first(b.i) || a.n - b.n)
    .slice(0, limit)
    .map((x) => x.i);
}
