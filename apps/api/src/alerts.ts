import { alertConditionFor, priceAlertHit } from '@mip/analytics';
import {
  readInstruments,
  readMarketSnapshots,
  withReaderFreshness,
  type Redis,
  type StoredInstruments,
} from '@mip/bus';
import {
  ALERT_NOTE_MAX,
  isExchangeId,
  isPriceAlertCondition,
  MAX_ACTIVE_ALERTS,
  type AlertsResponse,
  type ExchangeId,
  type InstrumentInfo,
  type Logger,
  type NotificationItem,
  type NotificationsResponse,
  type PriceAlertCondition,
  type PriceAlertDto,
  type PriceAlertStatus,
  type ScannerId,
  type SignalImportance,
  type TelegramState,
} from '@mip/core';
import type { PrismaClient } from '@mip/db';
import { isInstrumentSymbol } from './terminal.js';

/**
 * Price alerts (set in the terminal) and the notification feed. The API checks active alerts
 * every second against the collector's live last price; a stale or missing price never fires
 * one. Nothing is traded: an alert is a reminder shown in the dashboard.
 */

const HOUR = 3_600_000;
/** Active alerts are re-read this often (and at once after a change made through this API). */
const ACTIVE_RELOAD_MS = 10_000;
const INSTRUMENTS_CACHE_MS = 10_000;
export const NOTIFICATION_WINDOW_HOURS = 24;
export const NOTIFICATION_LIMIT = 100;

export type NewAlert = Omit<PriceAlertDto, 'id' | 'status' | 'triggeredAt' | 'triggerPrice'>;

/** Storage of alerts, so the logic can be tested without Postgres. */
export interface AlertStore {
  /** Active alerts and those triggered at or after `since`, newest first. */
  list(since: number): Promise<PriceAlertDto[]>;
  active(): Promise<PriceAlertDto[]>;
  countActive(): Promise<number>;
  create(a: NewAlert): Promise<PriceAlertDto>;
  remove(id: string): Promise<boolean>;
  /** Marks an active alert triggered; false if it was not active any more. */
  trigger(id: string, at: number, price: number): Promise<boolean>;
  triggered(since: number, limit: number): Promise<PriceAlertDto[]>;
  /** Deletes triggered alerts older than `before`; returns how many. */
  purge(before: number): Promise<number>;
}

export type AlertResult<T> = { ok: true; value: T } | { ok: false; status: 400 | 404 | 409; message: string };

export interface AlertSource {
  list(): Promise<AlertsResponse>;
  create(body: unknown): Promise<AlertResult<PriceAlertDto>>;
  remove(id: string): Promise<boolean>;
  /** Evaluates the active alerts once; returns the ones that fired. */
  check(): Promise<PriceAlertDto[]>;
}

export interface AlertDeps {
  store: AlertStore;
  instrument(exchange: ExchangeId, symbol: string): Promise<InstrumentInfo | null>;
  /** Fresh last prices of the given exchanges' instruments ("exchange:symbol" → price). */
  lastPrices(exchanges: ExchangeId[]): Promise<Map<string, number>>;
  now?: () => number;
}

const key = (exchange: string, symbol: string) => `${exchange}:${symbol}`;
const fail = (status: 400 | 404 | 409, message: string) => ({ ok: false as const, status, message });

