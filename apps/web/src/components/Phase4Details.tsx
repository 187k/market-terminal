import { useEffect, useState } from 'react';
import type {
  LeadLagData,
  LeadLagStatsResponse,
  ListingsData,
  WhalePositionData,
  WhalesData,
} from '@mip/core/types';
import { api, ApiError } from '../api';
import { formatCompact, formatPrice, formatWhen } from '../format';
import { exName } from '../signalView';
import { dash, Facts, Link, n, Notes, pct, usd } from './DetailParts';

/** Detail sections of the Stage 7, Phase 4 bots (listings, Hyperliquid whales, lead-lag). */

const price = (v: number | null | undefined) => n(v, formatPrice);

export function ListingsDetails({ d }: { d: Partial<ListingsData> }) {
  return (
    <>
      <Facts
        items={[
          ['Kind', d.kind === 'delisting' ? 'left the tradable list' : 'new perpetual'],
          [
            'First seen',
            formatWhen(d.firstSeenAt ?? null),
            'When the collector first saw it in the instrument list (re-read every 15 minutes)',
          ],
          ['Exchange listing time', formatWhen(d.launchTime ?? null)],
          ...(d.kind === 'delisting'
            ? [['Left the list', formatWhen(d.delistedAt ?? null)] as [string, string]]
            : []),
          ['Universe tier', d.tier ?? 'not monitored'],
          ['Mid', price(d.mid), 'Per coin, contract multiplier applied'],
          ['Book spread', pct(d.spreadPct, 3)],
          [
            'Funding',
            d.funding ? (
              <>
                {pct(d.funding.rate * 100, 4)} per {d.funding.intervalHours} h ({pct(d.funding.rate24hPct, 3)}
                /24h)
              </>
            ) : (
              dash
            ),
          ],
          ['Open interest', d.oi ? `${n(d.oi.value, formatCompact)} (${usd(d.oi.usd)})` : dash],
          ['OI since first snapshot', d.oi ? pct(d.oi.changeSinceFirstPct) : dash],
          ['24h turnover', usd(d.turnover24h)],
          ['vs other venues', pct(d.premiumPct), 'Mid vs the median mid of the other venues'],
        ]}
      />
      <Notes title="Coverage" items={d.notMonitoredReason ? [d.notMonitoredReason] : undefined} />
      {(d.others ?? []).length > 0 && (
        <div className="table-wrap">
          <table className="table compact">
            <thead>
              <tr>
                <th>Also on</th>
                <th className="num">Mid</th>
                <th className="num">Funding 24h</th>
                <th className="num">24h turnover</th>
              </tr>
            </thead>
            <tbody>
              {(d.others ?? []).map((o) => (
                <tr key={o.exchange}>
                  <td>
                    <Link url={o.url}>{`${exName(o.exchange)} ${o.symbol}`}</Link>
                  </td>
                  <td className="num">{price(o.mid)}</td>
                  <td className="num">{pct(o.funding24hPct, 3)}</td>
                  <td className="num">{usd(o.turnover24h)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

const positionText = (p: WhalePositionData | null | undefined) =>
  p
    ? `${p.side} ${usd(p.notionalUsd)}${p.leverage !== null ? ` · ${p.leverage}× ${p.leverageType ?? ''}` : ''} · entry ${price(p.entryPx)} · liq. ${price(p.liquidationPx)}`
    : 'none';

export function WhalesDetails({ d }: { d: Partial<WhalesData> }) {
  return (
    <>
      <Facts
        items={[
          [
            'Wallet',
            d.wallet ? (
              <Link url={`https://app.hyperliquid.xyz/explorer/address/${d.wallet}`}>{d.wallet}</Link>
            ) : (
              dash
            ),
            'Public on-chain address; not linked to any person',
          ],
          ['Change', (d.kind ?? dash).replace('_', ' ')],
          ['Change, USD', d.kind === 'near_liquidation' ? dash : usd(d.changeUsd)],
          ['Before', positionText(d.before)],
          ['Now', positionText(d.now)],
          ['Mark', price(d.mark)],
          ['To liquidation', pct(d.liquidationDistancePct)],
          ['Account value', usd(d.accountValueUsd)],
          ['Polled', `${formatWhen(d.previousPollAt ?? null)} → ${formatWhen(d.polledAt ?? null)}`],
          ['Found through', d.discoveredBy === 'twap' ? 'TWAP slices' : 'a large trade'],
          ['Wallets watched', n(d.walletsWatched, String)],
        ]}
      />
    </>
  );
}

export function LeadLagDetails({ d }: { d: Partial<LeadLagData> }) {
  return (
    <>
      <Facts
        items={[
          ['Leader', `${exName(d.leader)} ${d.leaderSymbol ?? ''}`],
          ['Move', d.move ?? dash],
          ['Leader move now', pct(d.leaderMovePct)],
          ['Lagging venue move', pct(d.laggardMovePct)],
          ['Window', d.windowSec ? `${d.windowSec} s` : dash],
          ['Leader moved at', formatWhen(d.movedAt ?? null)],
        ]}
      />
      <div className="table-wrap">
        <table className="table compact">
          <thead>
            <tr>
              <th>Venue</th>
              <th className="num">Move</th>
              <th className="num" title="First move of half the detection threshold, behind the leader">
                Delay
              </th>
              <th className="num" title="Median receive − exchange time over the last minute">
                Feed delay
              </th>
              <th className="num" title="Value at the best level on the entry side">
                Depth
              </th>
            </tr>
          </thead>
          <tbody>
            {(d.venues ?? []).map((v) => (
              <tr key={v.exchange} className={v.lagging ? 'row-strong' : undefined}>
                <td>
                  <Link url={v.url}>{`${exName(v.exchange)} ${v.symbol}`}</Link>
                </td>
                <td className="num">{pct(v.movePct)}</td>
                <td className="num">
                  {v.delayMs === null
                    ? 'not yet'
                    : v.delayMs === 0
                      ? 'first'
                      : `+${Math.round(v.delayMs)} ms`}
                </td>
                <td className="num">{n(v.feedDelayMs, (x) => `${Math.round(x)} ms`)}</td>
                <td className="num">{usd(v.depthUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {d.stats && (
        <Notes
          title={`Last ${d.stats.hours} h on this coin (${d.stats.moves} moves)`}
          items={d.stats.venues.map(
            (v) =>
              `${exName(v.exchange)}: first in ${v.led} of ${v.moves}${v.medianDelayMs !== null ? `, otherwise median +${Math.round(v.medianDelayMs)} ms` : ''}`,
          )}
        />
      )}
    </>
  );
}

const STATS_HOURS = [6, 24, 168] as const;

/** Lead-lag statistics per coin (Stage 7, 4.4): the main value of the lead-lag bot. */
export function LeadLagStatsView({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [hours, setHours] = useState<number>(24);
  const [data, setData] = useState<LeadLagStatsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setError(null);
    api
      .leadLag(hours)
      .then((d) => live && setData(d))
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) return onUnauthorized();
        if (live) setError((err as Error).message);
      });
    return () => {
      live = false;
    };
  }, [hours, onUnauthorized]);
  return (
    <div className="pad">
      <div className="tabs" role="tablist" aria-label="Period">
        {STATS_HOURS.map((h) => (
          <button
            key={h}
            type="button"
            role="tab"
            aria-selected={hours === h}
            className={`tab ${hours === h ? 'tab-active' : ''}`}
            onClick={() => setHours(h)}
          >
            {h < 48 ? `${h} h` : `${h / 24} d`}
          </button>
        ))}
      </div>
      {error && <p className="neg small">{error}</p>}
      <p className="small muted">
        {data
          ? `${data.moves} moves on ${data.assets.length} coins. A venue's delay is when it first moved half the detection threshold, behind the first venue (exchange event times).`
          : 'Loading…'}
      </p>
      {data && data.assets.length > 0 && (
        <div className="table-wrap">
          <table className="table compact">
            <thead>
              <tr>
                <th>Coin</th>
                <th className="num">Moves</th>
                <th>Usually first</th>
                <th>Others (first in / median delay)</th>
              </tr>
            </thead>
            <tbody>
              {data.assets.map((a) => {
                const [top, ...rest] = a.venues;
                return (
                  <tr key={a.asset}>
                    <td>{a.asset}</td>
                    <td className="num">{a.moves}</td>
                    <td>{top ? `${exName(top.exchange)} (${top.led}/${top.moves})` : dash}</td>
                    <td className="small">
                      {rest
                        .map(
                          (v) =>
                            `${exName(v.exchange)} ${v.led}/${v.moves}${v.medianDelayMs !== null ? ` +${Math.round(v.medianDelayMs)} ms` : ''}`,
                        )
                        .join(' · ') || dash}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
