import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
} from 'fastify';
import {
  isCandleInterval,
  isExchangeId,
  isLeveragePreset,
  isLiquidationHistoryRange,
  isLiquidationModelRange,
  isTerminalScope,
  PERFORMANCE_GROUPS,
  SIM_MAIN_DELAY_SEC,
  type AssetDetailResponse,
  type CandleInterval,
  type CandlesResponse,
  type ExchangeId,
  type HealthResponse,
  type LeadLagStatsResponse,
  type LiquidationHistoryResponse,
  type LiquidationLevelsResponse,
  type Logger,
  type PerformanceDto,
  type PerformanceGroupBy,
  type SignalsResponse,
  type NotificationsResponse,
  type TerminalContextResponse,
  type TerminalLiveResponse,
  type UniverseResponse,
} from '@mip/core';
import { isAssetCode, type AssetSource } from './assets.js';

const DAY_MS = 86_400_000;
import { registerAuth, requireAuth, type AuthConfig } from './auth.js';
import type { LeadLagSource } from './lead-lag.js';
import type { LiquidationSource } from './liquidations.js';
import type { MarketSource } from './markets.js';
import type { MediaResult, MediaSource } from './media.js';
import type { OverviewSource } from './overview.js';
import type { PerformanceSource } from './performance.js';
import { RealtimeHub, registerRealtime, type TopicResolver } from './realtime.js';
import { isScannerId, type ScannerSource } from './scanners.js';
import type { SessionStore } from './sessions.js';
import type { StatusSource } from './status.js';
import { HISTORY_PAGE, isInstrumentSymbol, type TerminalSource } from './terminal.js';
import { contextRangeProblem, type TerminalContextSource } from './terminal-context.js';
import type { AlertSource } from './alerts.js';
import { isVariantId, parseDelay, type SimSource } from './sim.js';

export interface ServerDeps {
  logger: Logger;
  auth: AuthConfig;
  cookieSecret: string;
  sessions: SessionStore;
  status: StatusSource;
  markets: MarketSource;
  scanners: ScannerSource;
  assets: AssetSource;
  terminal: TerminalSource;
  overview: OverviewSource;
  liquidations: LiquidationSource;
  performance: PerformanceSource;
  /** Stage 7, 4.4: lead-lag statistics; absent in tests that do not need it. */
  leadLag?: LeadLagSource;
  /** Media page (public Telegram channels); absent in tests that do not need it. */
  media?: MediaSource;
  /** Terminal chart markers and data panels; absent in tests that do not need it. */
  terminalContext?: TerminalContextSource;
  /** Price alerts and the notification feed; absent in tests that do not need them. */
  alerts?: AlertSource;
  notifications?: { notifications(): Promise<NotificationsResponse> };
  /** Demo trading (Stage 8); absent in tests that do not need it. */
  sim?: SimSource;
}

