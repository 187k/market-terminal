import { createHash } from 'node:crypto';
import type { CommonSettings } from './scanner-settings.js';

/** JSON with sorted object keys, so equal values always give the same text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v ?? null)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Short content hash of a value (16 hex digits of SHA-256). */
export const hashOf = (value: unknown): string =>
  createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 16);

/** Settings that only shape messages; changing them does not change what a strategy sees. */
const MESSAGE_SETTINGS: ReadonlySet<string> = new Set([
  'notifyTelegram',
  'notifyResolved',
  'cooldownMinutes',
  'cooldownScope',
  'minUpdateIntervalSec',
  'significantChangePct',
  'highStrength',
  'highMinExchanges',
  'normalDelivery',
  'digestIntervalMinutes',
  'maxSignalsPerDay',
]);

/** Hash of the settings that decide what a scanner finds. */
export function detectionHash(settings: CommonSettings & Record<string, unknown>): string {
  return hashOf(Object.fromEntries(Object.entries(settings).filter(([k]) => !MESSAGE_SETTINGS.has(k))));
}