export function createAlertSource(deps: AlertDeps): AlertSource {
  const now = deps.now ?? Date.now;
  let active: { at: number; list: PriceAlertDto[] } | null = null;
  const activeAlerts = async (t: number) => {
    if (!active || t - active.at >= ACTIVE_RELOAD_MS) active = { at: t, list: await deps.store.active() };
    return active.list;
  };

  return {
    async list() {
      const t = now();
      return {
        alerts: await deps.store.list(t - NOTIFICATION_WINDOW_HOURS * HOUR),
        limit: MAX_ACTIVE_ALERTS,
        ts: t,
      };
    },

    async create(body) {
      const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      const { exchange, symbol, condition } = b;
      const price = Number(b.price);
      if (typeof exchange !== 'string' || !isExchangeId(exchange)) return fail(400, 'Unknown exchange');
      if (typeof symbol !== 'string' || !isInstrumentSymbol(symbol)) return fail(400, 'Invalid symbol');
      if (!(price > 0) || !Number.isFinite(price)) return fail(400, 'price must be a positive number');
      if (condition !== undefined && !isPriceAlertCondition(condition))
        return fail(400, 'condition must be above or below');
      const note = typeof b.note === 'string' ? b.note.trim().slice(0, ALERT_NOTE_MAX) : '';
      const inst = await deps.instrument(exchange, symbol);
      if (!inst) return fail(404, `${symbol} is not tracked on ${exchange}`);
      if ((await deps.store.countActive()) >= MAX_ACTIVE_ALERTS)
        return fail(409, `At most ${MAX_ACTIVE_ALERTS} active alerts; delete some first`);
      const last = (await deps.lastPrices([exchange])).get(key(exchange, symbol)) ?? null;
      const side: PriceAlertCondition | null = condition ?? alertConditionFor(price, last);
      if (!side)
        return fail(
          400,
          last === null
            ? 'No fresh last price to compare with: choose above or below'
            : 'The level equals the current price: choose above or below',
        );
      const created = await deps.store.create({
        exchange,
        symbol,
        asset: inst.asset,
        condition: side,
        price,
        note: note || null,
        createdAt: now(),
        createdLast: last,
      });
      active = null;
      return { ok: true, value: created };
    },

    async remove(id) {
      if (!/^\d{1,19}$/.test(id)) return false;
      const removed = await deps.store.remove(id);
      active = null;
      return removed;
    },

    async check() {
      const t = now();
      const list = await activeAlerts(t);
      if (!list.length) return [];
      const prices = await deps.lastPrices([...new Set(list.map((a) => a.exchange))]);
      const fired: PriceAlertDto[] = [];
      for (const a of list) {
        const last = prices.get(key(a.exchange, a.symbol));
        if (last === undefined || !priceAlertHit(a.condition, a.price, last)) continue;
        if (await deps.store.trigger(a.id, t, last))
          fired.push({ ...a, status: 'triggered', triggeredAt: t, triggerPrice: last });
      }
      if (fired.length) {
        const ids = new Set(fired.map((f) => f.id));
        active = { at: active?.at ?? t, list: list.filter((a) => !ids.has(a.id)) };
      }
      return fired;
    },
  };
}

/** Checks alerts every `everyMs` and purges old triggered ones hourly; returns a stop function. */
export function startAlertWatcher(
  source: AlertSource,
  store: AlertStore,
  retentionDays: number,
  logger: Logger,
  everyMs = 1_000,
): () => void {
  let running = false;
  let failing = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const fired = await source.check();
      for (const a of fired)
        logger.info(
          { alert: a.id, exchange: a.exchange, symbol: a.symbol, price: a.price, last: a.triggerPrice },
          'price alert fired',
        );
      failing = false;
    } catch (err) {
      if (!failing) logger.warn({ err: (err as Error).message }, 'checking price alerts failed');
      failing = true;
    } finally {
      running = false;
    }
  };
  const purge = async () => {
    try {
      const n = await store.purge(Date.now() - retentionDays * 24 * HOUR);
      if (n) logger.info({ deleted: n }, 'purged old triggered price alerts');
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'purging price alerts failed');
    }
  };
  const timer = setInterval(() => void tick(), everyMs);
  const purgeTimer = setInterval(() => void purge(), HOUR);
  void purge();
  return () => {
    clearInterval(timer);
    clearInterval(purgeTimer);
  };
}

/** The notification feed: signals that opened and alerts that fired, newest first. */
export function createNotificationSource(deps: {
  signals(since: number, limit: number): Promise<NotificationItem[]>;
  alerts: Pick<AlertStore, 'triggered'>;
  now?: () => number;
}): { notifications(): Promise<NotificationsResponse> } {
  const now = deps.now ?? Date.now;
  return {
    async notifications() {
      const t = now();
      const since = t - NOTIFICATION_WINDOW_HOURS * HOUR;
      const [signals, alerts] = await Promise.all([
        deps.signals(since, NOTIFICATION_LIMIT),
        deps.alerts.triggered(since, NOTIFICATION_LIMIT),
      ]);
      const items: NotificationItem[] = [
        ...signals,
        ...alerts.map((a): NotificationItem => ({
          kind: 'alert',
          id: `alert:${a.id}`,
          at: a.triggeredAt ?? a.createdAt,
          alertId: a.id,
          exchange: a.exchange,
          symbol: a.symbol,
          asset: a.asset,
          condition: a.condition,
          price: a.price,
          triggerPrice: a.triggerPrice,
          note: a.note,
        })),
      ].sort((a, b) => b.at - a.at);
      return { items, windowHours: NOTIFICATION_WINDOW_HOURS, limit: NOTIFICATION_LIMIT, ts: t };
    },
  };
}

// --- Postgres and Redis --------------------------------------------------------------------------

