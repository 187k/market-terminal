import { describe, expect, it } from 'vitest';
import { loadFixture } from '../test-support/replay.js';
import { parseBybitServerTime } from './index.js';

const timeFx = loadFixture(import.meta.url, 'rest-bybit-time');

describe('Bybit server time', () => {
  it('parses the recorded response in ms with µs precision', () => {
    expect(parseBybitServerTime(timeFx)).toBe(Number(timeFx.result.timeMicro) / 1000);
    expect(Math.abs(parseBybitServerTime(timeFx) - timeFx.time)).toBeLessThan(1);
  });

  it('rejects an error response', () => {
    expect(() => parseBybitServerTime({ retCode: 10002, retMsg: 'bad' })).toThrow(/10002/);
  });
});
