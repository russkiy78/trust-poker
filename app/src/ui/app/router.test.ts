// SPDX-License-Identifier: MIT OR Apache-2.0
// Hash routes of the connection wizard and the lobby's "take this seat" links.
import { describe, expect, it } from 'vitest';
import { href, parseRoute, setupHref } from './router';

describe('setup routes (CLIENT §4.1)', () => {
  it('parses the wizard pages, check mode and the return target', () => {
    expect(parseRoute('#/setup')).toEqual({ name: 'setup', step: null, check: false, ret: null });
    expect(parseRoute('#/setup/overview?check=1')).toEqual({ name: 'setup', step: 'overview', check: true, ret: null });
    expect(parseRoute('#/setup/5')).toEqual({ name: 'setup', step: 5, check: false, ret: null });
    // Regression (2026-12-01): the last step was unreachable by its link; the pattern follows the step count.
    expect(parseRoute('#/setup/7?check=1')).toEqual({ name: 'setup', step: 7, check: true, ret: null });
    expect(parseRoute(setupHref(7, { check: true }))).toMatchObject({ step: 7, check: true });
    expect(parseRoute('#/setup/0')).toMatchObject({ step: null });
    // A step number beyond the last one opens the overview.
    expect(parseRoute('#/setup/8')).toEqual({ name: 'setup', step: null, check: false, ret: null });
    const ret = '#/table/12?seat=3';
    expect(parseRoute(setupHref(null, { ret }))).toEqual({ name: 'setup', step: null, check: false, ret });
    const invite = `#/join/6/0x${'ab'.repeat(32)}`;
    expect(parseRoute(setupHref('ready', { ret: invite }))).toMatchObject({ step: 'ready', ret: invite });
  });

  it('accepts only in-app return targets', () => {
    expect(parseRoute(`#/setup?ret=${encodeURIComponent('https://evil.example/')}`)).toMatchObject({ ret: null });
    expect(parseRoute(`#/setup?ret=${encodeURIComponent('javascript:alert(1)')}`)).toMatchObject({ ret: null });
  });

  it('round-trips through href()', () => {
    for (const h of ['#/setup', '#/setup/3', '#/setup/overview?check=1', setupHref('ready', { ret: '#/lobby/create' })]) expect(href(parseRoute(h))).toBe(h);
  });
});

describe('table route with a seat to take', () => {
  it('keeps ?seat=n from the lobby preview and the wizard', () => {
    expect(parseRoute('#/table/7?seat=1')).toEqual({ name: 'table', tableId: 7n, frame: 0, seat: 1 });
    expect(parseRoute('#/table/7')).toEqual({ name: 'table', tableId: 7n, frame: 0 });
    expect(href({ name: 'table', tableId: 7n, frame: 0, seat: 1 })).toBe('#/table/7?seat=1');
  });
});

describe('invite route (CLIENT §4 decisions)', () => {
  it('takes the key from #/join/<tableId>/<key> only', () => {
    const key = `0x${'AB'.repeat(32)}`;
    expect(parseRoute(`#/join/6/${key}`)).toEqual({ name: 'join', tableId: 6n, key: key.toLowerCase() });
    expect(parseRoute(`#/join/6?k=${key.slice(2)}`)).toEqual({ name: 'join', tableId: 6n, key: '' });
    expect(parseRoute(`#/join/6/${key.slice(2)}`)).toEqual({ name: 'join', tableId: 6n, key: '' });
  });
});

describe('help routes', () => {
  it('opens Help or the article from Help', () => {
    expect(parseRoute('#/help')).toEqual({ name: 'help', article: false });
    expect(parseRoute('#/help/article')).toEqual({ name: 'help', article: true });
    expect(parseRoute('#/help/other')).toEqual({ name: 'help', article: false });
    for (const h of ['#/help', '#/help/article']) expect(href(parseRoute(h))).toBe(h);
  });
});
