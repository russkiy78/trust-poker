// SPDX-License-Identifier: MIT OR Apache-2.0
// Window classes of the responsive layout (CLIENT.md §6). The same widths are written out in the
// style sheets (`@media`), which cannot read these constants: change both together.
import { useEffect, useState, useSyncExternalStore, type RefObject } from 'react';

/** Phone: a narrow window, or a short one (a phone turned sideways). */
export const PHONE = '(max-width: 760px), (max-height: 500px)';
/** One column: the lobby's details open as a sheet, Settings' menu runs across the top. */
export const NARROW = '(max-width: 899px)';
/** The table's side panel is hidden and opens over the table. */
export const NO_SIDE_PANEL = '(max-width: 1199px)';
/** A touch device: no hover, a coarse pointer (phones, tablets). */
export const TOUCH = '(hover: none) and (pointer: coarse)';

/** Whether `query` matches now (false where the window has no matchMedia, e.g. tests). */
export function matches(query: string): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
}

/** Whether `query` matches, updated when the window changes. */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
      const m = window.matchMedia(query);
      m.addEventListener('change', onChange);
      return () => m.removeEventListener('change', onChange);
    },
    () => matches(query),
    () => false,
  );
}

/**
 * The element's inner size in CSS pixels, updated on resize (null until measured). `parent`: its
 * parent's instead, for an element whose own size follows from what is measured.
 */
export function useElementSize(ref: RefObject<HTMLElement | null>, parent = false): { w: number; h: number } | null {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    const el = parent ? ref.current?.parentElement : ref.current;
    if (!el) return;
    const read = () => {
      const w = Math.round(el.clientWidth);
      const h = Math.round(el.clientHeight);
      setSize((s) => (s && s.w === w && s.h === h ? s : { w, h }));
    };
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, parent]);
  return size;
}
