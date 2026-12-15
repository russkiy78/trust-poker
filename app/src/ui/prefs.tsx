// SPDX-License-Identifier: MIT OR Apache-2.0
// Per-device preferences (language, sound, deck colours, amounts in BB, messages in the table
// centre, the age after which the lobby hides empty public tables), kept in localStorage.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { detectLang, isLang, type Lang } from '../i18n';
import { DEFAULT_HIDE_EMPTY_HOURS, MAX_HIDE_EMPTY_HOURS } from '../model/lobby';

/** The kinds of message the table shows in its centre, under the board (CLIENT §4); each one can be turned off. */
export const CENTER_MESSAGES = ['progress', 'folded', 'overdue', 'waiting', 'result'] as const;
export type CenterMessage = (typeof CENTER_MESSAGES)[number];

export interface Prefs {
  lang: Lang;
  sound: boolean;
  fourColor: boolean;
  showBB: boolean;
  /** Which centre messages the table shows (all by default). */
  center: Record<CenterMessage, boolean>;
  /** The lobby hides public tables nobody has sat at for longer than this many hours (CLIENT §4). */
  hideEmptyHours: number;
}

const KEY = 'trust-poker.prefs.v1';

/** Browser storage only (Node's experimental global `localStorage` is not used in tests). */
const storage = (): Storage | undefined => (typeof window !== 'undefined' ? window.localStorage : undefined);
const DEFAULTS: Prefs = { lang: 'en', sound: true, fourColor: false, showBB: false, center: { progress: true, folded: true, overdue: true, waiting: true, result: true }, hideEmptyHours: DEFAULT_HIDE_EMPTY_HOURS };

const validHours = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_HIDE_EMPTY_HOURS;

/** The stored centre switches over the defaults: a kind added later starts on, anything else is dropped. */
function centerOf(stored: unknown): Prefs['center'] {
  const o = typeof stored === 'object' && stored !== null ? (stored as Record<string, unknown>) : {};
  return Object.fromEntries(CENTER_MESSAGES.map((k) => [k, typeof o[k] === 'boolean' ? o[k] : DEFAULTS.center[k]])) as Prefs['center'];
}

function load(initialLang?: Lang): Prefs {
  let stored: Partial<Prefs> = {};
  try {
    stored = JSON.parse(storage()?.getItem(KEY) ?? '{}') as Partial<Prefs>;
  } catch {
    stored = {};
  }
  // The player's choice, else the first of the browser's languages the app has (CLIENT §4).
  const nav = globalThis.navigator;
  const lang = initialLang ?? (isLang(stored.lang) ? stored.lang : detectLang(nav?.languages?.length ? nav.languages : nav?.language ? [nav.language] : []));
  // Only the keys the app has: a key it no longer uses is dropped from storage at the next change.
  const known = Object.fromEntries(Object.entries(stored).filter(([k]) => k in DEFAULTS)) as Partial<Prefs>;
  const hideEmptyHours = validHours(stored.hideEmptyHours) ? stored.hideEmptyHours : DEFAULTS.hideEmptyHours;
  return { ...DEFAULTS, ...known, lang, center: centerOf(stored.center), hideEmptyHours };
}

interface PrefsCtx {
  prefs: Prefs;
  set(patch: Partial<Prefs>): void;
}

const Ctx = createContext<PrefsCtx>({ prefs: DEFAULTS, set: () => {} });

export function PrefsProvider({ initialLang, children }: { initialLang?: Lang; children: ReactNode }) {
  const [prefs, setPrefs] = useState<Prefs>(() => load(initialLang));
  const set = useCallback((patch: Partial<Prefs>) => {
    setPrefs((p) => {
      const next = { ...p, ...patch };
      try {
        storage()?.setItem(KEY, JSON.stringify(next));
      } catch {
        /* storage unavailable */
      }
      return next;
    });
  }, []);
  // Another app window changed them (a table window has no language switch of its own, CLIENT §4).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const on = (e: StorageEvent) => {
      if (e.key === KEY) setPrefs(load(initialLang));
    };
    window.addEventListener('storage', on);
    return () => window.removeEventListener('storage', on);
  }, [initialLang]);
  const value = useMemo(() => ({ prefs, set }), [prefs, set]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const usePrefs = (): PrefsCtx => useContext(Ctx);
