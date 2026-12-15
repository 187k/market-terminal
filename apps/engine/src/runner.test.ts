import { describe, expect, it, vi } from 'vitest';
import { createLogger, defaultSettings } from '@mip/core';
import { ScannerRunner } from './runner.js';
import type { ScannerDefinition } from './scanners/types.js';
import type { SettingsStore } from './settings.js';
import type { SignalEngine } from './signals.js';
import type { MarketView } from './view.js';

const logger = createLogger({ service: 'test', level: 'silent' });

function setup(enabled: boolean, activeCount: number) {
  const evaluate = vi.fn(async () => ({ candidates: [], evaluated: 3, warnings: [] }));
  const def = { id: 'fair-price', intervalMs: 1_000, evaluate } as unknown as ScannerDefinition<any>;
  const engine = {
    process: vi.fn(),
    active: vi.fn(() => Array.from({ length: activeCount }, () => ({}))),
    delivery: () => ({
      budget: { used: 0, limit: 0, hit: false },
      digest: { pending: 0, nextAt: null, lastSentAt: null },
    }),
  } as unknown as SignalEngine & { process: ReturnType<typeof vi.fn> };
  const settings = {
    get: () => ({ enabled, settings: defaultSettings('fair-price'), problems: [] }),
  } as unknown as SettingsStore;
  const runner = new ScannerRunner({
    scanners: [def],
    engine,
    settings,
    telegramStatus: () => ({ state: 'ok', detail: null }),
    logger,
  });
  return { runner, evaluate, engine };
}

const view = {} as MarketView;

describe('ScannerRunner', () => {
  it('evaluates an enabled scanner on its interval', async () => {
    const t = setup(true, 0);
    await t.runner.tick(view, 0);
    await t.runner.tick(view, 500);
    await t.runner.tick(view, 1_000);
    expect(t.evaluate).toHaveBeenCalledTimes(2);
    expect(t.engine.process).toHaveBeenCalledTimes(2);
  });

  it('lets the open signals of a disabled scanner resolve instead of freezing them', async () => {
    const t = setup(false, 2);
    await t.runner.tick(view, 0);
    expect(t.evaluate).not.toHaveBeenCalled();
    expect(t.engine.process).toHaveBeenCalledWith('fair-price', expect.anything(), [], 0);
  });

  it('does nothing for a disabled scanner without open signals', async () => {
    const t = setup(false, 0);
    await t.runner.tick(view, 0);
    expect(t.evaluate).not.toHaveBeenCalled();
    expect(t.engine.process).not.toHaveBeenCalled();
  });

  it('does not let a slow I/O scanner hold up the others, and runs it once at a time', async () => {
    let release: () => void = () => undefined;
    const slow = vi.fn(
      () =>
        new Promise<{ candidates: never[]; evaluated: number; warnings: string[] }>((resolve) => {
          release = () => resolve({ candidates: [], evaluated: 1, warnings: [] });
        }),
    );
    const fast = vi.fn(() => ({ candidates: [], evaluated: 2, warnings: [] }));
    const engine = { process: vi.fn(), active: vi.fn(() => []) } as unknown as SignalEngine & {
      process: ReturnType<typeof vi.fn>;
    };
    const runner = new ScannerRunner({
      scanners: [
        { id: 'spread', intervalMs: 1_000, evaluate: slow } as unknown as ScannerDefinition<any>,
        { id: 'fair-price', intervalMs: 1_000, evaluate: fast } as unknown as ScannerDefinition<any>,
      ],
      engine,
      settings: {
        get: (id: string) => ({ enabled: true, settings: defaultSettings(id as 'spread'), problems: [] }),
      } as unknown as SettingsStore,
      telegramStatus: () => ({ state: 'ok', detail: null }),
      logger,
    });
    await runner.tick(view, 0);
    await runner.tick(view, 1_000);
    await runner.tick(view, 2_000);
    // The fast scanner ran every second; the slow one was started once and is still running.
    expect(fast).toHaveBeenCalledTimes(3);
    expect(slow).toHaveBeenCalledTimes(1);
    expect(engine.process).toHaveBeenCalledTimes(3);
    release();
    await runner.settle();
    expect(engine.process).toHaveBeenLastCalledWith('spread', expect.anything(), [], 0);
    await runner.tick(view, 3_000);
    expect(slow).toHaveBeenCalledTimes(2);
  });

  it('evaluates nothing and leaves open signals alone while the view is incomplete', async () => {
    const t = setup(true, 2);
    await t.runner.tick({ unusable: 'no universe' } as MarketView, 0);
    expect(t.evaluate).not.toHaveBeenCalled();
    expect(t.engine.process).not.toHaveBeenCalled();
    expect(t.runner.statuses(new Map(), 0)[0]!.warnings[0]).toBe('not running: no universe');
  });
});
