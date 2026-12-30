// SPDX-License-Identifier: MIT OR Apache-2.0
// Which network a window plays on (CLIENT §1.1).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configFor, isSwitchingMoney, modeInSearch, modeUrl, openMode, pinMode, startMode } from './moneyMode';
import type { AppConfig } from './config';

const KEY = `0x${'ab'.repeat(32)}`;

describe('the money a window starts with', () => {
  const start = (x: Partial<Parameters<typeof startMode>[0]>) => startMode({ search: '', hash: '', remembered: undefined, hasReal: true, ...x });

  it('is test money by default', () => {
    expect(start({})).toBe('test');
    expect(start({ hash: '#/lobby' })).toBe('test');
    expect(start({ remembered: 'nonsense' })).toBe('test');
  });

  it('is the last choice on this device, if the app still has that network', () => {
    expect(start({ remembered: 'real' })).toBe('real');
    expect(start({ remembered: 'real', hasReal: false })).toBe('test');
    expect(start({ remembered: 'test' })).toBe('test');
  });

  it('is what the address names, whatever was chosen before', () => {
    expect(start({ search: '?money=real' })).toBe('real');
    expect(start({ search: '?lang=ru&money=test', remembered: 'real' })).toBe('test');
    expect(start({ search: '?money=lots', remembered: 'real' })).toBe('real');
  });

  // A link made before the app had two networks, or on the test network of an app with one.
  it('is test money for a table or invite link that names none', () => {
    expect(start({ hash: `#/join/5/${KEY}`, remembered: 'real' })).toBe('test');
    expect(start({ hash: '#/table/5', remembered: 'real' })).toBe('test');
    expect(start({ hash: `#/join/5/${KEY}`, search: '?money=real' })).toBe('real');
  });
});

describe('the configuration of the chosen money', () => {
  const real = { network: { name: 'Plasma' } } as AppConfig;
  const app = { network: { name: 'Plasma Testnet' }, real } as AppConfig;
  it('is the top level for test money and the real block for real money', () => {
    expect(configFor(app, 'test')).toBe(app);
    expect(configFor(app, 'real')).toBe(real);
  });
  // Never the other network silently: a real-money link must not open a table of test money.
  it('refuses real money in an app without it', () => {
    expect(() => configFor({ network: app.network } as AppConfig, 'real')).toThrow(/no real-money network/);
  });
});

describe('the address', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps everything else', () => {
    expect(modeUrl('https://beta.test/app/?lang=ru#/lobby', 'real', '#/lobby')).toBe('https://beta.test/app/?lang=ru&money=real#/lobby');
    expect(modeUrl('https://beta.test/app/?money=real&lang=ru#/table/5', 'test', '')).toBe('https://beta.test/app/?money=test&lang=ru');
    expect(modeUrl('tauri://localhost', 'real', '#/lobby')).toMatch(/^tauri:\/\/localhost\/?\?money=real#\/lobby$/);
    expect(modeInSearch('?money=real')).toBe('real');
    expect(modeInSearch('?money=')).toBeNull();
  });

  it('is pinned to the window once, without a reload', () => {
    const replaceState = vi.fn();
    vi.stubGlobal('window', {});
    vi.stubGlobal('history', { state: null, replaceState });
    vi.stubGlobal('location', { href: 'https://beta.test/#/lobby', search: '', hash: '#/lobby' });
    pinMode('test');
    expect(replaceState).toHaveBeenCalledWith(null, '', 'https://beta.test/?money=test#/lobby');
    vi.stubGlobal('location', { href: 'https://beta.test/?money=test#/lobby', search: '?money=test', hash: '#/lobby' });
    pinMode('test');
    expect(replaceState).toHaveBeenCalledTimes(1);
  });

  it('of the other money loads the app again at the first screen, as an ordinary window', () => {
    const assign = vi.fn();
    const window = { name: 'tp-table-real-5' };
    vi.stubGlobal('window', window);
    vi.stubGlobal('location', { href: 'https://beta.test/?money=real#/table/5', assign });
    expect(isSwitchingMoney()).toBe(false);
    openMode('test');
    expect(assign).toHaveBeenCalledWith('https://beta.test/?money=test');
    expect(window.name).toBe('');
    expect(isSwitchingMoney()).toBe(true);
  });
});
