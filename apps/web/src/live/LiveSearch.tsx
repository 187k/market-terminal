import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { SimLiveDto, SimTradeDto } from '@mip/core/types';
import { navigate } from '../route';
import type { Selection } from './LivePanel';
import { search, searchItems, type SearchItem } from './search';

/** Search over strategies, coins and trades (Ctrl/⌘+K). Plain text matching, no language model. */
export function LiveSearch({
  data,
  recentTrades,
  onSelect,
  onClose,
}: {
  data: SimLiveDto;
  recentTrades: (delaySec: number) => Promise<SimTradeDto[]>;
  onSelect: (s: Selection) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [trades, setTrades] = useState<SimTradeDto[]>([]);
  const [problem, setProblem] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    input.current?.focus();
    return () => previous?.focus?.({ preventScroll: true });
  }, []);
  useEffect(() => {
    let current = true;
    recentTrades(data.delaySec).then(
      (t) => current && setTrades(t),
      () => current && setProblem(true),
    );
    return () => {
      current = false;
    };
  }, [data.delaySec, recentTrades]);
  const hits = useMemo(() => search(searchItems(data, trades), query), [data, trades, query]);
  const index = Math.min(active, Math.max(0, hits.length - 1));
  const open = (i: SearchItem | undefined) => {
    if (!i) return;
    onClose();
    if ('trade' in i.open) navigate({ page: 'demo', variant: i.open.variant, trade: i.open.trade });
    else onSelect(i.open);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') setActive(Math.min(index + 1, hits.length - 1));
    else if (e.key === 'ArrowUp') setActive(Math.max(index - 1, 0));
    else if (e.key === 'Enter') open(hits[index]);
    else if (e.key === 'Escape') onClose();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <div className="live-search-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="live-search" role="dialog" aria-modal="true" aria-label="Search" onKeyDown={onKey}>
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="live-search-list"
          aria-activedescendant={hits[index] ? `hit-${hits[index].key}` : undefined}
          placeholder="Strategy, coin, exchange or trade number"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
        />
        <ul id="live-search-list" role="listbox" aria-label="Results">
          {hits.map((h, i) => (
            <li
              key={h.key}
              id={`hit-${h.key}`}
              role="option"
              aria-selected={i === index}
              onPointerMove={() => setActive(i)}
              onClick={() => open(h)}
            >
              <b>{h.title}</b>
              <span className="live-note">{h.note}</span>
              <span className="live-cap">{h.kind}</span>
            </li>
          ))}
          {hits.length === 0 && <li className="live-note live-nothing">Nothing found.</li>}
        </ul>
        <p className="live-note">
          ↑ ↓ choose · Enter open · Esc close
          {problem ? ' · finished trades could not be loaded' : ' · finished trades among the latest 200'}
        </p>
      </div>
    </div>
  );
}
