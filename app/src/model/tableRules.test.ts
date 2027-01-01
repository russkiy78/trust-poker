// SPDX-License-Identifier: MIT OR Apache-2.0
// Table profile in the client (PROTOCOL §4.1, CLIENT §4): the create form's name and bot
// limits, the lobby's rule filters and the table title.
import { describe, expect, it } from 'vitest';
import { NAME_MAX_CHARS, botLimitsFit, defaultForm, nameChars, toParams, validateForm, withoutBots } from './tableParams';
import { params } from '../mock/build';
import { botsAllowed, rulesMatch, rulesSummary, tableTitle } from '../ui/screens/TableRules';

const t = (k: string, v?: Record<string, string | number>) => (v ? `${k}:${JSON.stringify(v)}` : k);

describe('create form', () => {
  it('defaults: no name, no bots, chat off; the params carry them', () => {
    const f = defaultForm(20n, 6);
    expect([f.name, f.maxMediumBots, f.maxStrongBots, f.chat]).toEqual(['', 0, 0, false]);
    const p = toParams({ ...f, name: 'Friday', maxMediumBots: 2, maxStrongBots: 1, chat: true });
    expect([p.name, p.maxMediumBots, p.maxStrongBots, p.chat]).toEqual(['Friday', 2, 1, true]);
  });

  it('a private table is created without bots, whatever was chosen before', () => {
    const f = { ...defaultForm(20n, 6), name: 'Friday', maxMediumBots: 2, maxStrongBots: 1, chat: true };
    const p = toParams(withoutBots(f));
    expect([p.name, p.maxMediumBots, p.maxStrongBots, p.chat]).toEqual(['Friday', 0, 0, true]);
  });

  it('a name has at most 20 characters of any language, counted as the core counts them', () => {
    expect(nameChars('Пятница')).toBe(7);
    expect(nameChars('🂡🂡')).toBe(2);
    const f = defaultForm(20n, 6);
    expect(validateForm({ ...f, name: '牌'.repeat(NAME_MAX_CHARS) })).toEqual({});
    expect(validateForm({ ...f, name: 'a'.repeat(NAME_MAX_CHARS + 1) })).toHaveProperty('name');
    // No other rule: spaces at the edges or twice in a row are the creator's choice.
    expect(validateForm({ ...f, name: '  two  spaces ' })).toEqual({});
  });

  it('bot limits leave at least one seat for a person', () => {
    expect(botLimitsFit(6, 3, 2)).toBe(true);
    expect(botLimitsFit(6, 3, 3)).toBe(false);
    expect(botLimitsFit(2, 1, 0)).toBe(true);
    expect(botLimitsFit(2, 0, 2)).toBe(false);
    expect(validateForm({ ...defaultForm(20n, 2), maxStrongBots: 2 })).toHaveProperty('bots');
  });
});

describe('lobby rules', () => {
  const plain = params({ maxSeats: 6 });
  const bots = params({ maxSeats: 6, maxMediumBots: 1 });
  const chat = params({ maxSeats: 6, chat: true });
  const both = params({ maxSeats: 6, maxStrongBots: 2, chat: true });

  it('filters by bots and chat: any, with, without', () => {
    const all = [plain, bots, chat, both];
    expect(all.filter((p) => rulesMatch(p, 'all', 'all'))).toHaveLength(4);
    expect(all.filter((p) => rulesMatch(p, 'yes', 'all'))).toEqual([bots, both]);
    expect(all.filter((p) => rulesMatch(p, 'no', 'all'))).toEqual([plain, chat]);
    expect(all.filter((p) => rulesMatch(p, 'all', 'yes'))).toEqual([chat, both]);
    expect(all.filter((p) => rulesMatch(p, 'no', 'no'))).toEqual([plain]);
    expect(botsAllowed(both)).toBe(true);
  });

  it('the title is the name with the number, else the number and the size', () => {
    expect(tableTitle(t, 7n, params({ maxSeats: 2, name: 'Evening' }))).toBe('Evening · #7');
    expect(tableTitle(t, 7n, params({ maxSeats: 2 }))).toBe('#7 · lobby.filter.hu');
    expect(tableTitle(t, 3n, params({ maxSeats: 6 }))).toBe('#3 · 6-max');
  });

  it('the summary says what was chosen in one sentence', () => {
    expect(rulesSummary(t, { maxMediumBots: 0, maxStrongBots: 0, chat: false })).toBe('rules.summary.noBots rules.summary.chatOff');
    expect(rulesSummary(t, { maxMediumBots: 1, maxStrongBots: 2, chat: true })).toBe('rules.summary.bots:{"m":1,"s":2} rules.summary.chatOn');
  });
});
