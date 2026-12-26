import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MODULE_ID } from '../../src/constants';
import { log } from '../../src/utils/logger';
import { foundryEnv } from './helpers/foundry-v14';

const METHODS = ['log', 'debug', 'info', 'warn', 'error'] as const;
let calls: [string, string][];
let debugLogging: unknown;

beforeEach(() => {
  calls = [];
  debugLogging = false;
  for (const method of METHODS) {
    vi.spyOn(console, method).mockImplementation((text) => calls.push([method, String(text)]));
  }
  vi.spyOn(foundryEnv().game.settings, 'get').mockImplementation((scope: string, key: string) => {
    if (debugLogging === 'unregistered') throw new Error('not registered');
    return scope === MODULE_ID && key === 'debugLogging' ? debugLogging : undefined;
  });
});

afterEach(() => vi.restoreAllMocks());

describe('log', () => {
  it.each([
    ['info', 'info'],
    ['warn', 'warn'],
    ['error', 'error'],
    ['other', 'log'],
  ])('writes level %s with console.%s', (level, method) => {
    log('hello', level);
    expect(calls).toEqual([[method, expect.stringMatching(/^MediaSoupVTT.*\[.+\] hello$/)]]);
  });

  it('uses info when no level is given', () => {
    log('hello');
    expect(calls.map(([method]) => method)).toEqual(['info']);
  });

  it.each([
    [false, false, 0],
    ['unregistered', false, 0],
    [true, false, 1],
    [false, true, 1],
  ])('debug with the setting %s and force=%s writes %i lines', (setting, force, lines) => {
    debugLogging = setting;
    log('detail', 'debug', force);
    expect(calls.map(([method]) => method)).toEqual(Array(lines).fill('debug'));
  });
});