interface AlertRow {
  id: bigint;
  exchange: string;
  symbol: string;
  asset: string;
  condition: string;
  price: number;
  note: string | null;
  status: string;
  createdAt: Date;
  createdLast: number | null;
  triggeredAt: Date | null;
  triggerPrice: number | null;
}

const toDto = (r: AlertRow): PriceAlertDto => ({
  id: r.id.toString(),
  exchange: r.exchange as ExchangeId,
  symbol: r.symbol,
  asset: r.asset,
  condition: r.condition as PriceAlertCondition,
  price: r.price,
  note: r.note,
  status: r.status as PriceAlertStatus,
  createdAt: r.createdAt.getTime(),
  createdLast: r.createdLast,
  triggeredAt: r.triggeredAt?.getTime() ?? null,
  triggerPrice: r.triggerPrice,
});

export function prismaAlertStore(prisma: PrismaClient): AlertStore {
  const t = prisma.priceAlert;
  return {
    async list(since) {
      const rows = await t.findMany({
        where: { OR: [{ status: 'active' }, { triggeredAt: { gte: new Date(since) } }] },
        orderBy: { createdAt: 'desc' },
        take: MAX_ACTIVE_ALERTS * 2,
      });
      return rows.map(toDto);
    },
    async active() {
      return (await t.findMany({ where: { status: 'active' } })).map(toDto);
    },
    countActive: () => t.count({ where: { status: 'active' } }),
    async create(a) {
      return toDto(
        await t.create({
          data: {
            exchange: a.exchange,
            symbol: a.symbol,
            asset: a.asset,
            condition: a.condition,
            price: a.price,
            note: a.note,
            status: 'active',
            createdAt: new Date(a.createdAt),
            createdLast: a.createdLast,
          },
        }),
      );
    },
    async remove(id) {
      return (await t.deleteMany({ where: { id: BigInt(id) } })).count > 0;
    },
    async trigger(id, at, price) {
      const r = await t.updateMany({
        where: { id: BigInt(id), status: 'active' },
        data: { status: 'triggered', triggeredAt: new Date(at), triggerPrice: price },
      });
      return r.count > 0;
    },
    async triggered(since, limit) {
      const rows = await t.findMany({
        where: { status: 'triggered', triggeredAt: { gte: new Date(since) } },
        orderBy: { triggeredAt: 'desc' },
        take: limit,
      });
      return rows.map(toDto);
    },
    async purge(before) {
      return (await t.deleteMany({ where: { status: 'triggered', triggeredAt: { lt: new Date(before) } } }))
        .count;
    },
  };
}

/** Signals that opened since `since`, as notifications. */
export function prismaSignalNotifications(prisma: PrismaClient) {
  return async (since: number, limit: number): Promise<NotificationItem[]> => {
    const rows = await prisma.signal.findMany({
      where: { firstSeenAt: { gte: new Date(since) } },
      orderBy: { firstSeenAt: 'desc' },
      take: limit,
      select: {
        id: true,
        scanner: true,
        asset: true,
        exchange: true,
        symbol: true,
        direction: true,
        title: true,
        importance: true,
        telegramState: true,
        firstSeenAt: true,
      },
    });
    return rows.map((r) => ({
      kind: 'signal',
      id: `signal:${r.id}`,
      at: r.firstSeenAt.getTime(),
      signalId: r.id.toString(),
      scanner: r.scanner as ScannerId,
      asset: r.asset,
      exchange: (r.exchange as ExchangeId | null) ?? null,
      symbol: r.symbol,
      direction: r.direction,
      title: r.title,
      importance: r.importance as SignalImportance,
      telegram: r.telegramState as TelegramState,
    }));
  };
}

/** Instrument metadata and fresh last prices from the collector's Redis state. */
export function redisAlertReaders(redis: Redis): Pick<AlertDeps, 'instrument' | 'lastPrices'> {
  let instruments: { at: number; value: StoredInstruments | null } | null = null;
  return {
    async instrument(exchange, symbol) {
      const t = Date.now();
      if (!instruments || t - instruments.at >= INSTRUMENTS_CACHE_MS)
        instruments = { at: t, value: await readInstruments(redis) };
      return instruments.value?.instruments[exchange]?.find((i) => i.symbol === symbol) ?? null;
    },
    async lastPrices(exchanges) {
      const out = new Map<string, number>();
      const t = Date.now();
      for (const raw of await readMarketSnapshots(redis, exchanges)) {
        if (!raw) continue;
        const { snapshot } = withReaderFreshness(raw, t);
        for (const r of snapshot.rows)
          if (r.fields.last.available) out.set(key(raw.exchange, r.symbol), r.fields.last.value);
      }
      return out;
    },
  };
}
