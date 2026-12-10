import type {
  ActivityData,
  ActivityMetric,
  CarryData,
  CrowdData,
  CrowdShareData,
  LiquidationsData,
} from '@mip/core/types';
import { formatCompact, formatCountdown, formatPrice, formatRate, formatWhen } from '../format';
import { useNow } from '../hooks';
import { exName, signTone } from '../signalView';
import { dash, Facts, Link, n, Notes, pct, usd } from './DetailParts';

/** Detail sections of the Stage 7, Phase 3 bots (liquidations, carry, activity, crowd). */

const BASIS: Record<string, string> = {
  absolute: 'fixed threshold',
  zscore: 'z-score threshold',
  both: 'z-score and fixed floor',
  absolute_warming_up: 'fixed threshold (z-score warming up)',
};

const signedUsd = (v: number | null | undefined) =>
  n(v, (x) => `${x < 0 ? '−' : '+'}$${formatCompact(Math.abs(x))}`);

export function LiquidationsDetails({ d }: { d: Partial<LiquidationsData> }) {
  return (
    <>
      <Facts
        items={[
          ['Kind', d.kind === 'exhausting' ? 'cascade exhausting' : 'cascade'],
          ['Liquidated side', d.side ?? dash],
          ['Window', d.windowMinutes ? `${d.windowMinutes} min` : dash],
          ['Side total', usd(d.sideUsd), 'Sum across the exchanges below; sampled feeds undercount'],
          ['Longs / shorts', `${usd(d.longUsd)} / ${usd(d.shortUsd)}`],
          [
            'z-score',
            d.score?.z != null ? d.score.z.toFixed(1) : (d.score?.zNote ?? dash),
            'Window total on log10(1 + USD) against the coin’s 5-minute totals',
          ],
          ['Usual per 5 min', usd(d.score?.medianUsd)],
          ['Signal on', BASIS[d.thresholdBasis ?? ''] ?? dash],
          ['Price change', pct(d.priceChangePct), 'Median of the coin’s exchanges over the window'],
          ['OI change', pct(d.oiChangePct), `Median of ${d.oiExchanges ?? 0} exchanges`],
          ['Funding 24h', pct(d.funding24hPct, 3)],
          ['CVD', signedUsd(d.cvdUsd), d.cvdNote ?? 'Taker buys − sells from every received trade'],
          ['Peak minute', usd(d.peakPerMinuteUsd)],
          ['Reference', <Link url={d.url}>{`${exName(d.exchange)} ${d.symbol ?? ''}`}</Link>],
        ]}
      />
      <div className="table-wrap">
        <table className="table compact">
          <thead>
            <tr>
              <th>Exchange</th>
              <th className="num">Longs</th>
              <th className="num">Shorts</th>
              <th className="num">Count</th>
              <th>Feed</th>
              <th className="num">Recorded</th>
            </tr>
          </thead>
          <tbody>
            {(d.byExchange ?? []).map((e) => (
              <tr key={e.exchange}>
                <td>{exName(e.exchange)}</td>
                <td className="num neg">{usd(e.longUsd)}</td>
                <td className="num pos">{usd(e.shortUsd)}</td>
                <td className="num">{e.count}</td>
                <td className={e.coverage === 'sampled' ? 'warn' : 'muted'}>
                  {e.coverage === 'sampled' ? 'sampled (lower bound)' : 'all'}
                </td>
                <td className="num">
                  {e.coveredMinutes}/{Math.max(0, e.windowMinutes - 1)} min
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Notes
        title="Not included"
        items={(d.missing ?? []).map((m) => `${exName(m.exchange)}: ${m.reason}`)}
      />
    </>
  );
}

export function CarryDetails({ d }: { d: Partial<CarryData> }) {
  const now = useNow(1000);
  const legs = [d.long && { role: 'Long', l: d.long }, d.short && { role: 'Short', l: d.short }].filter(
    (x): x is { role: string; l: NonNullable<CarryData['long']> } => !!x,
  );
  return (
    <>
      <div className="table-wrap">
        <table className="table compact">
          <thead>
            <tr>
              <th>Leg</th>
              <th className="num">Rate</th>
              <th className="num">24h</th>
              <th className="num">Every</th>
              <th className="num">Next</th>
              <th className="num" title="Settled rates with the same sign as the live rate">
                Persistence
              </th>
              <th className="num">Entry (VWAP)</th>
              <th className="num">Exit (today)</th>
            </tr>
          </thead>
          <tbody>
            {legs.map(({ role, l }) => (
              <tr key={role}>
                <td>
                  {role} <Link url={l.url}>{`${exName(l.exchange)} ${l.symbol}`}</Link>
                  {l.quote !== 'USDT' ? <span className="muted"> ({l.quote})</span> : null}
                </td>
                <td className={`num ${signTone(l.rate)}`}>{formatRate(l.rate)}</td>
                <td className={`num ${signTone(l.rate24h)}`}>{(l.rate24h * 100).toFixed(3)} %</td>
                <td className="num">{l.intervalHours}h</td>
                <td className="num">{formatCountdown(l.nextFundingTime, now)}</td>
                <td className="num">
                  {l.persistence ? `${l.persistence.sameSign}/${l.persistence.n}` : dash}
                </td>
                <td className="num">{formatPrice(l.entryPrice)}</td>
                <td className="num">
                  {formatPrice(l.exitPrice)}
                  {!l.bookComplete ? <span className="warn"> thin</span> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Facts
        items={[
          ['Position per leg', usd(d.positionUsd)],
          [
            'Entry',
            pct(d.costs?.entryPct, 3),
            'Sell the short leg at its bid minus buy the long leg at its ask',
          ],
          ['Exit (books unchanged)', pct(d.costs?.exitPct, 3)],
          [
            'Fees',
            pct(d.costs ? -d.costs.feesPct : null, 3),
            `4 × ${d.costs?.feeMode ?? 'taker'} (${d.costs?.feeSource ?? ''})`,
          ],
        ]}
      />
      <div className="table-wrap">
        <table className="table compact">
          <thead>
            <tr>
              <th>Horizon</th>
              <th className="num">Hours</th>
              <th className="num">Settlements L / S</th>
              <th
                className="num"
                title="Next settlement at the live rate, later ones weighted by persistence"
              >
                Expected funding
              </th>
              <th className="num">If rates hold</th>
              <th className="num">Net</th>
              <th className="num">Net $</th>
            </tr>
          </thead>
          <tbody>
            {(d.horizons ?? []).map((h, i) => (
              <tr key={h.k} className={i === d.best ? 'row-strong' : undefined}>
                <td>
                  {h.k} settlement{h.k > 1 ? 's' : ''}
                </td>
                <td className="num">{h.hours.toFixed(1)}</td>
                <td className="num">
                  {h.settlementsLong} / {h.settlementsShort}
                </td>
                <td className="num">{pct(h.expectedPct, 3)}</td>
                <td className="num">{pct(h.ifHeldPct, 3)}</td>
                <td className="num">{pct(h.netPct, 3)}</td>
                <td className={`num ${signTone(h.netUsd)}`}>{signedUsd(h.netUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {d.conversion ? <p className="small muted">USDC converted: {d.conversion}</p> : null}
      <Notes title="Preliminary" items={d.preliminary} tone="warn" />
      <p className="small muted">Funding rates are estimates until settlement.</p>
    </>
  );
}

const METRIC_LABEL: Record<ActivityMetric, string> = {
  volume: 'Volume',
  trades: 'Trades',
  range: 'Range',
  openInterest: '|OI change|',
};
const METRICS: ActivityMetric[] = ['volume', 'trades', 'range', 'openInterest'];

export function ActivityDetails({ d }: { d: Partial<ActivityData> }) {
  return (
    <>
      <Facts
        items={[
          ['Window', d.window ?? dash],
          ['Anomalous exchanges', String(d.anomalousCount ?? 0)],
          [
            'Moved first',
            d.firstMover ? `${exName(d.firstMover.exchange)} at ${formatWhen(d.firstMover.at)}` : dash,
          ],
          ['Price change', pct(d.priceChangePct)],
          ['CVD', signedUsd(d.cvdUsd), 'Taker buys − sells on the anomalous exchanges, every received trade'],
        ]}
      />
      <div className="table-wrap">
        <table className="table compact">
          <thead>
            <tr>
              <th>Exchange</th>
              <th className="num">Traded</th>
              {METRICS.map((m) => (
                <th key={m} className="num" title="Times the same-time-of-day median (z-score)">
                  {METRIC_LABEL[m]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(d.exchanges ?? []).map((e) => (
              <tr key={e.exchange} className={e.anomalous ? 'row-strong' : undefined}>
                <td>
                  <Link url={e.url}>{`${exName(e.exchange)} ${e.symbol}`}</Link>
                </td>
                <td className="num">{usd(e.volumeUsd)}</td>
                {METRICS.map((m) => {
                  const x = e.metrics[m];
                  return (
                    <td key={m} className={`num ${x.anomalous ? 'warn' : ''}`} title={x.note ?? undefined}>
                      {x.timesNormal !== null ? `${x.timesNormal.toFixed(1)}×` : dash}
                      {x.z !== null ? <span className="muted"> z {x.z.toFixed(1)}</span> : null}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="small muted">Compared with the same time of day on earlier days.</p>
    </>
  );
}

const shareCell = (x: CrowdShareData | null) =>
  x ? (
    <span title={x.zNote ?? undefined}>
      {(x.longShare * 100).toFixed(1)} %
      {x.z !== null ? <span className="muted"> z {x.z.toFixed(1)}</span> : null}
    </span>
  ) : (
    dash
  );

export function CrowdDetails({ d }: { d: Partial<CrowdData> }) {
  return (
    <>
      <Facts
        items={[
          ['Kind', d.kind === 'divergence' ? 'top traders vs everyone' : 'crowded side'],
          ['Side', d.side ?? dash],
          ['OI window', d.oiWindowHours ? `${d.oiWindowHours} h` : dash],
        ]}
      />
      <div className="table-wrap">
        <table className="table compact">
          <thead>
            <tr>
              <th>Exchange</th>
              <th className="num" title="Share of all accounts net long">
                Accounts long
              </th>
              <th className="num">Top accounts</th>
              <th className="num">Top positions</th>
              <th className="num" title="Top positions minus all accounts, percentage points">
                Gap
              </th>
              <th className="num">Funding 24h</th>
              <th className="num">OI change</th>
            </tr>
          </thead>
          <tbody>
            {(d.exchanges ?? []).map((e) => (
              <tr key={e.exchange} className={e.agrees ? 'row-strong' : undefined}>
                <td>
                  <Link url={e.url}>{`${exName(e.exchange)} ${e.symbol}`}</Link>
                </td>
                <td className="num">{shareCell(e.accounts)}</td>
                <td className="num">{shareCell(e.topAccounts)}</td>
                <td className="num">{shareCell(e.topPositions)}</td>
                <td className="num">{e.divergence ? pct(e.divergence.value * 100, 1) : dash}</td>
                <td className="num">{pct(e.funding24hPct, 3)}</td>
                <td className="num">{pct(e.oiChangePct)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
