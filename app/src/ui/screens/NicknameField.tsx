// SPDX-License-Identifier: MIT OR Apache-2.0
// Nickname input (docs/CLIENT.md §4.2): the registry's syntax rules checked while typing, then a
// debounced NameRegistry.isAvailable call. Used by the wizard's step 3 and Settings → Nickname.
import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { nameProblem, normalizeNameInput, NAME_MAX, type NameProblem } from '../../live/names';
import type { NameCheck } from '../../port/port';
import { useApp } from '../app/store';
import { Icon } from '../kit/Icon';

export type NameStatus = { kind: 'problem'; problem: NameProblem } | { kind: 'checking' } | { kind: 'checked'; result: NameCheck };

/** Syntax first (no request for an invalid name), then availability 400 ms after typing stops. */
export function useNameStatus(name: string): NameStatus {
  const { port } = useApp();
  const problem = nameProblem(name);
  const [checked, setChecked] = useState<{ name: string; result: NameCheck } | null>(null);
  useEffect(() => {
    if (problem) return;
    let live = true;
    const t = setTimeout(() => {
      void port.commands.checkName(name).then((result) => live && setChecked({ name, result }));
    }, 400);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, problem === null, port]);
  if (problem) return { kind: 'problem', problem };
  return checked?.name === name ? { kind: 'checked', result: checked.result } : { kind: 'checking' };
}

/** A name that may be sent: valid and free (or the check failed: the contract decides then). */
export const nameSendable = (s: NameStatus): boolean => s.kind === 'checked' && (s.result === 'available' || s.result === 'error');

export function NicknameField({ value, onChange, status, label }: { value: string; onChange: (v: string) => void; status: NameStatus; label?: string }) {
  const { t } = useI18n();
  let text: string;
  let state: 'ok' | 'error' | 'checking' | 'hint';
  if (status.kind === 'problem') {
    const p = status.problem;
    state = p.kind === 'empty' ? 'hint' : 'error';
    text =
      p.kind === 'char'
        ? t(p.lookalike ? 'name.err.lookalike' : 'name.err.char', {
            // A look-alike reads as Latin on screen: name its code point too.
            char: p.char === ' ' ? '␠' : p.lookalike ? `${p.char} (U+${p.char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')})` : p.char,
          })
        : p.kind === 'reserved'
          ? t('name.err.reserved', { prefix: p.prefix })
          : t(`name.err.${p.kind}`);
  } else if (status.kind === 'checking') {
    state = 'checking';
    text = t('name.checking');
  } else {
    state = status.result === 'taken' ? 'error' : status.result === 'error' ? 'hint' : 'ok';
    text = t(`name.check.${status.result}`, { name: value });
  }
  return (
    <label className="field name-field">
      <span className="field__label">{label ?? t('name.label')}</span>
      <span className="name-field__row">
        <span className="name-field__at">@</span>
        <input
          className="input mono"
          value={value}
          maxLength={NAME_MAX + 8}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder={t('name.placeholder')}
          onChange={(e) => onChange(normalizeNameInput(e.target.value))}
          data-testid="name-input"
          aria-invalid={state === 'error'}
        />
      </span>
      <span className={`name-field__status name-field__status--${state}`} data-testid="name-status" data-state={state} role="status">
        {state === 'checking' ? <span className="spinner" /> : <Icon name={state === 'ok' ? 'check' : state === 'error' ? 'alert' : 'info'} size={14} />}
        {text}
      </span>
    </label>
  );
}
