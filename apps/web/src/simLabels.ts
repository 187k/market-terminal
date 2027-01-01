import type { SimVerdict } from '@mip/core/types';
import type { Tone } from './components/Badge';

/** Words and number formats shared by the Demo and Live tabs (Stage 8). */
export const dash = '—';
export const usd = (v: number | null, digits = 2) =>
  v === null
    ? dash
    : `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
export const signed = (v: number | null) => (v === null ? dash : `${v > 0 ? '+' : ''}${usd(v)}`);
export const tone = (v: number | null) => (v === null || v === 0 ? '' : v > 0 ? 'pos' : 'neg');
export const delayName = (s: number) => (s === 0 ? 'no delay' : s < 60 ? `${s} s` : `${s / 60} min`);

export const VERDICT: Record<SimVerdict, { label: string; tone: Tone; title: string }> = {
  insufficient_data: {
    label: 'advantage not proven · too little data',
    tone: 'muted',
    title: 'Not enough finished trades, or a comparison is still missing',
  },
  failed: { label: 'advantage not proven · failed', tone: 'neg', title: 'A condition of the test is broken' },
  passed: { label: 'passed', tone: 'pos', title: 'Every condition is met in the confirmation stage' },
};
export const EXITS: Record<string, string> = {
  stop: 'stop',
  target: 'target',
  time: 'time limit',
  liquidation: 'liquidation',
  strategy: 'strategy rule',
};
export const FLAGS: Record<string, string> = {
  feesAssumed: 'fees assumed',
  top_of_book: 'filled at the best level, no book',
  gap: 'not watched for a while, replayed from candles',
  fxAssumed: 'old USDC rate',
  markAssumed: 'liquidation judged on last prices',
  fundingMissing: 'a funding settlement is unknown',
  lotUnknown: 'order step not published',
  late_exit: 'exit delayed, no book at first',
};
