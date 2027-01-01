// SPDX-License-Identifier: MIT OR Apache-2.0
// Create a table with every TableParams field (PROTOCOL.md §4.1, §4.4: name, bots and chat included);
// private → invite link.
import { openTable } from '../tableWindow';
import { useState } from 'react';
import {
  DYNAMIC_PENALTIES,
  NAME_MAX_CHARS,
  TIMEOUT_RANGES,
  defaultForm,
  dynamicBondMin,
  dynamicPenaltyAllowed,
  nameChars,
  toParams,
  validateForm,
  withoutBots,
  type TableForm,
} from '../../model/tableParams';
import { TableMode, type Timeouts } from '../../model/types';
import { useI18n } from '../../i18n';
import type { MsgKey } from '../../i18n/en';
import type { CreatedTable } from '../../port/port';
import { useApp } from '../app/store';
import { Icon } from '../kit/Icon';
import { CopyButton, Dialog, Seg, Switch } from '../kit/kit';
import { MoneyInput } from './MoneyForms';
import { RulesFields } from './TableRules';

const TIMEOUT_LABEL: Record<keyof Timeouts, MsgKey> = {
  keyGen: 'create.t.keyGen',
  shuffleRound: 'create.t.shuffle',
  dealHole: 'create.t.deal',
  action: 'create.t.action',
  reveal: 'create.t.reveal',
};

const STAKES: bigint[] = [2n, 10n, 20n, 50n, 100n, 200n];

function ChipInput({ label, value, onChange, bb, invalid, hint }: { label: string; value: bigint; onChange: (v: bigint) => void; bb?: bigint; invalid?: boolean; hint?: string }) {
  const { t, fmt } = useI18n();
  return (
    <label className="field">
      <span className="field__label">{label}</span>
      <div className="row">
        <MoneyInput label={label} value={value} onChange={(v) => onChange(v ?? 0n)} invalid={invalid} />
        {bb !== undefined && bb > 0n && <span className="field__hint num">{t('create.inBB', { n: fmt.num(value / bb) })}</span>}
      </div>
      {hint && <span className="field__hint">{hint}</span>}
    </label>
  );
}

function NumInput({ label, value, onChange, invalid, hint }: { label: string; value: number; onChange: (v: number) => void; invalid?: boolean; hint?: string }) {
  return (
    <label className="field">
      <span className="field__label">{label}</span>
      <input className={`input num${invalid ? ' input--invalid' : ''}`} inputMode="numeric" value={String(value)} onChange={(e) => onChange(Number(e.target.value.replace(/\D/g, '') || 0))} />
      {hint && <span className={invalid ? 'field__error' : 'field__hint'}>{hint}</span>}
    </label>
  );
}

