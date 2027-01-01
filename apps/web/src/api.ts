import type {
  AlertsResponse,
  AssetDetailResponse,
  CreateAlertRequest,
  NotificationsResponse,
  PriceAlertDto,
  CandleInterval,
  CandlesResponse,
  ConnectionEventDto,
  ExchangeId,
  LeveragePreset,
  LiquidationHistoryRange,
  LeadLagStatsResponse,
  LiquidationHistoryResponse,
  LiquidationLevelsResponse,
  LiquidationModelRange,
  LiquidationOverviewResponse,
  LiveSignalsResponse,
  MediaAddResponse,
  MediaChannelsResponse,
  MediaFeedResponse,
  MarketKind,
  MarketOverviewResponse,
  MarketsResponse,
  PerpOverviewResponse,
  ScannerId,
  ScannerSettingsDto,
  ScannersResponse,
  SessionUser,
  SignalsResponse,
  SystemStatus,
  TerminalContextResponse,
  TerminalLiveResponse,
  TerminalScope,
  UniverseResponse,
  PerformanceDto,
  PerformanceGroupBy,
  SimLiveDto,
  SimOverviewDto,
  SimTradeDetailDto,
  SimTradesResponse,
  SimVariantDetailDto,
} from '@mip/core/types';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Field-level validation problems ("key.path: message"), when the server sent them. */
    readonly problems: string[] = [],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      credentials: 'same-origin',
      ...init,
      headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
    });
  } catch {
    throw new ApiError(0, 'network', 'API unreachable');
  }
  if (res.status === 204) return undefined as T;
  const body = (await res.json().catch(() => null)) as {
    error?: string;
    message?: string;
    problems?: string[];
  } | null;
  if (!res.ok)
    throw new ApiError(
      res.status,
      body?.error ?? 'http_error',
      body?.message ?? `HTTP ${res.status}`,
      body?.problems ?? [],
    );
  return body as T;
}

