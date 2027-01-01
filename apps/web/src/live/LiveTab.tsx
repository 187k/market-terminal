import { useCallback, useMemo, useRef } from 'react';
import type { SimDelaySec, SimLiveDto } from '@mip/core/types';
import { api } from '../api';
import { formatDuration } from '../format';
import { useNow, usePersistentState, useTopic } from '../hooks';
import { LivePage } from './LivePage';
import type { LiveDetails } from './LivePanel';
import { asOld } from './old';
import './live.css';

const DETAILS: LiveDetails = {
  variant: (id, delay) => api.simVariant(id, delay),
  trades: async (id, delay) => (await api.simTrades({ variant: id, delay, limit: 8 })).trades,
  recentTrades: async (delay) => (await api.simTrades({ delay, limit: 200 })).trades,
  charts: true,
};
/** The server answers once a second; after this long without an answer the figures are old. */
const OLD_AFTER_MS = 6_000;

function Screen({ title, text }: { title: string; text: string }) {
  return (
    <main className="live live-screen">
      <section className="live-glass">
        <h2>{title}</h2>
        <p>{text}</p>
      </section>
    </main>
  );
}

/** Live tab on live data: pushed once a second over the WebSocket, polled while that is down. */
export function LiveTab({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [saved, setSaved] = usePersistentState<{ delay: SimDelaySec }>('mip.live.v1', { delay: 30 });
  const { delay } = saved;
  const load = useCallback(() => api.simLive(delay), [delay]);
  const answer = useTopic<SimLiveDto>(`sim:${delay}`, load, 2_000, onUnauthorized);
  // After a switch of the delay the previous picture stays until the first answer for the new one.
  const last = useRef(answer);
  if (answer.data) last.current = answer;
  const { data, updatedAt } = last.current;
  const { error } = answer;
  const clock = useNow();
  // Times come from the server; its clock may differ from the browser's.
  const now = data && updatedAt ? clock + (data.ts - updatedAt) : clock;
  const silentMs = updatedAt ? clock - updatedAt : 0;
  const old = silentMs > OLD_AFTER_MS;
  const shown = useMemo(() => (data && old ? asOld(data) : data), [data, old]);

  if (!shown)
    return error ? (
      <Screen
        title="No connection"
        text={`The server does not answer: ${error}. It is asked again every 2 s.`}
      />
    ) : (
      <Screen title="Loading…" text="Reading the virtual accounts." />
    );
  if (shown.strategies.length === 0)
    return (
      <Screen
        title="No strategy yet"
        text="The simulator has not run on this database. It creates its virtual accounts when it starts."
      />
    );
  const seen = shown.simulator.lastSeenAt;
  const alert = old
    ? `No connection. Figures are ${formatDuration(silentMs)} old and do not change.`
    : !shown.simulator.running
      ? `The simulator is stopped${seen === null ? '' : `, last seen ${formatDuration(Math.max(0, now - seen))} ago`}. No entries; open positions are not checked until it runs again.`
      : error
        ? 'The server cannot read the data at the moment.'
        : shown.exchanges.every((e) => e.state === 'down')
          ? 'No market data: the collector does not report. No entries; open positions cannot be valued.'
          : null;
  return (
    <LivePage
      data={shown}
      now={now}
      onDelay={(d) => setSaved({ delay: d })}
      details={DETAILS}
      alert={alert}
    />
  );
}