/** Realtime topics and how often each is re-read (the collector publishes once per second). */
export function topicResolver(
  deps: Pick<
    ServerDeps,
    | 'status'
    | 'markets'
    | 'scanners'
    | 'assets'
    | 'terminal'
    | 'overview'
    | 'liquidations'
    | 'media'
    | 'alerts'
    | 'notifications'
    | 'sim'
  >,
): TopicResolver {
  return (topic) => {
    if (topic.startsWith('terminal:')) {
      const [, exchange, symbol, interval, extra] = topic.split(':');
      if (extra !== undefined || !exchange || !symbol || !interval) return null;
      if (!isExchangeId(exchange) || !isInstrumentSymbol(symbol) || !isCandleInterval(interval)) return null;
      return { load: () => deps.terminal.live(exchange, symbol, interval), intervalMs: 1_000 };
    }
    if (topic === 'status') return { load: () => deps.status.systemStatus(), intervalMs: 1_000 };
    if (topic === 'scanners') return { load: () => deps.scanners.scanners(), intervalMs: 2_000 };
    if (topic === 'signals') return { load: () => deps.scanners.liveSignals(), intervalMs: 1_000 };
    if (topic === 'events') return { load: () => deps.status.connectionEvents(30), intervalMs: 5_000 };
    // CoinGecko figures change once per collector poll (minutes); unchanged payloads are not re-sent.
    if (topic === 'overview') return { load: () => deps.overview.overview(), intervalMs: 5_000 };
    // Funding and open interest move slowly; every 5 s is plenty for the home page.
    if (topic === 'perps') return { load: () => deps.overview.perps(), intervalMs: 5_000 };
    // Reported liquidations arrive in batches every ~2 s from the collector.
    if (topic === 'liquidations') return { load: () => deps.liquidations.overview(), intervalMs: 2_000 };
    // Signals open and alerts fire at most a few times a minute; every 2 s keeps toasts prompt.
    const notifications = deps.notifications;
    if (topic === 'notifications' && notifications)
      return { load: () => notifications.notifications(), intervalMs: 2_000 };
    const alerts = deps.alerts;
    if (topic === 'alerts' && alerts) return { load: () => alerts.list(), intervalMs: 2_000 };
    const sim = deps.sim;
    if (topic.startsWith('sim:') && sim) {
      const delay = parseDelay(topic.slice(4));
      // Entries and exits show up with the next read; the ledger itself is read only when it changed.
      return delay == null ? null : { load: () => sim.live(delay), intervalMs: 1_000 };
    }
    const [kind, arg] = topic.split(':', 2) as [string, string | undefined];
    if (kind === 'markets' && arg && isExchangeId(arg))
      return { load: () => deps.markets.markets(arg), intervalMs: 1_000 };
    if (kind === 'asset' && arg && isAssetCode(arg))
      return { load: () => deps.assets.asset(arg), intervalMs: 2_000 };
    // Posts are cached per channel (MEDIA_REFRESH_SECONDS); this only picks up a finished refresh.
    const media = deps.media;
    if (kind === 'media' && media && arg && /^\d{1,9}$/.test(arg)) {
      const id = Number(arg);
      return {
        load: async () => {
          const feed = await media.feed(id);
          if (!feed) throw new Error(`No Media channel with id ${id}`);
          return feed;
        },
        intervalMs: 5_000,
      };
    }
    return null;
  };
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: deps.logger as FastifyBaseLogger,
    // Per-request logs come from the onResponse hook below (debug level), not Fastify's defaults.
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: true,
    bodyLimit: 64 * 1024,
  });

  app.addHook('onResponse', async (request, reply) => {
    const entry = {
      method: request.method,
      url: request.url,
      status: reply.statusCode,
      ms: Math.round(reply.elapsedTime),
    };
    if (reply.statusCode >= 500) request.log.error(entry, 'request failed');
    else request.log.debug(entry, 'request');
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    if (status >= 500) request.log.error({ err: error }, 'unhandled error');
    return reply.code(status).send({
      error: status >= 500 ? 'internal_error' : 'bad_request',
      message: status >= 500 ? 'Internal server error.' : error.message,
    });
  });

  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send({ error: 'not_found', message: `No route for ${request.method} ${request.url}` }),
  );

  await app.register(cookie, { secret: deps.cookieSecret });
  // Small client messages only (subscribe / unsubscribe).
  await app.register(websocket, { options: { maxPayload: 4 * 1024 } });
  registerAuth(app, deps.auth, deps.sessions);

  const hub = new RealtimeHub(topicResolver(deps), deps.logger);
  app.addHook('onClose', async () => hub.close());
  registerRealtime(app, hub, deps.sessions, deps.logger);

  app.get('/api/health', async (_request, reply) => {
    const h = await deps.status.health();
    const ok = h.db && h.redis;
    const body: HealthResponse = { status: ok ? 'ok' : 'degraded', ...h };
    return reply.code(ok ? 200 : 503).send(body);
  });

  app.get('/api/system/status', { preHandler: requireAuth }, async () => deps.status.systemStatus());

  app.get<{ Querystring: { limit?: string } }>(
    '/api/system/events',
    { preHandler: requireAuth },
    async (request) => {
      const limit = Math.min(Math.max(Number(request.query.limit) || 50, 1), 500);
      return deps.status.connectionEvents(limit);
    },
  );

  app.get<{ Params: { exchange: string } }>(
    '/api/markets/:exchange',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { exchange } = request.params;
      if (!isExchangeId(exchange))
        return reply.code(400).send({ error: 'bad_request', message: `Unknown exchange: ${exchange}` });
      return deps.markets.markets(exchange);
    },
  );

  app.get('/api/universe', { preHandler: requireAuth }, async (): Promise<UniverseResponse> => ({
    universe: await deps.markets.universe(),
  }));

  app.get('/api/overview', { preHandler: requireAuth }, async () => deps.overview.overview());

  app.get('/api/overview/perps', { preHandler: requireAuth }, async () => deps.overview.perps());

  app.get('/api/liquidations', { preHandler: requireAuth }, async () => deps.liquidations.overview());

  app.get<{ Querystring: { hours?: string } }>(
    '/api/lead-lag',
    { preHandler: requireAuth },
    async (request, reply): Promise<LeadLagStatsResponse | void> => {
      if (!deps.leadLag)
        return reply.code(503).send({ error: 'unavailable', message: 'Lead-lag source not configured' });
      const raw = Number(request.query.hours ?? 24);
      if (!Number.isFinite(raw))
        return reply
          .code(400)
          .send({ error: 'bad_request', message: `Invalid hours: ${request.query.hours}` });
      return deps.leadLag.stats(Math.min(720, Math.max(1, Math.round(raw))));
    },
  );

  app.get<{ Querystring: { range?: string; asset?: string } }>(
    '/api/liquidations/history',
    { preHandler: requireAuth },
    async (request, reply): Promise<LiquidationHistoryResponse | void> => {
      const { range = '24h', asset } = request.query;
      if (!isLiquidationHistoryRange(range))
        return reply.code(400).send({ error: 'bad_request', message: `Unknown range: ${range}` });
      if (asset !== undefined && !isAssetCode(asset))
        return reply.code(400).send({ error: 'bad_request', message: `Invalid asset code: ${asset}` });
      return deps.liquidations.history(range, asset ?? null);
    },
  );

  app.get<{ Querystring: { asset?: string; range?: string; preset?: string; exchanges?: string } }>(
    '/api/liquidations/levels',
    { preHandler: requireAuth },
    async (request, reply): Promise<LiquidationLevelsResponse | void> => {
      const { asset, range = '24h', preset = 'mixed', exchanges } = request.query;
      const problems: string[] = [];
      if (!asset || !isAssetCode(asset)) problems.push(`Invalid asset code: ${asset ?? '(missing)'}`);
      if (!isLiquidationModelRange(range)) problems.push(`Unknown range: ${range}`);
      if (!isLeveragePreset(preset)) problems.push(`Unknown leverage preset: ${preset}`);
      const list = exchanges ? exchanges.split(',').filter((e) => e.length > 0) : null;
      const unknown = list?.filter((e) => !isExchangeId(e)) ?? [];
      if (unknown.length > 0) problems.push(`Unknown exchange: ${unknown.join(', ')}`);
      if (list && list.length === 0) problems.push('exchanges must name at least one exchange');
      if (problems.length > 0)
        return reply.code(400).send({ error: 'bad_request', message: problems[0], problems });
      const res = await deps.liquidations.levels({
        asset: asset!,
        range: range as LiquidationLevelsResponse['range'],
        preset: preset as LiquidationLevelsResponse['preset'],
        exchanges: list ? ([...new Set(list)].sort() as ExchangeId[]) : null,
      });
      if (!res)
        return reply.code(404).send({ error: 'not_found', message: `${asset} is not a monitored coin` });
      return res;
    },
  );

  registerMediaRoutes(app, deps.media);

  app.get('/api/scanners', { preHandler: requireAuth }, async () => deps.scanners.scanners());

  app.get('/api/signals/live', { preHandler: requireAuth }, async () => deps.scanners.liveSignals());

  app.get<{
    Querystring: {
      scanner?: string;
      status?: string;
      asset?: string;
      exchange?: string;
      limit?: string;
      before?: string;
    };
  }>('/api/signals', { preHandler: requireAuth }, async (request, reply): Promise<SignalsResponse | void> => {
    const { scanner, status, asset, exchange, limit, before } = request.query;
    if (scanner !== undefined && !isScannerId(scanner))
      return reply.code(400).send({ error: 'bad_request', message: `Unknown scanner: ${scanner}` });
    if (status !== undefined && status !== 'active' && status !== 'resolved')
      return reply.code(400).send({ error: 'bad_request', message: 'status must be active or resolved' });
    if (asset !== undefined && !isAssetCode(asset))
      return reply.code(400).send({ error: 'bad_request', message: `Invalid asset code: ${asset}` });
    if (exchange !== undefined && !isExchangeId(exchange))
      return reply.code(400).send({ error: 'bad_request', message: `Unknown exchange: ${exchange}` });
    const signals = await deps.scanners.signals({
      ...(scanner ? { scanner } : {}),
      ...(status ? { status } : {}),
      ...(asset ? { asset } : {}),
      ...(exchange ? { exchange: exchange as ExchangeId } : {}),
      limit: Math.min(Math.max(Number(limit) || 50, 1), 500),
      ...(Number(before) > 0 ? { before: Number(before) } : {}),
    });
    return { signals };
  });

  app.get<{
    Querystring: {
      scanner?: string;
      from?: string;
      to?: string;
      groupBy?: string;
      exchange?: string;
      asset?: string;
    };
  }>(
    '/api/performance',
    { preHandler: requireAuth },
    async (request, reply): Promise<PerformanceDto | void> => {
      const { scanner, from, to, groupBy, exchange, asset } = request.query;
      if (scanner === undefined || !isScannerId(scanner))
        return reply
          .code(400)
          .send({ error: 'bad_request', message: `Unknown scanner: ${scanner ?? '(none)'}` });
      const by = groupBy ?? 'none';
      if (!(PERFORMANCE_GROUPS as readonly string[]).includes(by))
        return reply
          .code(400)
          .send({ error: 'bad_request', message: `groupBy must be one of ${PERFORMANCE_GROUPS.join(', ')}` });
      if (asset !== undefined && !isAssetCode(asset))
        return reply.code(400).send({ error: 'bad_request', message: `Invalid asset code: ${asset}` });
      if (exchange !== undefined && !isExchangeId(exchange))
        return reply.code(400).send({ error: 'bad_request', message: `Unknown exchange: ${exchange}` });
      const now = Date.now();
      const end = Number(to) > 0 ? Math.min(Number(to), now) : now;
      // At most 90 days per request; 7 days by default.
      const start = Math.max(Number(from) > 0 ? Number(from) : end - 7 * DAY_MS, end - 90 * DAY_MS);
      if (start >= end)
        return reply.code(400).send({ error: 'bad_request', message: 'from must be before to' });
      return deps.performance.performance({
        scanner,
        from: start,
        to: end,
        groupBy: by as PerformanceGroupBy,
        ...(exchange ? { exchange } : {}),
        ...(asset ? { asset } : {}),
      });
    },
  );

  app.get<{ Params: { asset: string } }>(
    '/api/assets/:asset',
    { preHandler: requireAuth },
    async (request, reply): Promise<AssetDetailResponse | void> => {
      const { asset } = request.params;
      if (!isAssetCode(asset))
        return reply.code(400).send({ error: 'bad_request', message: `Invalid asset code: ${asset}` });
      return deps.assets.asset(asset);
    },
  );

  app.get<{ Params: { exchange: string; symbol: string }; Querystring: { interval?: string } }>(
    '/api/terminal/:exchange/:symbol',
    { preHandler: requireAuth },
    async (request, reply): Promise<TerminalLiveResponse | void> => {
      const { exchange, symbol } = request.params;
      const interval = request.query.interval ?? '5m';
      const problem = terminalParamProblem(exchange, symbol, interval);
      if (problem) return reply.code(400).send({ error: 'bad_request', message: problem });
      return deps.terminal.live(exchange as ExchangeId, symbol, interval as CandleInterval);
    },
  );

  app.get<{
    Params: { exchange: string; symbol: string };
    Querystring: { interval?: string; limit?: string; before?: string; market?: string };
  }>(
    '/api/terminal/:exchange/:symbol/candles',
    { preHandler: requireAuth },
    async (request, reply): Promise<CandlesResponse | void> => {
      const { exchange, symbol } = request.params;
      const { interval = '5m', limit, before, market = 'perp' } = request.query;
      const problem =
        terminalParamProblem(exchange, symbol, interval) ??
        (market === 'perp' || market === 'spot' ? null : `Unknown market: ${market}`);
      if (problem) return reply.code(400).send({ error: 'bad_request', message: problem });
      try {
        const res = await deps.terminal.candles(exchange as ExchangeId, symbol, interval as CandleInterval, {
          limit: Math.min(Math.max(Number(limit) || HISTORY_PAGE, 1), HISTORY_PAGE),
          ...(Number(before) > 0 ? { before: Number(before) } : {}),
          ...(market === 'spot' ? { market } : {}),
        });
        if (!res)
          return reply
            .code(404)
            .send({ error: 'not_found', message: `${symbol} is not tracked on ${exchange}` });
        return res;
      } catch (err) {
        request.log.warn({ err: (err as Error).message, exchange, symbol }, 'candle request failed');
        return reply.code(502).send({ error: 'upstream_error', message: (err as Error).message });
      }
    },
  );

  app.get<{
    Params: { exchange: string; symbol: string };
    Querystring: { interval?: string; from?: string; to?: string; origin?: string; scope?: string };
  }>(
    '/api/terminal/:exchange/:symbol/context',
    { preHandler: requireAuth },
    async (request, reply): Promise<TerminalContextResponse | void> => {
      const { exchange, symbol } = request.params;
      const { interval = '5m', scope = 'exchange' } = request.query;
      const problem = terminalParamProblem(exchange, symbol, interval);
      if (problem) return reply.code(400).send({ error: 'bad_request', message: problem });
      if (!isTerminalScope(scope))
        return reply.code(400).send({ error: 'bad_request', message: `Unknown scope: ${scope}` });
      const [from, to, origin] = [request.query.from, request.query.to, request.query.origin].map(Number) as [
        number,
        number,
        number,
      ];
      const rangeProblem = contextRangeProblem(interval as CandleInterval, from, to, origin);
      if (rangeProblem) return reply.code(400).send({ error: 'bad_request', message: rangeProblem });
      if (!deps.terminalContext)
        return reply.code(503).send({ error: 'unavailable', message: 'Chart context not configured' });
      const res = await deps.terminalContext.context({
        exchange: exchange as ExchangeId,
        symbol,
        interval: interval as CandleInterval,
        scope,
        from,
        to,
        origin,
      });
      if (!res)
        return reply
          .code(404)
          .send({ error: 'not_found', message: `${symbol} is not tracked on ${exchange}` });
      return res;
    },
  );

  app.get('/api/notifications', { preHandler: requireAuth }, async (_request, reply) => {
    if (!deps.notifications)
      return reply.code(503).send({ error: 'unavailable', message: 'Notifications not configured' });
    return deps.notifications.notifications();
  });

  app.get('/api/alerts', { preHandler: requireAuth }, async (_request, reply) => {
    if (!deps.alerts) return reply.code(503).send({ error: 'unavailable', message: 'Alerts not configured' });
    return deps.alerts.list();
  });

  app.post('/api/alerts', { preHandler: requireAuth }, async (request, reply) => {
    if (!deps.alerts) return reply.code(503).send({ error: 'unavailable', message: 'Alerts not configured' });
    const r = await deps.alerts.create(request.body);
    if (!r.ok)
      return reply.code(r.status).send({
        error: r.status === 404 ? 'not_found' : r.status === 409 ? 'conflict' : 'bad_request',
        message: r.message,
      });
    return reply.code(201).send(r.value);
  });

  app.delete<{ Params: { id: string } }>(
    '/api/alerts/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      if (!deps.alerts)
        return reply.code(503).send({ error: 'unavailable', message: 'Alerts not configured' });
      if (!(await deps.alerts.remove(request.params.id)))
        return reply.code(404).send({ error: 'not_found', message: `No alert with id ${request.params.id}` });
      return reply.code(204).send();
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/scanners/:id/settings',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id } = request.params;
      if (!isScannerId(id))
        return reply.code(404).send({ error: 'not_found', message: `Unknown scanner: ${id}` });
      return deps.scanners.getSettings(id);
    },
  );

  app.put<{ Params: { id: string }; Body: { enabled?: unknown; settings?: unknown } }>(
    '/api/scanners/:id/settings',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id } = request.params;
      if (!isScannerId(id))
        return reply.code(404).send({ error: 'not_found', message: `Unknown scanner: ${id}` });
      const result = await deps.scanners.putSettings(id, request.body ?? {});
      if (!result.ok)
        return reply.code(400).send({
          error: 'invalid_settings',
          message: 'Some settings are invalid.',
          problems: result.problems,
        });
      return result.value;
    },
  );

  registerSimRoutes(app, deps.sim);

  return app;
}