export const api = {
  me: () => request<SessionUser>('/api/auth/me'),
  login: (username: string, password: string) =>
    request<SessionUser>('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }),
  logout: () => request<void>('/api/auth/logout', { method: 'POST' }),
  status: () => request<SystemStatus>('/api/system/status'),
  events: () => request<ConnectionEventDto[]>('/api/system/events?limit=30'),
  markets: (exchange: ExchangeId) => request<MarketsResponse>(`/api/markets/${exchange}`),
  universe: () => request<UniverseResponse>('/api/universe'),
  overview: () => request<MarketOverviewResponse>('/api/overview'),
  perps: () => request<PerpOverviewResponse>('/api/overview/perps'),
  liquidations: () => request<LiquidationOverviewResponse>('/api/liquidations'),
  leadLag: (hours: number) => request<LeadLagStatsResponse>(`/api/lead-lag?hours=${hours}`),
  liquidationHistory: (range: LiquidationHistoryRange, asset: string | null) =>
    request<LiquidationHistoryResponse>(
      `/api/liquidations/history?range=${range}${asset ? `&asset=${encodeURIComponent(asset)}` : ''}`,
    ),
  /** Estimated liquidation levels and heatmap (a model, not exchange data). */
  liquidationLevels: (q: {
    asset: string;
    range: LiquidationModelRange;
    preset: LeveragePreset;
    exchanges: ExchangeId[] | null;
  }) => {
    const params = new URLSearchParams({ asset: q.asset, range: q.range, preset: q.preset });
    if (q.exchanges) params.set('exchanges', q.exchanges.join(','));
    return request<LiquidationLevelsResponse>(`/api/liquidations/levels?${params}`);
  },
  scanners: () => request<ScannersResponse>('/api/scanners'),
  /** Live tab: what is going on right now, for one entry delay. */
  simLive: (delay: number) => request<SimLiveDto>(`/api/sim/live?delay=${delay}`),
  simOverview: () => request<SimOverviewDto>('/api/sim/overview'),
  simVariant: (id: string, delay: number) =>
    request<SimVariantDetailDto>(`/api/sim/variants/${encodeURIComponent(id)}?delay=${delay}`),
  simSetEnabled: (id: string, enabled: boolean) =>
    request<{ id: string; enabled: boolean }>(`/api/sim/variants/${encodeURIComponent(id)}/enabled`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),
  simTrades: (q: { variant?: string; delay: number; limit: number }) =>
    request<SimTradesResponse>(
      `/api/sim/trades?delay=${q.delay}&limit=${q.limit}${q.variant ? `&variant=${encodeURIComponent(q.variant)}` : ''}`,
    ),
  simTrade: (id: string) => request<SimTradeDetailDto>(`/api/sim/trades/${encodeURIComponent(id)}`),
  liveSignals: () => request<LiveSignalsResponse>('/api/signals/live'),
  /** Resolved signals from PostgreSQL, newest first; `before` = firstSeenAt cursor of the last row. */
  signalHistory: (q: {
    scanner: ScannerId;
    exchange?: ExchangeId;
    asset?: string;
    before?: number;
    limit?: number;
  }) => {
    const params = new URLSearchParams({
      scanner: q.scanner,
      status: 'resolved',
      limit: String(q.limit ?? 50),
    });
    if (q.exchange) params.set('exchange', q.exchange);
    if (q.asset) params.set('asset', q.asset);
    if (q.before) params.set('before', String(q.before));
    return request<SignalsResponse>(`/api/signals?${params}`);
  },
  /** Outcome statistics of one scanner (Stage 7). Times are Unix ms. */
  performance: (q: {
    scanner: ScannerId;
    from: number;
    to: number;
    groupBy: PerformanceGroupBy;
    exchange?: ExchangeId;
    asset?: string;
  }) => {
    const params = new URLSearchParams({
      scanner: q.scanner,
      from: String(q.from),
      to: String(q.to),
      groupBy: q.groupBy,
    });
    if (q.exchange) params.set('exchange', q.exchange);
    if (q.asset) params.set('asset', q.asset);
    return request<PerformanceDto>(`/api/performance?${params}`);
  },
  /** Media page: sections, subcategories, channels and their latest posts. */
  mediaLayout: () => request<MediaChannelsResponse>('/api/media/channels'),
  /** One or more names, @names or t.me links in one string. */
  addMediaChannels: (usernames: string, categoryId: number) =>
    request<MediaAddResponse>('/api/media/channels', {
      method: 'POST',
      body: JSON.stringify({ usernames, categoryId }),
    }),
  moveMediaChannel: (id: number, to: { categoryId?: number; position?: number }) =>
    request<MediaChannelsResponse>(`/api/media/channels/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(to),
    }),
  removeMediaChannel: (id: number) =>
    request<MediaChannelsResponse>(`/api/media/channels/${id}`, { method: 'DELETE' }),
  mediaPosts: (id: number) => request<MediaFeedResponse>(`/api/media/channels/${id}/posts`),
  addMediaSection: (title: string) =>
    request<MediaChannelsResponse>('/api/media/sections', {
      method: 'POST',
      body: JSON.stringify({ title }),
    }),
  updateMediaSection: (id: number, change: { title?: string; position?: number }) =>
    request<MediaChannelsResponse>(`/api/media/sections/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(change),
    }),
  removeMediaSection: (id: number) =>
    request<MediaChannelsResponse>(`/api/media/sections/${id}`, { method: 'DELETE' }),
  addMediaCategory: (sectionId: number, title: string) =>
    request<MediaChannelsResponse>('/api/media/categories', {
      method: 'POST',
      body: JSON.stringify({ sectionId, title }),
    }),
  updateMediaCategory: (id: number, change: { title?: string; sectionId?: number; position?: number }) =>
    request<MediaChannelsResponse>(`/api/media/categories/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(change),
    }),
  removeMediaCategory: (id: number) =>
    request<MediaChannelsResponse>(`/api/media/categories/${id}`, { method: 'DELETE' }),
  settings: (id: ScannerId) => request<ScannerSettingsDto>(`/api/scanners/${id}/settings`),
  saveSettings: (id: ScannerId, body: { enabled?: boolean; settings?: Record<string, unknown> }) =>
    request<ScannerSettingsDto>(`/api/scanners/${id}/settings`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  asset: (code: string) => request<AssetDetailResponse>(`/api/assets/${encodeURIComponent(code)}`),
  terminal: (exchange: ExchangeId, symbol: string, interval: CandleInterval) =>
    request<TerminalLiveResponse>(
      `/api/terminal/${exchange}/${encodeURIComponent(symbol)}?interval=${interval}`,
    ),
  /** Candles opening before `before` (the newest page when omitted), oldest first. */
  candles: (
    exchange: ExchangeId,
    symbol: string,
    interval: CandleInterval,
    before?: number,
    market: MarketKind = 'perp',
  ) =>
    request<CandlesResponse>(
      `/api/terminal/${exchange}/${encodeURIComponent(symbol)}/candles?interval=${interval}${before ? `&before=${before}` : ''}${market === 'spot' ? '&market=spot' : ''}`,
    ),
  notifications: () => request<NotificationsResponse>('/api/notifications'),
  alerts: () => request<AlertsResponse>('/api/alerts'),
  createAlert: (body: CreateAlertRequest) =>
    request<PriceAlertDto>('/api/alerts', { method: 'POST', body: JSON.stringify(body) }),
  deleteAlert: (id: string) => request<void>(`/api/alerts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  terminalContext: (
    exchange: ExchangeId,
    symbol: string,
    interval: CandleInterval,
    scope: TerminalScope,
    from: number,
    to: number,
    origin: number,
  ) =>
    request<TerminalContextResponse>(
      `/api/terminal/${exchange}/${encodeURIComponent(symbol)}/context?interval=${interval}&scope=${scope}&from=${from}&to=${to}&origin=${origin}`,
    ),
};
