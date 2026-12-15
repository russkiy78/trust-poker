// SPDX-License-Identifier: MIT OR Apache-2.0
// Small shared components.
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Address } from '../../model/types';
import { useI18n } from '../../i18n';
import { Icon } from './Icon';

export function Tip({ text, kbd, wrap, children }: { text: ReactNode; kbd?: string; wrap?: boolean; children: ReactNode }) {
  const id = useId();
  return (
    <span className="tip" aria-describedby={id}>
      {children}
      <span role="tooltip" id={id} className={`tip__bubble${wrap ? ' tip__bubble--wrap' : ''}`}>
        {text}
        {kbd && <span className="kbd">{kbd}</span>}
      </span>
    </span>
  );
}

/**
 * While `open`, Escape or a press outside `ref` calls `close` (header menus). A pointer press, not a
 * mouse press: iOS sends no mouse events for a tap on something that is not clickable.
 */
export function useDismiss(open: boolean, ref: RefObject<HTMLElement | null>, close: () => void) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const on = (e: PointerEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) latest.current();
    };
    document.addEventListener('pointerdown', on);
    document.addEventListener('keydown', on);
    return () => {
      document.removeEventListener('pointerdown', on);
      document.removeEventListener('keydown', on);
    };
  }, [open, ref]);
}

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode; disabled?: boolean }) {
  return (
    <label className="switch">
      <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="switch__track" />
      {label && <span>{label}</span>}
    </label>
  );
}

export function Seg<T extends string | number>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: readonly { value: T; label: ReactNode; disabled?: boolean }[];
  onChange: (v: T) => void;
  label?: string;
}) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={String(o.value)} type="button" aria-pressed={o.value === value} disabled={o.disabled} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Dialog({
  title,
  subtitle,
  onClose,
  children,
  footer,
  size,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'wide' | 'narrow';
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  // Escape calls the latest onClose. Callers pass a new function on every render (the app state
  // changes every few seconds), so it must not be an effect dependency: the effect below would run
  // again and take the focus from the field being typed in (desktop app, wallet export, 2026-12-02).
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close.current();
    window.addEventListener('keydown', onKey);
    // Focus moves into the dialog once, when it opens.
    ref.current?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // A press that starts and ends on the backdrop closes: not a text selection that ends there, and
  // on a touch screen not a tap whose click would land on what lies under a dialog closed sooner.
  const downOnBackdrop = useRef(false);
  return (
    <div
      className="dialog-backdrop"
      onPointerDown={(e) => (downOnBackdrop.current = e.target === e.currentTarget)}
      onClick={(e) => downOnBackdrop.current && e.target === e.currentTarget && onClose()}
    >
      <div className={`dialog${size ? ` dialog--${size}` : ''}`} role="dialog" aria-modal="true" tabIndex={-1} ref={ref}>
        <div className="dialog__head">
          <div>
            <h2>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <button className="btn btn--ghost btn--icon" onClick={onClose} aria-label={t('common.close')}>
            <Icon name="x" />
          </button>
        </div>
        <div className="dialog__body">{children}</div>
        {footer && <div className="dialog__foot">{footer}</div>}
      </div>
    </div>
  );
}

/** 32-bit FNV-1a of a string. */
function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/** Deterministic avatar from an address: 5 × 5 mirrored blocks on a tinted disc. */
export function Identicon({ address, size = 40 }: { address: string; size?: number }) {
  const a = address.toLowerCase();
  const h1 = fnv(a);
  const h2 = fnv(a + ':2');
  const hue = h1 % 360;
  const fg = `hsl(${hue} 62% 62%)`;
  const bg = `hsl(${(hue + 180) % 360} 22% 16%)`;
  const cells: ReactNode[] = [];
  for (let y = 0; y < 5; y++)
    for (let x = 0; x < 3; x++) {
      const bit = ((y * 3 + x) % 2 ? h2 : h1) >>> (y * 3 + x) % 31;
      if (bit & 1) {
        cells.push(<rect key={`${x}-${y}`} x={4 + x * 4} y={4 + y * 4} width={4} height={4} />);
        if (x < 2) cells.push(<rect key={`m${x}-${y}`} x={4 + (4 - x) * 4} y={4 + y * 4} width={4} height={4} />);
      }
    }
  return (
    <svg className="identicon" width={size} height={size} viewBox="0 0 28 28" aria-hidden="true">
      <circle cx="14" cy="14" r="14" fill={bg} />
      <g fill={fg} shapeRendering="crispEdges">
        {cells}
      </g>
    </svg>
  );
}

export const shortAddr = (a: string): string => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function Addr({ address, size = 20, you }: { address: Address; size?: number; you?: boolean }) {
  const { t } = useI18n();
  return (
    <span className="addr">
      <Identicon address={address} size={size} />
      <span className="mono">{shortAddr(address)}</span>
      {you && <span className="badge badge--gold">{t('common.you')}</span>}
    </span>
  );
}

export function CopyButton({ text, small }: { text: string; small?: boolean }) {
  const { t } = useI18n();
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className={`btn btn--ghost${small ? ' btn--sm' : ''}`}
      onClick={() => {
        void globalThis.navigator?.clipboard?.writeText(text).catch(() => {});
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
    >
      <Icon name={done ? 'check' : 'copy'} size={16} />
      {done ? t('common.copied') : t('common.copy')}
    </button>
  );
}

export function Progress({ value, green }: { value: number; green?: boolean }) {
  return (
    <div className={`progress${green ? ' progress--green' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value * 100)}>
      <div className="progress__bar" style={{ width: `${Math.max(0, Math.min(1, value)) * 100}%` }} />
    </div>
  );
}

/** Product mark: a spade inside a rounded shield, drawn in-house. */
export function Logo({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <defs>
        <linearGradient id="logo-g" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#24a368" />
          <stop offset="1" stopColor="#0d5c36" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="15" fill="url(#logo-g)" />
      <path
        fill="#f7f1df"
        d="M32 11s-19 14.2-19 25.6c0 6 4.4 10.4 9.8 10.4 3.8 0 6.8-2 8.2-4.4-.4 4.8-2.6 8.4-6.4 12.4h14.8c-3.8-4-6-7.6-6.4-12.4 1.4 2.4 4.4 4.4 8.2 4.4 5.4 0 9.8-4.4 9.8-10.4C51 25.2 32 11 32 11Z"
      />
      <path fill="none" stroke="#e9bf5b" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" d="m24.5 33.5 5 5 10-10" />
    </svg>
  );
}
