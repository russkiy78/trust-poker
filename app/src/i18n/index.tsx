// SPDX-License-Identifier: MIT OR Apache-2.0
// Minimal i18n: one dictionary per language, `{name}` interpolation, locale-aware number formatting.
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { dollarsInput } from '@trust-poker/core';
import { USD } from '../model/costs';
import { de } from './de';
import { en, type Dict, type MsgKey } from './en';
import { es } from './es';
import { ru } from './ru';
import { zh } from './zh';

export type Lang = 'en' | 'de' | 'es' | 'ru' | 'zh';
/** The order of the language menu: by native name, Latin script first. */
export const LANGS: readonly Lang[] = ['en', 'de', 'es', 'ru', 'zh'];
const DICTS: Record<Lang, Dict> = { en, de, es, ru, zh };

/** Native name (the language menu) and the BCP 47 locale of number and date formats. */
export const LANG_INFO: Record<Lang, { name: string; locale: string }> = {
  en: { name: 'English', locale: 'en-US' },
  de: { name: 'Deutsch', locale: 'de-DE' },
  es: { name: 'Español', locale: 'es-ES' },
  ru: { name: 'Русский', locale: 'ru-RU' },
  zh: { name: '简体中文', locale: 'zh-CN' },
};

export const isLang = (v: unknown): v is Lang => typeof v === 'string' && (LANGS as readonly string[]).includes(v);
export const localeOf = (lang: Lang): string => LANG_INFO[lang].locale;

/** The first of the browser's preferred languages (`navigator.languages`) the app has, else English. */
export function detectLang(preferred: readonly string[] | undefined): Lang {
  for (const tag of preferred ?? []) {
    const base = tag.toLowerCase().split(/[-_]/)[0];
    if (isLang(base)) return base;
  }
  return 'en';
}

export type Vars = Record<string, string | number | bigint>;

/**
 * `defaults`: variables every text may use (the network, its tokens and fees: model/costs.ts).
 * `real`: the app plays for real money (CLIENT §1.1): a text that is different there has a second
 * version under `<key>.real`, which is shown instead.
 */
export function translate(lang: Lang, key: MsgKey, vars?: Vars, defaults?: Vars, real = false): string {
  const k = real && `${key}.real` in en ? (`${key}.real` as MsgKey) : key;
  const s = DICTS[lang][k] ?? en[k] ?? k;
  const all = defaults ? { ...defaults, ...vars } : vars;
  return all ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in all ? String(all[k]) : m)) : s;
}


export interface Fmt {
  /** A chip amount in dollars: one chip is one cent (PROTOCOL §3.1), "$12.50" / "12,50 $". */
  chips(v: bigint | number): string;
  /** A plain number with grouping (counts, big blinds). */
  num(v: bigint | number): string;
  /** Dollars, or big blinds when `bb` is given and the preference is on. */
  amount(v: bigint, bb?: bigint): string;
  /** The player shows amounts in big blinds (table footer / Settings toggle). */
  bbMode: boolean;
  /** An editable amount in the chosen unit, without a unit ("12.5" BB or "12.50" dollars). */
  amountInput(v: bigint, bb?: bigint): string;
  /** BCP 47 locale of the number formats. */
  locale: string;
  bytes(n: number): string;
  /** m:ss */
  clock(seconds: number): string;
  time(unixSeconds: number): string;
  dateTime(unixSeconds: number): string;
}

export interface I18n {
  lang: Lang;
  t(key: MsgKey, vars?: Vars): string;
  fmt: Fmt;
}

export function makeI18n(lang: Lang, showBB = false, defaults?: Vars, real = false): I18n {
  const locale = localeOf(lang);
  const nf = new Intl.NumberFormat(locale);
  const nf1 = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const tf = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
  const dtf = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const cur = new Intl.NumberFormat(locale, { ...USD, minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const chips = (v: bigint | number) => cur.format(Number(v) / 100);
  return {
    lang,
    t: (key, vars) => translate(lang, key, vars, defaults, real),
    fmt: {
      chips,
      num: (v) => nf.format(v),
      amount: (v, bb) => (showBB && bb && bb > 0n ? `${nf1.format(Number((v * 10n) / bb) / 10)} BB` : chips(v)),
      bbMode: showBB,
      amountInput: (v, bb) => (showBB && bb && bb > 0n ? String(Number((v * 10n) / bb) / 10) : dollarsInput(v)),
      locale,
      bytes: (n) => (n >= 1e9 ? `${nf1.format(n / 1e9)} GB` : `${nf.format(Math.round(n / 1e6))} MB`),
      clock: (s) => {
        const v = Math.max(0, Math.ceil(s));
        return `${Math.floor(v / 60)}:${String(v % 60).padStart(2, '0')}`;
      },
      time: (u) => tf.format(new Date(u * 1000)),
      dateTime: (u) => dtf.format(new Date(u * 1000)),
    },
  };
}

const Ctx = createContext<I18n>(makeI18n('en'));

export function I18nProvider({ lang, showBB, defaults, real = false, children }: { lang: Lang; showBB: boolean; defaults?: Vars; real?: boolean; children: ReactNode }) {
  const value = useMemo(() => makeI18n(lang, showBB, defaults, real), [lang, showBB, defaults, real]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useI18n = (): I18n => useContext(Ctx);
