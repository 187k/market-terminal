import { useState } from 'react';
import type { SimDelaySec, SimLiveDto, SimTradeDto, SimVariantDetailDto } from '@mip/core/types';
import { PageTabs } from '../components/PageTabs';
import { LivePage } from './LivePage';
import type { LiveDetails } from './LivePanel';
import recorded from './recorded.json';

interface Recording {
  live: Record<string, SimLiveDto>;
  details: Record<string, SimVariantDetailDto | null>;
  trades: Record<string, SimTradeDto[]>;
}
const DATA = recorded as unknown as Recording;
const DETAILS: LiveDetails = {
  variant: async (id, delay) => DATA.details[`${id}/${delay}`] ?? null,
  trades: async (id, delay) => DATA.trades[`${id}/${delay}`] ?? [],
  recentTrades: async (delay) =>
    Object.entries(DATA.trades).flatMap(([key, trades]) => (key.endsWith(`/${delay}`) ? trades : [])),
  charts: false,
};

/**
 * Development only: the Live tab on a recording made with `npm run record:live` (real virtual trades).
 * `App` loads it behind `import.meta.env.DEV`, so neither this file nor the recording is in a build.
 */
export default function LivePreview() {
  const [delay, setDelay] = useState<SimDelaySec>(30);
  const data = DATA.live[delay]!;
  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden>
            ◆
          </span>
          Market Intelligence
        </div>
        <PageTabs page="live" />
      </header>
      <LivePage
        data={data}
        now={data.ts}
        onDelay={setDelay}
        details={DETAILS}
        notice={
          <span className="live-recorded">
            Recorded {new Date(data.ts).toISOString().slice(0, 16).replace('T', ' ')} UTC · not live
          </span>
        }
      />
    </div>
  );
}
