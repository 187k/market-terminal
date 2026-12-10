import {
  EXCHANGE_IDS,
  type ExchangeId,
  type InstrumentInfo,
  type MappingProblem,
  type UniverseAsset,
  type UniverseInfo,
} from '@mip/core';
import type { CoinMarket } from '@mip/connectors';

/** Latest price (quote currency per base unit) and 24 h turnover of one instrument. */
export interface Quote {
  price: number;
  turnover: number | null;
}

export const quoteKey = (exchange: ExchangeId, symbol: string) => `${exchange}:${symbol}`;

/**
 * Hand-maintained mapping data. CoinGecko symbols are not unique and exchanges sometimes keep
 * an old ticker after a rebrand, so assets are tied by CoinGecko id, never by ticker text alone.
 */
export const OVERRIDES = {
  /** CoinGecko id -> extra exchange asset codes that represent it. */
  aliases: {} as Record<string, string[]>,
  /** CoinGecko ids never included (in addition to the excluded categories). */
  excludedIds: [] as string[],
  /** Asset codes never included when ranking by volume (no CoinGecko categories available). */
  volumeExcludedAssets: [
    'USDT',
    'USDC',
    'USDE',
    'FDUSD',
    'DAI',
    'TUSD',
    'USD1',
    'PYUSD',
    'RLUSD',
    'USDS',
    'USDD',
    'FRAX',
    'BUSD',
    'XAUT',
    'PAXG',
    'WBTC',
    'WETH',
    'STETH',
    'WSTETH',
    'WEETH',
    'CBBTC',
  ],
};

export interface SelectOptions {
  size: number;
  instruments: InstrumentInfo[];
  quotes: Map<string, Quote>;
  /** Largest relative difference between an instrument's asset price and the reference price. */
  maxDeviation: number;
  /** Age of the CoinGecko prices; older data gets a wider tolerance (prices move). */
  referenceAgeMs?: number;
  now?: number;
}

/** CoinGecko prices older than this are only trusted to catch gross mismatches. */
export const FRESH_REFERENCE_MS = 60 * 60_000;
const STALE_REFERENCE_DEVIATION = 0.5;

interface Candidate {
  instrument: InstrumentInfo;
  quote: Quote;
  assetPrice: number;
}

function byAsset(instruments: InstrumentInfo[]): Map<string, InstrumentInfo[]> {
  const map = new Map<string, InstrumentInfo[]>();
  for (const i of instruments) {
    const code = i.asset.toUpperCase();
    map.set(code, [...(map.get(code) ?? []), i]);
  }
  return map;
}

