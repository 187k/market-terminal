import { useEffect, useRef, useState } from 'react';
import { priceAlertHit } from '@mip/analytics';
import type { ExchangeId, PriceAlertCondition, PriceAlertDto } from '@mip/core/types';
import { api, ApiError } from '../api';

/**
 * Sets and lists price alerts on the terminal's instrument. An alert fires once (the API checks
 * the live last price every second) and appears in the notification centre. Nothing is traded.
 */
export function AlertMenu({
  exchange,
  symbol,
  last,
  decimals,
  alerts,
}: {
  exchange: ExchangeId;
  symbol: string;
  last: number | null;
  decimals: number;
  /** Active alerts on this instrument. */
  alerts: PriceAlertDto[];
}) {
  const [open, setOpen] = useState(false);
  const [price, setPrice] = useState('');
  const [condition, setCondition] = useState<'auto' | PriceAlertCondition>('auto');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'pos' | 'neg'; text: string } | null>(null);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const toggle = () => {
    if (!open) {
      setPrice(last !== null ? last.toFixed(decimals) : '');
      setMessage(null);
    }
    setOpen(!open);
  };

  const level = Number(price);
  const side: PriceAlertCondition | null =
    condition !== 'auto'
      ? condition
      : last !== null && level > 0 && level !== last
        ? level > last
          ? 'above'
          : 'below'
        : null;

  const create = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const a = await api.createAlert({
        exchange,
        symbol,
        price: level,
        ...(condition !== 'auto' ? { condition } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      setMessage({ tone: 'pos', text: `Alert set: ${a.condition} ${a.price}.` });
      setNote('');
    } catch (err) {
      setMessage({ tone: 'neg', text: err instanceof ApiError ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="chart-menu" ref={root}>
      <button
        type="button"
        className="link"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={toggle}
        title="Price alerts on this instrument"
      >
        Alert{alerts.length ? ` (${alerts.length})` : ''}
      </button>
      {open && (
        <div className="chart-menu-pop alert-pop" role="dialog" aria-label="Price alert">
          <p className="menu-head">New price alert</p>
          <form
            className="alert-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (side && level > 0) void create();
            }}
          >
            <label>
              Last price
              <select
                value={condition}
                onChange={(e) => setCondition(e.target.value as 'auto' | PriceAlertCondition)}
                aria-label="Condition"
              >
                <option value="auto">reaches</option>
                <option value="above">is at or above</option>
                <option value="below">is at or below</option>
              </select>
            </label>
            <input
              className="search"
              type="number"
              inputMode="decimal"
              step="any"
              min="0"
              aria-label="Price"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
            />
            <input
              className="search"
              type="text"
              maxLength={200}
              placeholder="Note (optional)"
              aria-label="Note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
            <p className="small muted">
              {side
                ? last !== null && priceAlertHit(side, level, last)
                  ? `The last price (${last.toFixed(decimals)}) is already ${side === 'above' ? 'at or above' : 'at or below'} ${price}, so this alert fires right away.`
                  : `Fires once when the last price ${side === 'above' ? 'rises to' : 'falls to'} ${price}${last !== null ? ` (now ${last.toFixed(decimals)})` : ''}.`
                : last === null
                  ? 'No fresh last price: choose "at or above" or "at or below".'
                  : 'Enter a level different from the current price.'}
            </p>
            <button type="submit" className="btn" disabled={busy || !side || !(level > 0)}>
              Set alert
            </button>
          </form>
          {message && <p className={`small ${message.tone}`}>{message.text}</p>}
          {alerts.length > 0 && (
            <>
              <p className="menu-head">Active on this instrument</p>
              {alerts.map((a) => (
                <div key={a.id} className="notify-alert-row small">
                  <span>
                    {a.condition === 'above' ? '≥' : '≤'} {a.price}
                    {a.note ? <span className="muted"> · {a.note}</span> : null}
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost small"
                    onClick={() => void api.deleteAlert(a.id).catch(() => undefined)}
                    aria-label={`Delete alert ${a.condition} ${a.price}`}
                  >
                    Delete
                  </button>
                </div>
              ))}
            </>
          )}
          <p className="menu-note">
            Shown as dashed purple lines on the chart and in the notification centre when they fire.
          </p>
        </div>
      )}
    </div>
  );
}
