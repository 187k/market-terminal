import type { ReactNode } from 'react';
import { formatCompact, formatSignedPct } from '../format';
import { signTone } from '../signalView';

/** Small building blocks shared by the signal detail sections. */
export const dash = '—';
export const n = (v: number | null | undefined, f: (x: number) => string): string =>
  typeof v === 'number' && Number.isFinite(v) ? f(v) : dash;
export const usd = (v: number | null | undefined) => n(v, (x) => `$${formatCompact(x)}`);
export const pct = (v: number | null | undefined, d = 2) => (
  <span className={signTone(v)}>{n(v, (x) => formatSignedPct(x, d))}</span>
);

export function Facts({ items }: { items: [string, ReactNode, string?][] }) {
  return (
    <dl className="facts">
      {items.map(([k, v, title]) => (
        <div key={k} title={title}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Notes({ title, items, tone }: { title: string; items: string[] | undefined; tone?: string }) {
  if (!items || items.length === 0) return null;
  return (
    <div className="notes">
      <h3 className="small muted">{title}</h3>
      <ul className={tone}>
        {items.map((i) => (
          <li key={i}>{i}</li>
        ))}
      </ul>
    </div>
  );
}

export function Link({ url, children }: { url: string | null | undefined; children: ReactNode }) {
  return url ? (
    <a href={url} target="_blank" rel="noreferrer">
      {children}
    </a>
  ) : (
    <>{children}</>
  );
}