/** One instrument per exchange: the most traded one if an exchange lists the asset twice. */
function onePerExchange(list: Candidate[]): Candidate[] {
  const best = new Map<ExchangeId, Candidate>();
  for (const c of list) {
    const cur = best.get(c.instrument.exchange);
    if (!cur || (c.quote.turnover ?? 0) > (cur.quote.turnover ?? 0)) best.set(c.instrument.exchange, c);
  }
  return [...best.values()].sort(
    (a, b) => EXCHANGE_IDS.indexOf(a.instrument.exchange) - EXCHANGE_IDS.indexOf(b.instrument.exchange),
  );
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

const pct = (x: number) => `${(x * 100).toFixed(1)} %`;

/**
 * Picks the N largest crypto assets by CoinGecko market cap that have at least one USDT
 * perpetual whose price matches (after the multiplier). Two checks, both must pass:
 *
 * 1. each instrument is within `maxDeviation` of the median across exchanges (catches one
 *    exchange listing a different asset under the same ticker, or a wrong multiplier);
 * 2. that median is within `maxDeviation` of CoinGecko's price, or within 50 % when the
 *    CoinGecko data is older than an hour (prices move; this still catches collisions, which
 *    are usually orders of magnitude apart).
 *
 * Failing instruments are reported, never included. USDT and USDC are taken as 1 USD here.
 */
export function selectByMarketCap(
  coins: CoinMarket[],
  excludedIds: ReadonlySet<string>,
  opts: SelectOptions,
): UniverseInfo {
  const index = byAsset(opts.instruments);
  const claimed = new Set<string>();
  const assets: UniverseAsset[] = [];
  const problems: MappingProblem[] = [];
  const excluded = new Set([...excludedIds, ...OVERRIDES.excludedIds]);
  const stale = (opts.referenceAgeMs ?? 0) > FRESH_REFERENCE_MS;
  const referenceTolerance = stale
    ? Math.max(STALE_REFERENCE_DEVIATION, opts.maxDeviation)
    : opts.maxDeviation;

  for (const coin of coins) {
    if (assets.length >= opts.size) break;
    if (excluded.has(coin.id) || !coin.current_price || !coin.market_cap) continue;
    const codes = [coin.symbol.toUpperCase(), ...(OVERRIDES.aliases[coin.id] ?? [])];
    const found = codes
      .flatMap((c) => index.get(c) ?? [])
      .filter((i) => !claimed.has(quoteKey(i.exchange, i.symbol)));
    const priced: Candidate[] = [];
    for (const instrument of found) {
      const quote = opts.quotes.get(quoteKey(instrument.exchange, instrument.symbol));
      if (!quote) {
        problems.push({
          exchange: instrument.exchange,
          symbol: instrument.symbol,
          assetId: coin.id,
          reason: 'no price to verify the mapping',
        });
        continue;
      }
      priced.push({ instrument, quote, assetPrice: quote.price / instrument.multiplier });
    }
    if (priced.length === 0) continue;
    const reference = coin.current_price;

    // Consensus among exchanges whose price is near CoinGecko's (so a majority of colliding
    // tickers cannot pull the median onto the wrong asset), then each instrument against it.
    const near = priced.filter((c) => Math.abs(c.assetPrice / reference - 1) <= referenceTolerance);
    const consensus = near.length > 0 ? median(near.map((c) => c.assetPrice)) : null;
    const accepted: Candidate[] = [];
    for (const c of priced) {
      const vsCoinGecko = Math.abs(c.assetPrice / reference - 1);
      const vsConsensus = consensus === null ? Infinity : Math.abs(c.assetPrice / consensus - 1);
      if (vsCoinGecko <= referenceTolerance && vsConsensus <= opts.maxDeviation) {
        accepted.push(c);
        continue;
      }
      problems.push({
        exchange: c.instrument.exchange,
        symbol: c.instrument.symbol,
        assetId: coin.id,
        reason:
          vsCoinGecko > referenceTolerance
            ? `price ${c.assetPrice.toPrecision(6)} vs CoinGecko ${coin.current_price} (${pct(vsCoinGecko)} apart): different asset or wrong multiplier`
            : `price ${c.assetPrice.toPrecision(6)} is ${pct(vsConsensus)} from the other exchanges (${consensus!.toPrecision(6)})`,
      });
    }
    if (accepted.length === 0) continue;
    const chosen = onePerExchange(accepted);
    for (const c of chosen) claimed.add(quoteKey(c.instrument.exchange, c.instrument.symbol));
    assets.push({
      id: coin.id,
      symbol: coin.symbol.toUpperCase(),
      name: coin.name,
      rank: assets.length + 1,
      marketCapRank: coin.market_cap_rank,
      marketCapUsd: coin.market_cap,
      priceUsd: coin.current_price,
      instruments: chosen.map((c) => ({ exchange: c.instrument.exchange, symbol: c.instrument.symbol })),
    });
  }

  const warnings: string[] = [];
  if (assets.length < opts.size)
    warnings.push(`only ${assets.length} of ${opts.size} assets could be matched to perpetuals`);
  if (stale)
    warnings.push(
      `CoinGecko prices are ${Math.round((opts.referenceAgeMs ?? 0) / 3_600_000)} h old: mappings were checked against the cross-exchange median, with CoinGecko only as a ±${pct(referenceTolerance)} sanity bound`,
    );
  return {
    source: 'coingecko',
    builtAt: opts.now ?? Date.now(),
    size: opts.size,
    assets,
    problems,
    warnings,
  };
}

/**
 * Fallback when CoinGecko is unavailable and nothing is cached: rank assets by their summed
 * 24 h perpetual turnover. Instruments whose asset price is far from the cross-exchange median
 * are rejected as probable ticker collisions. Market cap is unavailable in this mode.
 */
export function selectByVolume(opts: SelectOptions): UniverseInfo {
  const excludedAssets = new Set(OVERRIDES.volumeExcludedAssets);
  const problems: MappingProblem[] = [];
  const ranked: { code: string; turnover: number; reference: number; chosen: Candidate[] }[] = [];

  for (const [code, instruments] of byAsset(opts.instruments)) {
    if (excludedAssets.has(code)) continue;
    const candidates: Candidate[] = [];
    for (const instrument of instruments) {
      const quote = opts.quotes.get(quoteKey(instrument.exchange, instrument.symbol));
      if (quote) candidates.push({ instrument, quote, assetPrice: quote.price / instrument.multiplier });
    }
    if (candidates.length === 0) continue;
    const reference = median(candidates.map((c) => c.assetPrice));
    const accepted = candidates.filter((c) => {
      const deviation = Math.abs(c.assetPrice / reference - 1);
      if (deviation <= opts.maxDeviation) return true;
      problems.push({
        exchange: c.instrument.exchange,
        symbol: c.instrument.symbol,
        assetId: code,
        reason: `price ${c.assetPrice.toPrecision(6)} is ${pct(deviation)} from the cross-exchange median ${reference.toPrecision(6)}`,
      });
      return false;
    });
    const chosen = onePerExchange(accepted);
    const turnover = chosen.reduce((sum, c) => sum + (c.quote.turnover ?? 0), 0);
    if (chosen.length > 0) ranked.push({ code, turnover, reference, chosen });
  }

  ranked.sort((a, b) => b.turnover - a.turnover);
  const assets: UniverseAsset[] = ranked.slice(0, opts.size).map((r, i) => ({
    id: r.code,
    symbol: r.code,
    name: r.code,
    rank: i + 1,
    marketCapRank: null,
    marketCapUsd: null,
    priceUsd: r.reference,
    instruments: r.chosen.map((c) => ({ exchange: c.instrument.exchange, symbol: c.instrument.symbol })),
  }));
  return {
    source: 'volume',
    builtAt: opts.now ?? Date.now(),
    size: opts.size,
    assets,
    problems: problems.filter((p) => assets.some((a) => a.id === p.assetId)),
    warnings: [
      'ranked by 24 h perpetual turnover because CoinGecko data is unavailable; market cap is not shown',
    ],
  };
}

/**
 * Adds an exchange that joined after the universe was built (e.g. it was down at start-up),
 * matching its instruments to the existing assets with the same price check.
 */
export function extendUniverse(
  universe: UniverseInfo,
  exchange: ExchangeId,
  instruments: InstrumentInfo[],
  quotes: Map<string, Quote>,
  maxDeviation: number,
): UniverseInfo {
  const index = byAsset(instruments.filter((i) => i.exchange === exchange));
  const problems = universe.problems.filter((p) => p.exchange !== exchange);
  const assets = universe.assets.map((asset) => {
    const others = asset.instruments.filter((i) => i.exchange !== exchange);
    const codes = [asset.symbol, ...(OVERRIDES.aliases[asset.id] ?? [])];
    const accepted: Candidate[] = [];
    for (const instrument of codes.flatMap((c) => index.get(c) ?? [])) {
      const quote = quotes.get(quoteKey(exchange, instrument.symbol));
      if (!quote || !asset.priceUsd) continue;
      const assetPrice = quote.price / instrument.multiplier;
      const deviation = Math.abs(assetPrice / asset.priceUsd - 1);
      if (deviation > maxDeviation) {
        problems.push({
          exchange,
          symbol: instrument.symbol,
          assetId: asset.id,
          reason: `price ${assetPrice.toPrecision(6)} vs reference ${asset.priceUsd} (${pct(deviation)} apart)`,
        });
        continue;
      }
      accepted.push({ instrument, quote, assetPrice });
    }
    const chosen = onePerExchange(accepted).map((c) => ({ exchange, symbol: c.instrument.symbol }));
    const merged = [...others, ...chosen].sort(
      (a, b) => EXCHANGE_IDS.indexOf(a.exchange) - EXCHANGE_IDS.indexOf(b.exchange),
    );
    return { ...asset, instruments: merged };
  });
  return { ...universe, assets, problems };
}

export interface Tier2Options extends SelectOptions {
  /** Exchanges (after the price check) a tier-2 coin must be listed on. */
  minExchanges: number;
  /** CoinGecko coins, when known: give a coin its id and catch excluded categories. */
  coins?: readonly CoinMarket[];
  excludedIds?: ReadonlySet<string>;
}

/**
 * Adds tier 2 (Stage 7, Phase 4.1) to a tier-1 universe: the next `opts.size` coins by summed 24 h
 * perpetual turnover among instruments tier 1 did not claim. Each coin must be listed on at least
 * `minExchanges` exchanges whose prices agree within `maxDeviation` of their median (many tier-2
 * coins have no fresh CoinGecko price, so the exchanges vouch for each other). Where a CoinGecko
 * coin with the same ticker is priced near that median, the coin takes its id and market cap, and
 * an excluded category (stablecoins, tokenised assets) keeps it out. Stablecoins and wrapped
 * tokens of the volume ranking are never added.
 */
export function addTier2(base: UniverseInfo, opts: Tier2Options): UniverseInfo {
  const tier1 = base.assets.map((a) => ({ ...a, tier: '1' as const }));
  if (opts.size <= 0) return { ...base, tier2Size: 0, assets: tier1 };
  const claimed = new Set(
    base.assets.flatMap((a) => a.instruments.map((i) => quoteKey(i.exchange, i.symbol))),
  );
  const claimedIds = new Set(base.assets.map((a) => a.id));
  const claimedCodes = new Set(
    base.assets.flatMap((a) => [a.symbol, ...(OVERRIDES.aliases[a.id] ?? [])].map((c) => c.toUpperCase())),
  );
  const excludedCodes = new Set(OVERRIDES.volumeExcludedAssets);
  const excludedIds = new Set([...(opts.excludedIds ?? []), ...OVERRIDES.excludedIds]);
  const coinsBySymbol = new Map<string, CoinMarket[]>();
  for (const c of opts.coins ?? []) {
    const code = c.symbol.toUpperCase();
    coinsBySymbol.set(code, [...(coinsBySymbol.get(code) ?? []), c]);
  }

  const ranked: {
    asset: Omit<UniverseAsset, 'rank'>;
    turnover: number;
    problems: MappingProblem[];
  }[] = [];
  for (const [code, instruments] of byAsset(opts.instruments)) {
    if (claimedCodes.has(code) || excludedCodes.has(code)) continue;
    const candidates: Candidate[] = [];
    for (const instrument of instruments) {
      if (claimed.has(quoteKey(instrument.exchange, instrument.symbol))) continue;
      const quote = opts.quotes.get(quoteKey(instrument.exchange, instrument.symbol));
      if (quote) candidates.push({ instrument, quote, assetPrice: quote.price / instrument.multiplier });
    }
    if (candidates.length < opts.minExchanges) continue;
    const reference = median(candidates.map((c) => c.assetPrice));
    const problems: MappingProblem[] = [];
    const accepted = candidates.filter((c) => {
      const deviation = Math.abs(c.assetPrice / reference - 1);
      if (deviation <= opts.maxDeviation) return true;
      problems.push({
        exchange: c.instrument.exchange,
        symbol: c.instrument.symbol,
        assetId: code,
        reason: `price ${c.assetPrice.toPrecision(6)} is ${pct(deviation)} from the cross-exchange median ${reference.toPrecision(6)}`,
      });
      return false;
    });
    const chosen = onePerExchange(accepted);
    if (chosen.length < opts.minExchanges) continue;
    const consensus = median(chosen.map((c) => c.assetPrice));
    // The CoinGecko coin with this ticker whose price matches the exchanges (tickers are not unique).
    const coin =
      (coinsBySymbol.get(code) ?? [])
        .filter((c) => c.current_price && Math.abs(consensus / c.current_price - 1) <= opts.maxDeviation)
        .sort((a, b) => (b.market_cap ?? 0) - (a.market_cap ?? 0))[0] ?? null;
    if (coin && excludedIds.has(coin.id)) continue;
    const id = coin?.id ?? code;
    if (claimedIds.has(id)) continue;
    ranked.push({
      asset: {
        id,
        symbol: code,
        name: coin?.name ?? code,
        marketCapRank: coin?.market_cap_rank ?? null,
        marketCapUsd: coin?.market_cap ?? null,
        priceUsd: consensus,
        instruments: chosen.map((c) => ({ exchange: c.instrument.exchange, symbol: c.instrument.symbol })),
        tier: '2',
      },
      turnover: chosen.reduce((sum, c) => sum + (c.quote.turnover ?? 0), 0),
      problems: problems.map((p) => ({ ...p, assetId: id })),
    });
  }
  ranked.sort((a, b) => b.turnover - a.turnover);
  const picked = ranked.slice(0, opts.size);
  const warnings = [...base.warnings];
  if (picked.length < opts.size)
    warnings.push(
      `tier 2: only ${picked.length} of ${opts.size} coins are listed on ${opts.minExchanges}+ exchanges with agreeing prices`,
    );
  return {
    ...base,
    tier2Size: opts.size,
    assets: [...tier1, ...picked.map((r, i) => ({ ...r.asset, rank: tier1.length + i + 1 }))],
    problems: [...base.problems, ...picked.flatMap((r) => r.problems)],
    warnings,
  };
}

/**
 * New listings join the universe at once (Stage 7, Phase 4.2). A listing of a coin already in the
 * universe is added to it when its price is within `maxDeviation` of the coin's reference price
 * (the live cross-exchange price where the caller has one, else the build-time price); otherwise it
 * is reported as a mapping problem, never added. A coin new to the universe joins tier 2 with this
 * one instrument (a lone instrument cannot be mismatched against another venue; a second venue
 * listing it later must pass the price check against it). An exchange that already has the coin
 * keeps its instrument.
 */
export function addListings(
  universe: UniverseInfo,
  listings: readonly InstrumentInfo[],
  quotes: Map<string, Quote>,
  maxDeviation: number,
  reference: (asset: UniverseAsset) => number | null = (a) => a.priceUsd,
  /** Every known instrument (all exchanges): a coin new to the universe brings its other venues. */
  instruments: readonly InstrumentInfo[] = [],
): { universe: UniverseInfo; added: { exchange: ExchangeId; symbol: string }[] } {
  const assets = universe.assets.map((a) => ({ ...a, instruments: [...a.instruments] }));
  const problems = [...universe.problems];
  const added: { exchange: ExchangeId; symbol: string }[] = [];
  const taken = new Set(assets.flatMap((a) => a.instruments.map((i) => quoteKey(i.exchange, i.symbol))));
  for (const l of listings) {
    const key = quoteKey(l.exchange, l.symbol);
    if (taken.has(key)) continue;
    const quote = quotes.get(key);
    const code = l.asset.toUpperCase();
    const asset = assets.find(
      (a) => a.symbol === code || (OVERRIDES.aliases[a.id] ?? []).some((c) => c.toUpperCase() === code),
    );
    if (!quote) {
      problems.push({
        exchange: l.exchange,
        symbol: l.symbol,
        assetId: asset?.id ?? code,
        reason: 'new listing without a price yet',
      });
      continue;
    }
    const assetPrice = quote.price / l.multiplier;
    if (asset) {
      if (asset.instruments.some((i) => i.exchange === l.exchange)) continue;
      const ref = reference(asset);
      const deviation = ref ? Math.abs(assetPrice / ref - 1) : Infinity;
      if (deviation > maxDeviation) {
        problems.push({
          exchange: l.exchange,
          symbol: l.symbol,
          assetId: asset.id,
          reason: ref
            ? `new listing priced ${assetPrice.toPrecision(6)} vs ${ref.toPrecision(6)} on the other exchanges (${pct(deviation)} apart): not added`
            : 'new listing: no reference price to check it against',
        });
        continue;
      }
      asset.instruments.push({ exchange: l.exchange, symbol: l.symbol });
      asset.instruments.sort((a, b) => EXCHANGE_IDS.indexOf(a.exchange) - EXCHANGE_IDS.indexOf(b.exchange));
    } else {
      if (OVERRIDES.volumeExcludedAssets.includes(code)) continue;
      // The coin may already trade elsewhere below the tier-2 cut: those venues join with it when
      // their prices agree with the new listing's (it is the coin being announced).
      const others: Candidate[] = [];
      for (const i of instruments) {
        const k = quoteKey(i.exchange, i.symbol);
        if (i.exchange === l.exchange || i.asset.toUpperCase() !== code || taken.has(k)) continue;
        const q = quotes.get(k);
        if (!q) continue;
        const p = q.price / i.multiplier;
        if (Math.abs(p / assetPrice - 1) <= maxDeviation)
          others.push({ instrument: i, quote: q, assetPrice: p });
        else
          problems.push({
            exchange: i.exchange,
            symbol: i.symbol,
            assetId: code,
            reason: `price ${p.toPrecision(6)} vs ${assetPrice.toPrecision(6)} of the new ${l.exchange} listing (${pct(Math.abs(p / assetPrice - 1))} apart)`,
          });
      }
      const venues = [
        { exchange: l.exchange, symbol: l.symbol },
        ...onePerExchange(others).map((c) => ({
          exchange: c.instrument.exchange,
          symbol: c.instrument.symbol,
        })),
      ];
      venues.sort((a, b) => EXCHANGE_IDS.indexOf(a.exchange) - EXCHANGE_IDS.indexOf(b.exchange));
      assets.push({
        id: assets.some((a) => a.id === code) ? `${code}:${l.exchange}` : code,
        symbol: code,
        name: code,
        rank: assets.length + 1,
        marketCapRank: null,
        marketCapUsd: null,
        priceUsd: assetPrice,
        instruments: venues,
        tier: '2',
      });
      for (const v of venues) {
        taken.add(quoteKey(v.exchange, v.symbol));
        if (v.exchange !== l.exchange) added.push(v);
      }
    }
    taken.add(key);
    added.push({ exchange: l.exchange, symbol: l.symbol });
  }
  return { universe: { ...universe, assets, problems }, added };
}

/** Symbols of one exchange that belong to the universe. */
export function symbolsFor(universe: UniverseInfo, exchange: ExchangeId): string[] {
  return universe.assets.flatMap((a) =>
    a.instruments.filter((i) => i.exchange === exchange).map((i) => i.symbol),
  );
}
