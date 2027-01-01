import { describe, expect, it } from 'vitest';
import { clampView, fitView, MAX_ZOOM, MIN_ZOOM, positionColumns, revealView, zoomAt } from './board';

const board = { width: 1400, height: 600 };
const at = (v: { x: number; y: number; k: number }, p: { x: number; y: number }) => ({
  x: v.x + p.x * v.k,
  y: v.y + p.y * v.k,
});

describe('fitView', () => {
  it('shows the whole board, centred, in any window', () => {
    for (const stage of [
      { width: 1408, height: 536 },
      { width: 1000, height: 300 },
      { width: 1880, height: 800 },
    ]) {
      const v = fitView(board, stage);
      const a = at(v, { x: 0, y: 0 });
      const b = at(v, { x: board.width, y: board.height });
      expect(a.x).toBeGreaterThanOrEqual(0);
      expect(a.y).toBeGreaterThanOrEqual(0);
      expect(a.x).toBeCloseTo(stage.width - b.x, 6);
      expect(a.y).toBeCloseTo(stage.height - b.y, 6);
    }
  });

  it('with a floor stays readable and starts at the market instead of the middle', () => {
    const v = fitView({ width: 1400, height: 3000 }, { width: 1400, height: 500 }, 0.72);
    expect(v.k).toBe(0.72);
    expect(v.y).toBe(14);
    expect(v.x).toBeCloseTo((1400 - 1400 * 0.72) / 2, 6);
  });
});

describe('zoomAt', () => {
  it('keeps the point under the pointer in place and stays within its limits', () => {
    const v = { x: 40, y: -20, k: 0.8 };
    const pointer = { x: 300, y: 200 };
    const inBoard = { x: (pointer.x - v.x) / v.k, y: (pointer.y - v.y) / v.k };
    const z = zoomAt(v, 1.5, pointer);
    expect(z.k).toBeCloseTo(1.2, 9);
    expect(at(z, inBoard).x).toBeCloseTo(300, 9);
    expect(at(z, inBoard).y).toBeCloseTo(200, 9);
    expect(zoomAt(v, 1_000, pointer).k).toBe(MAX_ZOOM);
    expect(zoomAt(v, 0.0001, pointer).k).toBe(MIN_ZOOM);
  });
});

it('the board cannot be dragged out of sight', () => {
  const stage = { width: 1000, height: 500 };
  expect(clampView({ x: 9_999, y: 9_999, k: 1 }, board, stage)).toMatchObject({ x: 880, y: 380 });
  expect(clampView({ x: -9_999, y: -9_999, k: 1 }, board, stage)).toMatchObject({ x: -1280, y: -480 });
  expect(clampView({ x: 5, y: 6, k: 1 }, board, stage)).toEqual({ x: 5, y: 6, k: 1 });
});

describe('revealView', () => {
  const stage = { width: 800, height: 400 };
  const v = { x: 0, y: 0, k: 1 };
  it('moves only when the card is not wholly visible, and no further than needed', () => {
    expect(revealView(v, { x: 100, y: 100, width: 200, height: 60 }, stage)).toEqual(v);
    const r = revealView(v, { x: 1_000, y: 100, width: 300, height: 60 }, stage);
    expect(r).toEqual({ k: 1, x: 800 - 14 - 1_300, y: 0 });
    expect(revealView({ x: -500, y: 0, k: 1 }, { x: 100, y: 20, width: 200, height: 60 }, stage).x).toBe(-86);
  });
});

it('position columns depend on the data, not on the window', () => {
  expect(positionColumns(0, 6)).toBe(1);
  expect(positionColumns(8, 6)).toBe(1);
  expect(positionColumns(9, 6)).toBe(2);
  expect(positionColumns(100, 14)).toBe(6);
});