/** Demo page: virtual accounts, their trades and statistics, and start / stop of a variant. */
function registerSimRoutes(app: FastifyInstance, sim: SimSource | undefined): void {
  const opts = { preHandler: requireAuth };
  const bad = (reply: FastifyReply, message: string) =>
    reply.code(400).send({ error: 'bad_request', message });
  const missing = (reply: FastifyReply, message: string) =>
    reply.code(404).send({ error: 'not_found', message });
  const none = (reply: FastifyReply) =>
    reply.code(503).send({ error: 'unavailable', message: 'Demo trading is not configured' });

  app.get('/api/sim/overview', opts, async (_request, reply) => (sim ? sim.overview() : none(reply)));

  app.get<{ Querystring: { delay?: string } }>('/api/sim/live', opts, async (request, reply) => {
    if (!sim) return none(reply);
    const delay = parseDelay(request.query.delay);
    return delay === null ? bad(reply, 'delay must be 0, 30 or 300') : sim.live(delay ?? SIM_MAIN_DELAY_SEC);
  });

  app.get<{ Params: { id: string }; Querystring: { delay?: string } }>(
    '/api/sim/variants/:id',
    opts,
    async (request, reply) => {
      if (!sim) return none(reply);
      const delay = parseDelay(request.query.delay);
      if (delay === null) return bad(reply, 'delay must be 0, 30 or 300');
      const { id } = request.params;
      return (
        (isVariantId(id) ? await sim.variant(id, delay ?? SIM_MAIN_DELAY_SEC) : null) ??
        missing(reply, `Unknown variant: ${id}`)
      );
    },
  );

  app.put<{ Params: { id: string }; Body: { enabled?: unknown } | null }>(
    '/api/sim/variants/:id/enabled',
    opts,
    async (request, reply) => {
      if (!sim) return none(reply);
      const enabled = request.body?.enabled;
      if (typeof enabled !== 'boolean') return bad(reply, 'enabled must be true or false');
      const { id } = request.params;
      if (!isVariantId(id) || !(await sim.setEnabled(id, enabled)))
        return missing(reply, `Unknown variant: ${id}`);
      return { id, enabled };
    },
  );

  app.get<{
    Querystring: { variant?: string; delay?: string; status?: string; limit?: string; before?: string };
  }>('/api/sim/trades', opts, async (request, reply) => {
    if (!sim) return none(reply);
    const { variant, status, before } = request.query;
    const delaySec = parseDelay(request.query.delay);
    if (delaySec === null) return bad(reply, 'delay must be 0, 30 or 300');
    if (variant !== undefined && !isVariantId(variant)) return bad(reply, `Unknown variant: ${variant}`);
    if (status !== undefined && status !== 'open' && status !== 'closed' && status !== 'failed')
      return bad(reply, 'status must be open, closed or failed');
    if (before !== undefined && !/^\d{1,18}$/.test(before)) return bad(reply, 'before must be a trade id');
    return sim.trades({
      limit: Math.min(Math.max(Number(request.query.limit) || 50, 1), 200),
      ...(variant ? { variant } : {}),
      ...(delaySec !== undefined ? { delaySec } : {}),
      ...(status ? { status } : {}),
      ...(before ? { before } : {}),
    });
  });

  app.get<{ Params: { id: string } }>('/api/sim/trades/:id', opts, async (request, reply) => {
    if (!sim) return none(reply);
    const { id } = request.params;
    if (!/^\d{1,18}$/.test(id)) return bad(reply, `Invalid trade id: ${id}`);
    return (await sim.trade(id)) ?? missing(reply, `Unknown trade: ${id}`);
  });
}