/** Beta defaults (CLIENT.md §4): resilient for 3+ seats, a private (invite-only) table. */
export function CreateTableDialog({ onClose, initialPrivate = true }: { onClose: () => void; initialPrivate?: boolean }) {
  const { t, fmt } = useI18n();
  const { state, port } = useApp();
  const [f, setF] = useState<TableForm>(() => defaultForm(20n, 6));
  const [isPrivate, setPrivate] = useState(initialPrivate);
  const [created, setCreated] = useState<CreatedTable | null>(null);
  const [busy, setBusy] = useState(false);
  // A private table admits no bots; the numbers chosen come back when it is opened to anyone again.
  const form = isPrivate ? withoutBots(f) : f;
  const errors = validateForm(form);
  const valid = Object.keys(errors).length === 0;
  const set = (patch: Partial<TableForm>) => setF((x) => ({ ...x, ...patch }));
  // A pot penalty needs a bond of a quarter of the maximum buy-in (§4.1): raised with it.
  const withDynamicBond = (x: TableForm): TableForm => (x.dynamicPenalty !== 0 && x.bond < dynamicBondMin(x.maxBuyIn) ? { ...x, bond: dynamicBondMin(x.maxBuyIn) } : x);
  const setStakes = (bb: bigint) =>
    setF((x) =>
      withDynamicBond({
        ...defaultForm(bb, x.maxSeats),
        mode: x.mode,
        timeouts: x.timeouts,
        strikeLimit: x.strikeLimit,
        strikeDecayHands: x.strikeDecayHands,
        maxSitOutMinutes: x.maxSitOutMinutes,
        name: x.name,
        maxMediumBots: x.maxMediumBots,
        maxStrongBots: x.maxStrongBots,
        chat: x.chat,
        dynamicPenalty: x.dynamicPenalty,
      }),
    );
  // Fewer seats can leave the bot limits too high: keep at least one seat for a person (§4.1).
  // Two seats deal strict hands only: no pot penalty.
  const setSeats = (n: number) =>
    setF((x) => {
      const strong = Math.min(x.maxStrongBots, n - 1);
      return { ...x, maxSeats: n, maxStrongBots: strong, maxMediumBots: Math.min(x.maxMediumBots, n - 1 - strong), ...(n === 2 ? { dynamicPenalty: 0 } : {}) };
    });

  if (created) {
    return (
      <Dialog
        title={t('create.created', { id: String(created.tableId) })}
        onClose={onClose}
        footer={
          <>
            <button className="btn btn--ghost" onClick={onClose}>
              {t('common.close')}
            </button>
            <button
              className="btn btn--primary"
              data-testid="open-created"
              onClick={() => {
                onClose();
                openTable(created.tableId, { desktop: state.shell === 'desktop' });
              }}
            >
              {t('create.open')}
            </button>
          </>
        }
      >
        <div className="created">
          <div className="created__icon">
            <Icon name="check" size={24} />
          </div>
          <p className="dim">{t('create.created.text')}</p>
          {created.invite && (
            <div className="stack">
              <div className="section-title" style={{ margin: 0 }}>
                {t('invite.title')}
              </div>
              <div className="invite-box">
                <Icon name="link" size={16} />
                <code data-testid="invite-link">{created.invite}</code>
                <CopyButton text={created.invite} small />
              </div>
              <p className="field__hint">{t('invite.text')}</p>
              <div className="row">
                <button
                  className="btn btn--sm"
                  onClick={async () => {
                    try {
                      setCreated({ ...created, invite: await port.commands.rotateInvite(created.tableId) });
                    } catch {
                      // the port shows the error
                    }
                  }}
                >
                  <Icon name="refresh" size={15} />
                  {t('invite.rotate')}
                </button>
              </div>
              <div className="callout callout--info">
                <Icon name="info" />
                <span>{t('invite.note')}</span>
              </div>
            </div>
          )}
        </div>
      </Dialog>
    );
  }

  const err = (k: keyof typeof errors) => !!errors[k];
  return (
    <Dialog
      title={t('create.title')}
      subtitle={t('create.subtitle')}
      onClose={onClose}
      size="wide"
      footer={
        <>
          <span className="muted num grow">
            {t('create.summary', { seats: f.maxSeats, sb: fmt.chips(f.smallBlind), bb: fmt.chips(f.bigBlind), min: fmt.chips(f.minBuyIn), max: fmt.chips(f.maxBuyIn) })}
          </span>
          <button className="btn btn--ghost" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            className="btn btn--primary"
            disabled={!valid || busy}
            data-testid="create-submit"
            onClick={async () => {
              setBusy(true);
              try {
                setCreated(await port.commands.createTable(toParams(form), isPrivate));
              } catch {
                // the port shows the error
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <span className="spinner" />}
            {t('create.submit')}
          </button>
        </>
      }
    >
      <label className="field" style={{ marginBottom: 14 }}>
        <span className="field__label">{t('create.name')}</span>
        <input className={`input${errors.name ? ' input--invalid' : ''}`} value={f.name} placeholder={t('create.name.placeholder')} onChange={(e) => set({ name: e.target.value })} data-testid="create-name" />
        <span className={errors.name ? 'field__error' : 'field__hint'}>{errors.name ? t('create.err.name', { max: NAME_MAX_CHARS }) : t('create.name.hint', { n: nameChars(f.name), max: NAME_MAX_CHARS })}</span>
      </label>
      <div className="form-grid">
        <div className="field">
          <span className="field__label">{t('create.seats')}</span>
          <Seg
            label={t('create.seats')}
            value={f.maxSeats}
            onChange={setSeats}
            options={[2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({ value: n, label: String(n) }))}
          />
        </div>
        <div className="field seg-wrap">
          <span className="field__label">{t('create.blinds')}</span>
          <Seg
            label={t('create.blinds')}
            value={STAKES.includes(f.bigBlind) ? f.bigBlind.toString() : ''}
            onChange={(v) => setStakes(BigInt(v))}
            options={STAKES.map((bb) => ({ value: bb.toString(), label: `${fmt.chips(bb / 2n > 0n ? bb / 2n : 1n)}/${fmt.chips(bb)}` }))}
          />
        </div>
        <ChipInput label={t('create.sb')} value={f.smallBlind} onChange={(v) => set({ smallBlind: v })} invalid={err('blinds')} />
        <ChipInput label={t('create.bb')} value={f.bigBlind} onChange={(v) => set({ bigBlind: v })} invalid={err('blinds')} />
        <ChipInput label={t('create.minBuyIn')} value={f.minBuyIn} onChange={(v) => set({ minBuyIn: v })} bb={f.bigBlind} invalid={err('buyIn')} />
        <ChipInput label={t('create.maxBuyIn')} value={f.maxBuyIn} onChange={(v) => set({ maxBuyIn: v })} bb={f.bigBlind} invalid={err('buyIn') || err('maxBuyIn')} />
      </div>
      {(errors.blinds || errors.buyIn || errors.maxBuyIn) && (
        <p className="field__error" style={{ marginTop: 8 }}>
          {errors.blinds ? t('create.err.blinds') : errors.buyIn ? t('create.err.buyin') : t('create.err.max')}
        </p>
      )}
      <div style={{ marginTop: 14 }}>
        <ChipInput
          label={t('create.bond')}
          value={f.bond}
          onChange={(v) => set({ bond: v })}
          bb={f.bigBlind}
          invalid={err('bond')}
          hint={errors.bond === 'dynamic' ? t('create.err.bondDynamic', { min: fmt.chips(dynamicBondMin(f.maxBuyIn)) }) : t('create.bond.hint')}
        />
      </div>

      <div className="section-title">{t('create.mode')}</div>
      <div className="choice" data-testid="create-mode">
        <button type="button" className="choice__opt" aria-pressed={f.mode === TableMode.Resilient && f.maxSeats > 2} disabled={f.maxSeats === 2} onClick={() => set({ mode: TableMode.Resilient })}>
          <b>
            <Icon name="users" size={16} />
            {t('create.mode.resilient')}
            {f.maxSeats > 2 && <span className="badge badge--gold">{t('create.recommended')}</span>}
          </b>
          <span>{f.maxSeats === 2 ? t('create.mode.huNote') : t('create.mode.resilient.text')}</span>
        </button>
        <button type="button" className="choice__opt" aria-pressed={f.mode === TableMode.Strict || f.maxSeats === 2} onClick={() => set({ mode: TableMode.Strict, dynamicPenalty: 0 })}>
          <b>
            <Icon name="shield" size={16} />
            {t('create.mode.strict')}
          </b>
          <span>{t('create.mode.strict.text')}</span>
        </button>
      </div>

      <div className="section-title">{t('create.dynamic')}</div>
      <div className="field" data-testid="create-dynamic">
        <Seg
          label={t('create.dynamic')}
          value={f.dynamicPenalty}
          onChange={(v) => setF((x) => withDynamicBond({ ...x, dynamicPenalty: v }))}
          options={DYNAMIC_PENALTIES.map((a) => ({
            value: a as number,
            label: a === 0 ? t('common.off') : `${a}%`,
            disabled: a !== 0 && !dynamicPenaltyAllowed(f),
          }))}
        />
        <span className="field__hint">{dynamicPenaltyAllowed(f) ? t('create.dynamic.text') : t('create.dynamic.resilientOnly')}</span>
      </div>

      <div className="section-title">{t('table.info.privacy')}</div>
      <div className="toggle-row">
        <div>
          <b className="row" style={{ gap: 8 }}>
            <Icon name="lock" size={16} />
            {t(isPrivate ? 'create.private' : 'create.public')}
            {isPrivate && <span className="badge badge--gold">{t('create.recommended')}</span>}
          </b>
          <p>{t(isPrivate ? 'create.private.text' : 'create.public.text')}</p>
        </div>
        <span data-testid="create-private">
          <Switch checked={isPrivate} onChange={setPrivate} />
        </span>
      </div>

      <div className="section-title">{t('rules.dialog.title')}</div>
      <p className="field__hint" style={{ marginTop: -4 }}>
        {t(isPrivate ? 'rules.hostCanChange' : 'rules.fixed')}
      </p>
      <RulesFields
        maxSeats={form.maxSeats}
        isPrivate={isPrivate}
        value={{ maxMediumBots: form.maxMediumBots, maxStrongBots: form.maxStrongBots, chat: form.chat }}
        onChange={(r) => set(isPrivate ? { chat: r.chat } : r)}
      />

      <div className="callout callout--info" data-testid="create-costs">
        <Icon name="info" />
        <span>
          {t('cost.createTable')} {t('cost.hand')}
        </span>
      </div>
      <details className="adv">
        <summary>
          <Icon name="chevronRight" size={16} />
          {t('create.advanced')}
        </summary>
        <div>
          <div className="section-title" style={{ marginTop: 4 }}>
            {t('create.timeouts')}
          </div>
          <div className="form-grid form-grid--3">
            {(Object.keys(TIMEOUT_RANGES) as (keyof Timeouts)[]).map((k) => (
              <NumInput
                key={k}
                label={t(TIMEOUT_LABEL[k])}
                value={f.timeouts[k]}
                invalid={!!errors[`timeout.${k}`]}
                hint={t(errors[`timeout.${k}`] ? 'create.err.range' : 'create.range', { min: TIMEOUT_RANGES[k].min, max: TIMEOUT_RANGES[k].max })}
                onChange={(v) => set({ timeouts: { ...f.timeouts, [k]: v } })}
              />
            ))}
          </div>
          <div className="section-title">{t('create.penalties')}</div>
          <div className="form-grid form-grid--3">
            <ChipInput label={t('create.p.pre')} value={f.penalties.pre} bb={f.bigBlind} invalid={err('penalties')} onChange={(v) => set({ penalties: { ...f.penalties, pre: v } })} />
            <ChipInput label={t('create.p.deal')} value={f.penalties.deal} bb={f.bigBlind} invalid={err('penalties')} onChange={(v) => set({ penalties: { ...f.penalties, deal: v } })} />
            <ChipInput label={t('create.p.mid')} value={f.penalties.mid} bb={f.bigBlind} invalid={err('penalties')} onChange={(v) => set({ penalties: { ...f.penalties, mid: v } })} />
          </div>
          {errors.penalties && <p className="field__error">{t('create.err.penalty')}</p>}
          <div className="form-grid form-grid--3" style={{ marginTop: 14 }}>
            <NumInput label={t('create.strikeLimit')} value={f.strikeLimit} invalid={err('strikes')} {...(err('strikes') ? { hint: t('create.err.positive') } : {})} onChange={(v) => set({ strikeLimit: v })} />
            <NumInput label={t('create.strikeDecay')} value={f.strikeDecayHands} invalid={err('strikes')} onChange={(v) => set({ strikeDecayHands: v })} />
            <NumInput label={t('create.maxSitOut')} value={f.maxSitOutMinutes} invalid={err('sitOut')} {...(err('sitOut') ? { hint: t('create.err.positive') } : {})} onChange={(v) => set({ maxSitOutMinutes: v })} />
          </div>
        </div>
      </details>
    </Dialog>
  );
}
