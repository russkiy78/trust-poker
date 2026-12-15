// SPDX-License-Identifier: MIT OR Apache-2.0
// The dictionaries are complete and keep the English placeholders; the language defaults to the
// browser's; money reads in dollars with "$" in every language.
import { describe, expect, it } from 'vitest';
import { de } from './de';
import { en, type MsgKey } from './en';
import { es } from './es';
import { detectLang, isLang, LANG_INFO, LANGS, makeI18n, translate } from './index';
import { ru } from './ru';
import { zh } from './zh';

const DICTS = { en, de, es, ru, zh };
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe.each(LANGS.filter((l) => l !== 'en'))('dictionary %s', (lang) => {
  const dict = DICTS[lang] as Record<string, string>;
  it('has every English key and no other, none empty', () => {
    expect(Object.keys(dict).sort()).toEqual(Object.keys(en).sort());
    for (const k of Object.keys(en)) expect(dict[k]!.trim(), k).not.toBe('');
  });
  it('keeps the placeholders of every English text', () => {
    for (const k of Object.keys(en) as MsgKey[]) expect(placeholders(dict[k]!), k).toEqual(placeholders(en[k]));
  });
});

describe('languages', () => {
  it('each has a native name and a locale', () => {
    expect(LANGS).toEqual(['en', 'de', 'es', 'ru', 'zh']);
    for (const l of LANGS) expect(new Intl.Locale(LANG_INFO[l].locale).language).toBe(l);
    expect(isLang('de')).toBe(true);
    expect(isLang('fr')).toBe(false);
    expect(isLang(undefined)).toBe(false);
  });

  it('defaults to the first of the browser languages the app has, else English', () => {
    expect(detectLang(['de-AT', 'en-US'])).toBe('de');
    expect(detectLang(['fr-FR', 'es-MX', 'en'])).toBe('es');
    expect(detectLang(['zh-TW'])).toBe('zh');
    expect(detectLang(['zh_CN'])).toBe('zh');
    expect(detectLang(['pt-BR', 'RU'])).toBe('ru');
    expect(detectLang(['fr', 'it'])).toBe('en');
    expect(detectLang([])).toBe('en');
    expect(detectLang(undefined)).toBe('en');
  });

  it('show money in dollars with the "$" sign in every language', () => {
    const shown = Object.fromEntries(LANGS.map((l) => [l, makeI18n(l).fmt.chips(123450n).replace(/\s/g, ' ')]));
    expect(shown).toEqual({ en: '$1,234.50', de: '1.234,50 $', es: '1234,50 $', ru: '1 234,50 $', zh: '$1,234.50' });
  });

  it('fill variables in every language', () => {
    for (const l of LANGS) expect(translate(l, 'common.seat', { n: 3 })).toContain('3');
  });
});
