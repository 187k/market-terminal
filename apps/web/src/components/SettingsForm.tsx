import { useEffect, useMemo, useState } from 'react';
import { EXCHANGE_NAMES, isExchangeId, type ScannerId, type ScannerSettingsDto } from '@mip/core/types';
import { api, ApiError } from '../api';
import { formatWhen } from '../format';

/** The parts of JSON Schema the form understands (what zod's toJSONSchema emits). */
interface Schema {
  type?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  enum?: string[];
  items?: Schema;
  properties?: Record<string, Schema>;
}

interface Meta {
  label: string;
  unit?: string;
  help?: string;
}

/** Labels and help for each setting. Bounds and types come from the server's schema. */
const META: Record<string, Meta> = {
  notifyTelegram: {
    label: 'Send Telegram messages',
    help: 'Signals are recorded and shown here either way.',
  },
  notifyResolved: { label: 'Edit the message when a signal resolves' },
  exchanges: { label: 'Exchanges', help: 'Only the selected exchanges; none selected = all.' },
  tiers: {
    label: 'Universe tiers',
    help: 'Tier 1 = the top coins by market cap; tier 2 = the next coins by perpetual turnover and new listings.',
  },
  includeAssets: {
    label: 'Only these assets',
    help: 'Asset codes separated by commas, e.g. BTC, ETH. Empty = all.',
  },
  excludeAssets: { label: 'Never these assets', help: 'Asset codes separated by commas.' },
  minTurnover24hUsd: { label: 'Min 24h turnover', unit: '$' },
  confirmSec: {
    label: 'Confirm for',
    unit: 's',
    help: 'A condition must hold this long before a signal opens.',
  },
  resolveAfterSec: {
    label: 'Resolve after',
    unit: 's',
    help: 'A signal resolves after its condition has been absent this long.',
  },
  cooldownMinutes: {
    label: 'Cooldown',
    unit: 'min',
    help: 'The same signal coming back within this time reopens it instead of sending a new message.',
  },
  minUpdateIntervalSec: { label: 'Min time between message edits', unit: 's' },
  significantChangePct: {
    label: 'Significant change',
    unit: '%',
    help: 'Relative change of the main figure that counts as significant and edits the message.',
  },
  resolveRatio: {
    label: 'Keep open down to',
    unit: '× threshold',
    help: 'Hysteresis: an open signal stays open while its figure is at least this share of the open threshold, so values hovering around the threshold do not open and close repeatedly.',
  },
  cooldownScope: {
    label: 'One signal per',
    help: 'asset = one signal per coin and direction (other exchanges and windows are listed in it); asset+exchange = per coin, exchange and direction; signal = every finding separately.',
  },
  // Importance and delivery
  highStrength: {
    label: 'High importance from',
    unit: '× threshold',
    help: 'A signal this far past its open threshold is high importance: its own Telegram message with sound.',
  },
  highMinExchanges: {
    label: 'High importance when on at least',
    unit: 'exchanges',
    help: 'Merged findings from this many exchanges make a signal high importance. 0 = off.',
  },
  normalDelivery: {
    label: 'Normal-importance signals',
    help: 'digest = listed in one message per digest interval; message = own message without sound (within the daily budget); none = dashboard only.',
  },
  digestIntervalMinutes: {
    label: 'Digest every',
    unit: 'min',
    help: 'Aligned to the clock (60 = on the hour). 0 = no digest.',
  },
  maxSignalsPerDay: {
    label: 'Max own messages per 24 h',
    help: 'Rolling 24 h. Beyond it normal signals go to the digest; high-importance signals are always sent. 0 = no limit.',
  },
  // Fair price
  minDeviationPct: { label: 'Min deviation', unit: '%', help: '|last − mark| / mark × 100' },
  requireExecutable: {
    label: 'Require the order book to offer it',
    help: 'Ask below mark for LONG, bid above mark for SHORT, by at least the executable edge. Filters stale last prices.',
  },
  minExecutableEdgePct: { label: 'Min executable edge', unit: '%' },
  fairIndexWarnPct: { label: 'Warn when fair vs index exceeds', unit: '%' },
  minTopOfBookUsd: { label: 'Min top of book', unit: '$', help: 'Notional at the best level.' },
  maxSpreadPct: { label: 'Max book spread', unit: '%', help: 'Bid–ask spread, percent of mid.' },
  minConsensusEdgePct: {
    label: 'Min gap to the other exchanges',
    unit: '%',
    help: 'Signal when this exchange’s ask (LONG) or bid (SHORT) is this far from the depth-weighted median mid of the same coin on the other exchanges. 0 = off.',
  },
  minConsensusVenues: {
    label: 'Other exchanges needed for a consensus',
    help: 'The exchange itself is never part of its own consensus.',
  },
  fundingAlignment: {
    label: 'Mark “in line with funding”',
    help: 'LONG while funding is negative, SHORT while it is positive: the gap is already priced into funding, so the signal stays at normal importance.',
  },
  fundingAlignMin24hPct: { label: 'Funding counts from', unit: '% / 24h' },
  hyperliquid: {
    label: 'Hyperliquid thresholds',
    help: 'Hyperliquid’s mark is a median of oracle, book and external prices and it quotes in USDC, so it has its own thresholds.',
  },
  // Open interest
  thresholds: {
    label: 'Thresholds per window',
    help: 'OI growth / decline within the window that opens a signal, percent.',
  },
  growthPct: { label: 'Growth', unit: '%' },
  declinePct: { label: 'Decline', unit: '%' },
  signalOnGrowth: { label: 'Signal on growth' },
  signalOnDecline: { label: 'Signal on decline' },
  minOiUsd: { label: 'Min open interest', unit: '$', help: 'Current OI × mark price.' },
  zThreshold: {
    label: 'z-score threshold',
    help: 'Robust z-score against this instrument’s own history (OI change, premium, gap): (x − median) / (1.4826 × MAD). 4 = far outside its usual range.',
  },
  // Adaptive thresholds (Stage 7, Phase 2)
  thresholdMode: {
    label: 'Threshold mode',
    help: 'absolute: fixed thresholds only. zscore: z-score only. both: the z-score must reach its threshold and the fixed threshold acts as a floor.',
  },
  baselineDays: {
    label: 'Baseline length',
    unit: 'days',
    help: 'How much of each instrument’s stored history defines “normal” (median and MAD).',
  },
  minBaselineHours: {
    label: 'History needed for z-scores',
    unit: 'h',
    help: 'Until an instrument has this much history its z-score is “warming up”, never guessed.',
  },
  absoluteWhileWarmingUp: {
    label: 'Use the fixed threshold while warming up',
    help: 'In “both” mode, signal on the fixed threshold alone (labelled) while an instrument’s z-score is not ready. Off: no signal until it is.',
  },
  // Funding
  extreme24hPct: { label: 'Extreme funding, normalised to 24h', unit: '%' },
  preSettlementMinutes: {
    label: 'High importance before settlement',
    unit: 'min',
    help: 'An extreme rate within this time of the next funding payment becomes high importance. 0 = off.',
  },
  signalExtremes: { label: 'Signal extreme funding' },
  extremesOnlyBeforeSettlement: {
    label: 'Extreme funding only before settlement',
    help: 'Signal an extreme rate only within the pre-settlement window, when the payment is close.',
  },
  persistenceSettlements: {
    label: 'Settlements behind the persistence score',
    help: 'The last settled rates from the exchange history, each normalised to 24 h.',
  },
  minPersistence: {
    label: 'Min persistence',
    unit: '0–1',
    help: 'Share of those settlements on the same side as the current rate. 0 = show the score without filtering.',
  },
  signalIntervalChanges: {
    label: 'Signal funding interval changes',
    help: 'For example 8 h → 4 h, which exchanges do when funding hits its cap.',
  },
  intervalChangeHours: { label: 'Interval change stays a signal for', unit: 'h' },
  // Spread
  minGrossSpreadPct: { label: 'Min gross spread', unit: '%' },
  minNetSpreadPct: { label: 'Min net spread', unit: '%', help: 'After fees, VWAP slippage and funding.' },
  positionUsd: { label: 'Position per leg', unit: '$', help: 'Used for VWAP and profit.' },
  holdingHours: {
    label: 'Holding period',
    unit: 'h',
    help: 'Funding over this period is included (Spread: 0 = ignore funding).',
  },
  maxPlausibleSpreadPct: {
    label: 'Max plausible spread',
    unit: '%',
    help: 'Larger gaps are treated as an instrument-mapping problem, never as a signal.',
  },
  maxQuoteSkewMs: {
    label: 'Max time between the two quotes',
    unit: 'ms',
    help: 'After removing each exchange’s measured feed delay.',
  },
  lowReliabilityLatencyMs: {
    label: '“Low reliability” above feed delay',
    unit: 'ms',
    help: 'A leg whose feed delay p95 exceeds this (or is unknown) is flagged in the risk list.',
  },
  allowMixedQuotes: { label: 'Compare USDC (Hyperliquid) with USDT contracts' },
  takerFees: {
    label: 'Taker fees',
    help: 'Fractions: 0.0005 = 0.05 %. Defaults are base-tier rates; your account tier may differ.',
  },
  // TWAP
  windowMinutes: { label: 'Analysis window', unit: 'min' },
  minSlices: { label: 'Min similar executions' },
  minDurationSec: { label: 'Min duration', unit: 's' },
  minNotionalUsd: { label: 'Min executed volume', unit: '$' },
  minNotionalPctOfTurnover: {
    label: 'Min executed volume, share of 24h turnover',
    unit: '%',
    help: 'Heuristic patterns must also reach this share of the instrument’s 24 h turnover (whichever is larger). Exchange-confirmed TWAPs need only the absolute minimum.',
  },
  sizeTolerancePct: { label: 'Similar size tolerance', unit: '%' },
  minConfidence: {
    label: 'Min confidence',
    unit: '0–1',
    help: 'Heuristic patterns below this are not reported.',
  },
  hyperliquidConfirmed: { label: 'Report Hyperliquid TWAP slices as exchange-confirmed' },
  binance: {
    label: 'Binance pattern settings',
    help: 'Binance publishes aggregated trades (same price and side within 100 ms), so its patterns have their own settings.',
  },
  hyperliquidFillHistory: {
    label: 'Fetch Hyperliquid TWAP fill history',
    help: 'Executed figures for TWAP wallets beyond the 10 the live feed can follow (one request a minute at most).',
  },
  // Liquidation cascades (Stage 7, Phase 3)
  minLiquidationUsd: {
    label: 'Min liquidated in the window',
    unit: '$',
    help: 'One side across exchanges. Sampled feeds (Binance, Bitget, OKX) undercount.',
  },
  requireOiDecline: { label: 'Require open interest to fall' },
  requirePriceMove: { label: 'Require the price to move against the liquidated side' },
  minPriceMovePct: { label: 'Min price move', unit: '%' },
  signalExhaustion: {
    label: 'Signal when a cascade stops',
    help: 'Liquidations fade and the price steadies: a common reversal point.',
  },
  exhaustionQuietMinutes: { label: 'Quiet minutes', unit: 'min' },
  exhaustionRatio: { label: 'Quiet below', unit: '× peak minute' },
  exhaustionStableMovePct: { label: 'Price steady within', unit: '%' },
  exhaustionLookbackMinutes: { label: 'Look for exhaustion up to', unit: 'min after the cascade' },
  // Carry
  horizons: {
    label: 'Horizons',
    unit: 'settlements',
    help: 'Settlements of the leg that settles least often, comma separated (1 = until its next settlement).',
  },
  minNetPct: {
    label: 'Min expected net carry',
    unit: '%',
    help: 'Funding over the horizon + entry + exit - four fees, percent of the position.',
  },
  maxBookChecks: { label: 'Order books checked per round', unit: 'pairs' },
  feeMode: {
    label: 'Fees',
    help: 'taker: four taker fees (account tier when fetched); maker: the maker fees below.',
  },
  makerFees: { label: 'Maker fees', help: 'Fractions: 0.0002 = 0.02 %. Published base-tier rates.' },
  maxPlausibleGapPct: {
    label: 'Max plausible price gap between legs',
    unit: '%',
    help: 'Larger gaps are treated as a mapping problem, never as a signal.',
  },
  // Activity anomalies
  windows: { label: 'Windows' },
  metrics: { label: 'Metrics', help: 'Volume, trades and range come from every received trade.' },
  minTimesNormal: {
    label: 'Min times normal',
    unit: '×',
    help: 'Against the same time of day on earlier days.',
  },
  minBaselineDays: {
    label: 'Days of history needed',
    unit: 'days',
    help: 'Days with data at this time of day before a metric is judged.',
  },
  timeOfDayMinutes: { label: 'Same time of day within', unit: '± min' },
  minMetrics: { label: 'Anomalous metrics per exchange' },
  requireFlowMetric: {
    label: 'Need a trade-flow metric',
    help: 'An exchange counts only with unusual volume, trade count or price range; an OI change alone is left to the Open Interest bot.',
  },
  minExchanges: { label: 'Exchanges needed at once' },
  minWindowVolumeUsd: { label: 'Min traded in the window', unit: '$' },
  firstMoverFactor: { label: '"Moved first" at', unit: '× normal per-minute volume' },
  // Crowd positioning
  minFunding24hPct: { label: 'Funding the same way, per 24h', unit: '%' },
  minOiRisePct: { label: 'Min OI rise', unit: '%' },
  oiWindowHours: { label: 'OI rise over', unit: 'h' },
  signalCrowded: { label: 'Signal crowded sides' },
  signalDivergence: { label: 'Signal top traders vs everyone' },
  divergenceZThreshold: { label: 'Gap z-score threshold' },
  minDivergencePct: { label: 'Min gap between top traders and all accounts', unit: 'pp' },
  maxDataAgeMinutes: { label: 'Max age of the ratios', unit: 'min' },
  // New listings
  trackHours: {
    label: 'Follow a new listing for',
    unit: 'h',
    help: 'The signal stays open and is updated with funding, OI and spreads.',
  },
  signalDelistings: { label: 'Signal delistings' },
  delistingsUniverseOnly: { label: 'Delistings of monitored instruments only' },
  delistingHours: { label: 'Delisting signal open for', unit: 'h' },
  highWhenTradedElsewhere: { label: 'High importance when the coin trades elsewhere' },
  maxPriceMatchPct: { label: 'Same ticker counts as the same coin within', unit: '%' },
  // Hyperliquid whales
  discoverTradeUsd: { label: 'Watch wallets of trades from', unit: '$' },
  discoverTwapWallets: { label: 'Watch TWAP wallets' },
  maxWallets: { label: 'Wallets watched at most' },
  pollIntervalSec: {
    label: 'One position request every',
    unit: 's',
    help: 'Each request weighs 2 of the 1,200 per minute Hyperliquid allows per IP (shared with the TWAP fill history and the collector).',
  },
  minPositionUsd: { label: 'Min position', unit: '$' },
  minChangeUsd: { label: 'Min open / increase / reduction', unit: '$' },
  liquidationDistancePct: { label: 'Near liquidation within', unit: '%' },
  signalOpens: { label: 'Signal opens and increases' },
  signalReductions: { label: 'Signal reductions and closes' },
  signalNearLiquidation: { label: 'Signal positions near liquidation' },
  // Lead-lag
  minMovePct: {
    label: "Min leader's move",
    unit: '%',
    help: 'The collector records moves from LEAD_LAG_MIN_MOVE_PCT within LEAD_LAG_WINDOW_SEC (env).',
  },
  maxLagShare: { label: 'Lagging below', unit: "× the leader's move" },
  minDepthUsd: { label: 'Min depth at the lagging venue', unit: '$' },
  maxFeedDelayMs: { label: 'Max feed delay (p95)', unit: 'ms' },
  signalLaggards: { label: 'Signal lagging venues' },
  statsHours: { label: 'Statistics over', unit: 'h' },
};