/** Media page: sections, subcategories and channels (edited on the page) and each channel's posts. */
function registerMediaRoutes(app: FastifyInstance, media: MediaSource | undefined): void {
  type Body = Record<string, unknown>;
  type Reply = FastifyReply;
  const isId = (id: string) => /^\d{1,9}$/.test(id);
  const ERROR_CODES = { 400: 'bad_request', 404: 'not_found', 409: 'conflict', 502: 'upstream_error' };
  const send = <T>(reply: Reply, r: MediaResult<T>, okStatus = 200) =>
    r.ok
      ? reply.code(okStatus).send(r.value)
      : reply.code(r.status).send({ error: ERROR_CODES[r.status], message: r.message });
  /** Runs `fn` with the source and a validated numeric `:id` (when the route has one). */
  const handle =
    (fn: (m: MediaSource, id: number, body: Body, reply: Reply) => Promise<unknown>) =>
    async (request: { params: unknown; body: unknown }, reply: Reply) => {
      if (!media)
        return reply.code(503).send({ error: 'unavailable', message: 'Media source not configured' });
      const raw = (request.params as { id?: string }).id;
      if (raw !== undefined && !isId(raw))
        return reply.code(400).send({ error: 'bad_request', message: `Invalid id: ${raw}` });
      const body = request.body && typeof request.body === 'object' ? (request.body as Body) : {};
      return fn(media, Number(raw ?? 0), body, reply);
    };
  const opts = { preHandler: requireAuth };

  app.get(
    '/api/media/channels',
    opts,
    handle((m) => m.layout()),
  );
  app.post(
    '/api/media/channels',
    opts,
    handle(async (m, _id, b, reply) =>
      send(reply, await m.addChannels({ usernames: b.usernames, categoryId: b.categoryId })),
    ),
  );
  app.patch(
    '/api/media/channels/:id',
    opts,
    handle(async (m, id, b, reply) =>
      send(reply, await m.moveChannel(id, { categoryId: b.categoryId, position: b.position })),
    ),
  );
  app.delete(
    '/api/media/channels/:id',
    opts,
    handle(async (m, id, _b, reply) => send(reply, await m.removeChannel(id))),
  );
  app.get(
    '/api/media/channels/:id/posts',
    opts,
    handle(async (m, id, _b, reply) => {
      const feed = await m.feed(id);
      if (!feed) return reply.code(404).send({ error: 'not_found', message: `No channel with id ${id}` });
      return feed;
    }),
  );

  app.post(
    '/api/media/sections',
    opts,
    handle(async (m, _id, b, reply) => send(reply, await m.addSection({ title: b.title }), 201)),
  );
  app.patch(
    '/api/media/sections/:id',
    opts,
    handle(async (m, id, b, reply) =>
      send(reply, await m.updateSection(id, { title: b.title, position: b.position })),
    ),
  );
  app.delete(
    '/api/media/sections/:id',
    opts,
    handle(async (m, id, _b, reply) => send(reply, await m.removeSection(id))),
  );

  app.post(
    '/api/media/categories',
    opts,
    handle(async (m, _id, b, reply) =>
      send(reply, await m.addCategory({ sectionId: b.sectionId, title: b.title }), 201),
    ),
  );
  app.patch(
    '/api/media/categories/:id',
    opts,
    handle(async (m, id, b, reply) =>
      send(
        reply,
        await m.updateCategory(id, { title: b.title, sectionId: b.sectionId, position: b.position }),
      ),
    ),
  );
  app.delete(
    '/api/media/categories/:id',
    opts,
    handle(async (m, id, _b, reply) => send(reply, await m.removeCategory(id))),
  );
}

/** Validates terminal route parameters; returns a message for a 400, or null. */
function terminalParamProblem(exchange: string, symbol: string, interval: string): string | null {
  if (!isExchangeId(exchange)) return `Unknown exchange: ${exchange}`;
  if (!isInstrumentSymbol(symbol)) return `Invalid symbol: ${symbol}`;
  if (!isCandleInterval(interval)) return `Unknown interval: ${interval}`;
  return null;
}
