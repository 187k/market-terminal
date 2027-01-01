import { describe, expect, it } from 'vitest';
import type { SimLivePosition } from '@mip/core/types';
import { strandsFor, strandTones } from './flow';
import { levelBar, shareSlots } from './levels';

type Input = Parameters<typeof levelBar>[0];
const position = (side: 1 | -1, p: Partial<SimLivePosition>): Input => ({
  entry: 100,
  stop: null,
  target: null,
  price: null,
  legs: [{ exchange: 'bybit', symbol: 'XUSDT', asset: 'X', side, multiplier: 1 }],
  ...p,
});
const at = (last: number) => ({ last, bid: last, ask: last, at: 0 });

describe('levelBar', () => {
  it('puts the stop left and the target right of the entry for a long', () => {
    const b = levelBar(position(1, { stop: 95, target: 110, price: at(104) }))!;
    expect(b.stop!).toBeLessThan(b.entry);
    expect(b.price!).toBeGreaterThan(b.entry);
    expect(b.target!).toBeGreaterThan(b.price!);
    expect(b.stop).toBe(6);
    expect(b.target).toBe(94);
  });

  it('mirrors a short, so that right is profit as well', () => {
    const b = levelBar(position(-1, { stop: 105, target: 90, price: at(96) }))!;
    expect(b.stop!).toBeLessThan(b.entry);
    expect(b.price!).toBeGreaterThan(b.entry);
    expect(b.target!).toBeGreaterThan(b.price!);
  });

  it('keeps the entry in the middle when there is a stop but no target', () => {
    const b = levelBar(position(1, { stop: 98, price: at(99) }))!;
    expect(b.entry).toBe(50);
    expect(b.target).toBeNull();
    expect(b.price!).toBe(28);
  });

  it('stays on the bar when the price ran past the stop', () => {
    const b = levelBar(position(1, { stop: 98, price: at(90) }))!;
    expect(b.price).toBe(6);
    expect(b.stop!).toBeGreaterThan(b.price!);
  });

  it('shows no price instead of a guess, and nothing without levels', () => {
    expect(levelBar(position(1, { stop: 98 }))!.price).toBeNull();
    expect(levelBar(position(1, { price: at(101) }))).toBeNull();
  });
});

describe('shareSlots', () => {
  it('shows everything when it fits', () => {
    expect(shareSlots([5, 0, 3], 8)).toEqual([5, 0, 3]);
  });

  it('keeps a place for the "+N more" card and never uses more than there are', () => {
    const counts = [40, 2, 5];
    const shown = shareSlots(counts, 12);
    expect(shown).toEqual([4, 2, 5]);
    const more = shown.filter((n, i) => n < counts[i]!).length;
    expect(shown.reduce((a, b) => a + b, 0) + more).toBeLessThanOrEqual(12);
  });
});

describe('strandsFor', () => {
  it('grows with the number of events and stays bounded', () => {
    expect(strandsFor(0)).toBe(1);
    expect(strandsFor(1)).toBeGreaterThan(1);
    expect(strandsFor(20)).toBeGreaterThan(strandsFor(4));
    expect(strandsFor(10_000)).toBe(13);
  });
});

describe('strandTones', () => {
  it('divides the strands like the decisions and keeps every outcome visible', () => {
    const tones = strandTones([...Array<'skipped'>(60).fill('skipped'), 'entered', 'waiting']);
    expect(tones).toHaveLength(strandsFor(62));
    expect(tones.filter((t) => t === 'ice')).toHaveLength(1);
    expect(tones.filter((t) => t === 'warn')).toHaveLength(1);
  });

  it('is one quiet line without decisions', () => {
    expect(strandTones([])).toEqual(['ice']);
  });
});