const GROUPS: { title: string; keys: string[] }[] = [
  {
    title: 'Notifications',
    keys: [
      'notifyTelegram',
      'notifyResolved',
      'highStrength',
      'highMinExchanges',
      'normalDelivery',
      'digestIntervalMinutes',
      'maxSignalsPerDay',
    ],
  },
  {
    title: 'Filters',
    keys: [
      'exchanges',
      'tiers',
      'includeAssets',
      'excludeAssets',
      'minTurnover24hUsd',
      'minOiUsd',
      'minTopOfBookUsd',
      'maxSpreadPct',
    ],
  },
  {
    title: 'Adaptive thresholds',
    keys: ['thresholdMode', 'zThreshold', 'baselineDays', 'minBaselineHours', 'absoluteWhileWarmingUp'],
  },
  {
    title: 'Signal lifecycle',
    keys: [
      'confirmSec',
      'resolveAfterSec',
      'resolveRatio',
      'cooldownScope',
      'cooldownMinutes',
      'minUpdateIntervalSec',
      'significantChangePct',
    ],
  },
];

const humanize = (k: string) => k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());

type Draft = Record<string, unknown>;

const setAt = (obj: Draft, path: string[], value: unknown): Draft => {
  const [head, ...rest] = path;
  if (head === undefined) return obj;
  return {
    ...obj,
    [head]: rest.length ? setAt((obj[head] as Draft | undefined) ?? {}, rest, value) : value,
  };
};

/** Number inputs keep what was typed ("0.", "") until saved; convert back before sending. */
function toNumbers(value: unknown, schema: Schema | undefined, path: string, errors: string[]): unknown {
  if (schema?.type === 'number' || schema?.type === 'integer') {
    if (typeof value === 'number') return value;
    const n = Number(String(value).trim());
    if (String(value).trim() === '' || !Number.isFinite(n)) errors.push(`${path}: enter a number`);
    return n;
  }
  if (schema?.type === 'object' && schema.properties && value && typeof value === 'object') {
    const out: Draft = {};
    for (const [k, v] of Object.entries(value as Draft))
      out[k] = toNumbers(v, schema.properties[k], path ? `${path}.${k}` : k, errors);
    return out;
  }
  return value;
}

function Field({
  name,
  path,
  schema,
  value,
  defaultValue,
  problems,
  onChange,
}: {
  name: string;
  path: string[];
  schema: Schema;
  value: unknown;
  defaultValue: unknown;
  problems: string[];
  onChange: (path: string[], v: unknown) => void;
}) {
  const meta = META[name] ?? { label: humanize(name) };
  const id = `set-${path.join('-')}`;
  const pathKey = path.join('.');
  const mine = problems.filter((p) => p.startsWith(`${pathKey}:`) || p.startsWith(`${pathKey}.`));
  const changed = JSON.stringify(value) !== JSON.stringify(defaultValue);
  const hint = (
    <>
      {meta.help && <span className="field-help">{meta.help}</span>}
      {changed && defaultValue !== undefined && typeof defaultValue !== 'object' && (
        <span className="field-help">default {String(defaultValue)}</span>
      )}
      {mine.map((p) => (
        <span key={p} className="field-error">
          {p.slice(p.indexOf(':') + 1).trim()}
        </span>
      ))}
    </>
  );

  if (schema.type === 'boolean')
    return (
      <div className={`field field-check ${changed ? 'field-changed' : ''}`}>
        <label htmlFor={id}>
          <input
            id={id}
            type="checkbox"
            checked={value === true}
            onChange={(e) => onChange(path, e.target.checked)}
          />
          {meta.label}
        </label>
        {hint}
      </div>
    );

  if (schema.type === 'array' && schema.items?.enum) {
    const selected = new Set(Array.isArray(value) ? (value as string[]) : []);
    return (
      <fieldset className={`field ${changed ? 'field-changed' : ''}`}>
        <legend>{meta.label}</legend>
        <div className="chips">
          {schema.items.enum.map((opt) => (
            <label key={opt} className={`chip ${selected.has(opt) ? 'chip-on' : ''}`}>
              <input
                type="checkbox"
                checked={selected.has(opt)}
                onChange={(e) => {
                  const next = new Set(selected);
                  if (e.target.checked) next.add(opt);
                  else next.delete(opt);
                  onChange(
                    path,
                    schema.items!.enum!.filter((o) => next.has(o)),
                  );
                }}
              />
              {isExchangeId(opt) ? EXCHANGE_NAMES[opt] : opt}
            </label>
          ))}
        </div>
        {hint}
      </fieldset>
    );
  }

  if (schema.type === 'array' && (schema.items?.type === 'integer' || schema.items?.type === 'number'))
    return (
      <div className={`field ${changed ? 'field-changed' : ''}`}>
        <label htmlFor={id}>{meta.label}</label>
        <input
          id={id}
          type="text"
          value={Array.isArray(value) ? (value as number[]).join(', ') : String(value ?? '')}
          onChange={(e) =>
            onChange(
              path,
              e.target.value
                .split(',')
                .map((x) => x.trim())
                .filter(Boolean)
                .map(Number),
            )
          }
          placeholder="e.g. 1, 3, 9"
        />
        {hint}
      </div>
    );

  if (schema.type === 'array')
    return (
      <div className={`field ${changed ? 'field-changed' : ''}`}>
        <label htmlFor={id}>{meta.label}</label>
        <input
          id={id}
          type="text"
          value={Array.isArray(value) ? (value as string[]).join(', ') : String(value ?? '')}
          onChange={(e) =>
            onChange(
              path,
              e.target.value
                .split(',')
                .map((s) => s.trim().toUpperCase())
                .filter(Boolean),
            )
          }
          placeholder="e.g. BTC, ETH"
        />
        {hint}
      </div>
    );

  if (schema.type === 'object' && schema.properties) {
    const obj = (value as Draft | undefined) ?? {};
    const def = (defaultValue as Draft | undefined) ?? {};
    return (
      <fieldset className="field field-group">
        <legend>{meta.label}</legend>
        {meta.help && <span className="field-help">{meta.help}</span>}
        <div className="field-grid">
          {Object.entries(schema.properties).map(([k, s]) =>
            s.type === 'object' ? (
              <fieldset key={k} className="field field-sub">
                <legend>{isExchangeId(k) ? EXCHANGE_NAMES[k] : k}</legend>
                {Object.entries(s.properties ?? {}).map(([k2, s2]) => (
                  <Field
                    key={k2}
                    name={k2}
                    path={[...path, k, k2]}
                    schema={s2}
                    value={(obj[k] as Draft | undefined)?.[k2]}
                    defaultValue={(def[k] as Draft | undefined)?.[k2]}
                    problems={problems}
                    onChange={onChange}
                  />
                ))}
              </fieldset>
            ) : (
              <Field
                key={k}
                name={isExchangeId(k) ? k : k}
                path={[...path, k]}
                schema={s}
                value={obj[k]}
                defaultValue={def[k]}
                problems={problems}
                onChange={onChange}
              />
            ),
          )}
        </div>
      </fieldset>
    );
  }

  // number / integer
  const label = META[name]?.label ?? (isExchangeId(name) ? EXCHANGE_NAMES[name] : humanize(name));
  return (
    <div className={`field ${changed ? 'field-changed' : ''}`}>
      <label htmlFor={id}>
        {label}
        {meta.unit && <span className="muted">, {meta.unit}</span>}
      </label>
      <input
        id={id}
        type="number"
        inputMode="decimal"
        value={typeof value === 'number' || typeof value === 'string' ? value : ''}
        min={schema.minimum ?? schema.exclusiveMinimum}
        max={schema.maximum}
        step={schema.type === 'integer' ? 1 : 'any'}
        onChange={(e) => onChange(path, e.target.value)}
      />
      {hint}
    </div>
  );
}

/**
 * Settings editor for one scanner. Saving validates on the server (the same zod schema the
 * engine uses) and the engine applies the change within about a second.
 */
export function SettingsForm({
  scanner,
  onUnauthorized,
}: {
  scanner: ScannerId;
  onUnauthorized: () => void;
}) {
  const [dto, setDto] = useState<ScannerSettingsDto | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const [enabled, setEnabled] = useState(true);
  const [problems, setProblems] = useState<string[]>([]);
  const [status, setStatus] = useState<{ tone: 'pos' | 'neg' | 'muted'; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.settings(scanner).then(
      (d) => {
        if (cancelled) return;
        setDto(d);
        setDraft(d.settings);
        setEnabled(d.enabled);
      },
      (err) => {
        if (err instanceof ApiError && err.status === 401) onUnauthorized();
        else if (!cancelled)
          setStatus({ tone: 'neg', text: `Could not load settings: ${(err as Error).message}` });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [scanner, onUnauthorized]);

  const schema = (dto?.schema ?? {}) as Schema;
  const props = schema.properties ?? {};
  const grouped = useMemo(() => {
    const used = new Set(GROUPS.flatMap((g) => g.keys));
    const detection = Object.keys(props).filter((k) => !used.has(k));
    // Notifications, Detection, Adaptive thresholds, Filters, Signal lifecycle; empty groups hidden.
    return [GROUPS[0]!, { title: 'Detection', keys: detection }, GROUPS[2]!, GROUPS[1]!, GROUPS[3]!]
      .map((g) => ({ ...g, keys: g.keys.filter((k) => k in props) }))
      .filter((g) => g.keys.length > 0);
  }, [props]);

  if (!dto)
    return (
      <div className="empty">
        {status ? <span className={status.tone}>{status.text}</span> : 'Loading settings…'}
      </div>
    );

  const dirty = enabled !== dto.enabled || JSON.stringify(draft) !== JSON.stringify(dto.settings);
  // Problems no field shows (e.g. on the root object) are listed under the form.
  const orphanProblems = problems.filter(
    (p) => !Object.keys(props).some((k) => p.startsWith(`${k}:`) || p.startsWith(`${k}.`)),
  );

  const save = async () => {
    const errors: string[] = [];
    const settings = toNumbers(draft, schema, '', errors) as Draft;
    setProblems(errors);
    if (errors.length) {
      setStatus({ tone: 'neg', text: 'Some values are not numbers.' });
      return;
    }
    setSaving(true);
    try {
      const saved = await api.saveSettings(scanner, { enabled, settings });
      setDto(saved);
      setDraft(saved.settings);
      setEnabled(saved.enabled);
      setProblems([]);
      setStatus({ tone: 'pos', text: 'Saved. The engine applies the change within about a second.' });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onUnauthorized();
      setProblems(err instanceof ApiError ? err.problems : []);
      setStatus({ tone: 'neg', text: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const onChange = (path: string[], v: unknown) => {
    setDraft((d) => setAt(d, path, v));
    setStatus(null);
  };

  return (
    <form
      className="settings"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="field field-check field-main">
        <label htmlFor="set-enabled">
          <input
            id="set-enabled"
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          Scanner enabled
        </label>
        <span className="field-help">
          A disabled scanner stops detecting; its open signals resolve after the usual delay.
        </span>
      </div>
      {grouped.map(
        (g) =>
          g.keys.length > 0 && (
            <section key={g.title} className="settings-group">
              <h3>{g.title}</h3>
              <div className="field-grid">
                {g.keys.map((k) => (
                  <Field
                    key={k}
                    name={k}
                    path={[k]}
                    schema={props[k]!}
                    value={draft[k]}
                    defaultValue={dto.defaults[k]}
                    problems={problems}
                    onChange={onChange}
                  />
                ))}
              </div>
            </section>
          ),
      )}
      {orphanProblems.length > 0 && (
        <ul className="field-error">
          {orphanProblems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <footer className="settings-foot">
        <span className="small muted">
          {dto.updatedAt ? `Last saved ${formatWhen(dto.updatedAt)}` : 'Using the defaults (never saved).'}
        </span>
        {status && <span className={`small ${status.tone}`}>{status.text}</span>}
        <button
          type="button"
          className="btn"
          onClick={() => {
            setDraft(dto.defaults);
            setStatus({ tone: 'muted', text: 'Defaults loaded into the form. Save to apply them.' });
          }}
        >
          Reset to defaults
        </button>
        <button
          type="button"
          className="btn"
          disabled={!dirty}
          onClick={() => {
            setDraft(dto.settings);
            setEnabled(dto.enabled);
            setProblems([]);
            setStatus(null);
          }}
        >
          Discard changes
        </button>
        <button type="submit" className="btn btn-primary" disabled={!dirty || saving}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </footer>
    </form>
  );
}
