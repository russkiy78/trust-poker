// SPDX-License-Identifier: MIT OR Apache-2.0
// Fold / check-call / bet-raise with slider and presets (CLIENT.md §4), keyboard shortcuts F C R A
// (A twice within 2 s for an all-in). No Fold button while checking is free (F then checks). While
// another player is to act: pre-action boxes in the same places (Check/Fold or Fold, Check or
// Call X, Call any), played as soon as the turn comes.
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ALL_IN_CONFIRM_MS,
  SHORTCUTS,
  SLIDER_STEPS,
  allInPress,
  amountToSlider,
  checkCallLabel,
  choiceForKey,
  parseAmountIn,
  presets,
  raiseLabel,
  sliderToAmount,
  toAct,
  type ActCall,
  type Choice,
  type Preset,
  type PresetKey,
  type RaiseRange,
} from '../../betting/betting';
import { preFire, preHolds, preOptions, togglePre, type PreAction, type PreKind, type PreLabel, type Turn, type Waiting } from '../../betting/preAction';
import type { TableSnapshot } from '../../model/snapshot';
import { HandState, NONE } from '../../model/types';
import { useI18n } from '../../i18n';
import type { MsgKey } from '../../i18n/en';
import { useNow } from '../../port/clock';
import { Icon } from '../kit/Icon';
import { Tip } from '../kit/kit';
import { phaseTitle, useWho } from './Center';
import { myBetting, myHandValue, myWaiting } from './view';

const PRESET_KEY: Record<PresetKey, MsgKey> = {
  bb25: 'table.preset.bb25',
  bb3: 'table.preset.bb3',
  bb4: 'table.preset.bb4',
  x25: 'table.preset.x25',
  x3: 'table.preset.x3',
  third: 'table.preset.third',
  half: 'table.preset.half',
  threeQuarters: 'table.preset.threeQuarters',
  pot: 'table.preset.pot',
  allIn: 'table.preset.allIn',
};
/** Multiplier of the × presets, for their tooltip. */
const TIMES: Partial<Record<PresetKey, number>> = { x25: 2.5, x3: 3 };
const PRE_LABEL: Record<PreLabel, MsgKey> = {
  checkFold: 'table.pre.checkFold',
  fold: 'table.pre.fold',
  check: 'table.pre.check',
  call: 'table.pre.call',
  callAllIn: 'table.pre.callAllIn',
  callAny: 'table.pre.callAny',
};
const PRE_TIP: Record<PreLabel, MsgKey> = {
  checkFold: 'table.pre.tip.checkFold',
  fold: 'table.pre.tip.fold',
  check: 'table.pre.tip.check',
  call: 'table.pre.tip.call',
  callAllIn: 'table.pre.tip.call',
  callAny: 'table.pre.tip.callAny',
};

/** Pre-action boxes, one ticked at most, under the Fold, Check/Call and Raise buttons' places. */
function PreActions({ w, pre, bb, onToggle }: { w: Waiting; pre: PreAction | null; bb: bigint; onToggle: (k: PreKind) => void }) {
  const { t, fmt } = useI18n();
  return (
    <div className="actions__row pre" role="group" aria-label={t('table.pre.title')} data-testid="pre-actions">
      {preOptions(w).map((o) => {
        const on = pre?.kind === o.kind;
        return (
          <Tip key={o.kind} text={t(PRE_TIP[o.label])} wrap>
            <button
              type="button"
              role="checkbox"
              aria-checked={on}
              className={`pre__opt pre__opt--${o.kind}${on ? ' pre__opt--on' : ''}`}
              onClick={() => onToggle(o.kind)}
              data-testid={`pre-${o.kind}`}
            >
              <span className="pre__box">{on && <Icon name="check" size={12} />}</span>
              <span>{t(PRE_LABEL[o.label])}</span>
              {o.amount !== undefined && <span className="num pre__amt">{fmt.amount(o.amount, bb)}</span>}
            </button>
          </Tip>
        );
      })}
    </div>
  );
}

/**
 * One size button. A preset outside the legal range is disabled, not hidden, so the buttons keep
 * their places: below the minimum raise (the slider starts there) or above the stack (All-in).
 */
function PresetButton({ p, range, bb, pressed, onPick }: { p: Preset; range: RaiseRange; bb: bigint; pressed: boolean; onPick: () => void }) {
  const { t, fmt } = useI18n();
  const off = p.clamped && p.key !== 'allIn';
  const amount = fmt.amount(p.total, bb);
  const n = TIMES[p.key];
  const tip = off
    ? p.total === range.max
      ? t('table.preset.tip.overStack')
      : t('table.preset.tip.belowMin', { amount: fmt.amount(range.min, bb) })
    : n !== undefined
      ? t('table.preset.tip.x', { n: new Intl.NumberFormat(fmt.locale).format(n), amount })
      : t(range.isBet ? 'table.preset.tip.bet' : 'table.preset.tip.raise', { amount });
  return (
    <Tip text={tip}>
      <button type="button" className="btn btn--sm" disabled={off} aria-pressed={!off && pressed} onClick={onPick} data-testid={`preset-${p.key}`}>
        {t(PRESET_KEY[p.key])}
      </button>
    </Tip>
  );
}

function isTyping(e: KeyboardEvent): boolean {
  const el = e.target as HTMLElement | null;
  const tag = el?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el?.isContentEditable;
}

export function ActionBar({ s, onAct }: { s: TableSnapshot; onAct: (c: ActCall) => void }) {
  const { t, fmt } = useI18n();
  const now = useNow(250);
  const who = useWho(s);
  const b = useMemo(() => myBetting(s), [s]);
  const legal = b?.legal ?? null;
  const range = legal?.raise ?? null;
  const [raiseTo, setRaiseTo] = useState<bigint>(range?.min ?? 0n);
  const [text, setText] = useState('');
  const decisionKey = `${s.hand.handId}:${s.hand.street}:${s.hand.toAct}:${s.hand.currentBet}`;

  /** Wall-clock time of a first A press (keyboard all-in waits for the second). */
  const [armedAt, setArmedAt] = useState<number | null>(null);

  useEffect(() => {
    setRaiseTo(range?.min ?? 0n);
    setText('');
    setArmedAt(null);
  }, [decisionKey, range?.min]);

  const sending = !!s.pending && (s.pending.label === 'act' || s.pending.label === 'fold');

  // Pre-actions (CLIENT.md §4): the ticked box holds for its betting round only (preHolds) and is
  // played once, through the same act() as a click, on the first snapshot of the account's turn.
  const turn: Turn = { tableId: s.tableId, handId: s.hand.handId, street: s.hand.street, currentBet: s.hand.currentBet };
  const waiting = useMemo(() => myWaiting(s), [s]);
  const [pre, setPre] = useState<PreAction | null>(null);
  const preLive = pre && s.hand.state === HandState.Bet && preHolds(pre, turn) ? pre : null;
  const preCall = preLive && legal && !sending ? preFire(preLive, turn, legal) : null;
  /** The turn a pre-action was sent for: never twice for one turn. */
  const preSent = useRef<string | null>(null);
  useEffect(() => {
    if (!pre) return;
    if (!preLive) return void setPre(null);
    if (!legal || sending) return;
    setPre(null);
    if (!preCall || preSent.current === decisionKey) return;
    preSent.current = decisionKey;
    onAct(preCall);
  });
  const submit = (choice: Choice) => {
    if (!legal || sending || preCall) return;
    const call = toAct(choice, legal, raiseTo);
    if (call) onAct(call);
  };

  useEffect(() => {
    if (!legal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || isTyping(e) || document.querySelector('.dialog')) return;
      const c = choiceForKey(e.key);
      if (!c) return;
      e.preventDefault();
      if (c === 'allIn') {
        if (!toAct('allIn', legal, raiseTo)) return;
        const r = allInPress(armedAt, Date.now());
        setArmedAt(r.armedAt);
        if (r.send) submit('allIn');
        return;
      }
      setArmedAt(null);
      submit(c);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const hv = myHandValue(s);
  const handLine = hv && (
    <div className="myhand">
      {t('table.yourHand')}: <b>{t(`hand.${hv.category}` as MsgKey)}</b>
    </div>
  );

  if (!b || !legal) {
    // Not our turn: show whom we wait for.
    const me = s.mySeat !== null ? s.hand.players.find((p) => p.seat === s.mySeat) : undefined;
    const toActSeat = s.hand.state === HandState.Bet && s.hand.toAct !== NONE ? s.hand.players[s.hand.toAct]?.seat : undefined;
    let line: string;
    if (s.mySeat === null) line = t('table.watching.text');
    else if (me?.folded) line = t('table.state.folded');
    else if (toActSeat !== undefined) line = t('table.waitingFor', { who: who(toActSeat) });
    else if (s.hand.state === HandState.Idle) line = s.result ? t('table.result.next') : t('table.nextHand');
    else line = phaseTitle(t, s);
    if (me && (me.folded || me.allIn)) {
      // After a fold the release shares went with the fold: nothing more is owed unless an
      // obligation is still open (same rule as the status pill).
      const owes = me.allIn || s.obligations.some((o) => o.seat === s.mySeat && !o.fulfilled);
      if (!owes)
        return (
          <div className="actions">
            {handLine}
            <div className="stayon stayon--calm" role="status" data-testid="folded-free">
              <Icon name="info" size={18} />
              <div>
                <b>{t('phase.youFolded')}</b>
                <p>{t('phase.youFolded.free')}</p>
              </div>
            </div>
          </div>
        );
      return (
        <div className="actions">
          {handLine}
          <div className="stayon" role="status">
            <Icon name="alert" size={18} />
            <div>
              <b>{t('stay.title')}</b>
              <p>{t('stay.text')}</p>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div className="actions">
        {handLine}
        <div className={`actions__wait${waiting ? ' actions__wait--slim' : ''}`}>
          <Icon name={s.mySeat === null ? 'eye' : 'clock'} size={18} />
          {s.mySeat === null ? <b>{t('table.watching')}</b> : null}
          <span>{line}</span>
        </div>
        {waiting && <PreActions w={waiting} pre={preLive} bb={s.table.params.bigBlind} onToggle={(k) => setPre(togglePre(preLive, k, turn))} />}
      </div>
    );
  }

  // A ticked pre-action is being played: no buttons for the moment before it is sent.
  if (sending || preCall) {
    return (
      <div className="actions">
        {handLine}
        <div className="actions__wait" role="status" data-testid="action-sending">
          <span className="spinner" style={{ color: 'var(--gold)' }} />
          <span>{s.pending?.label === 'fold' && s.work ? t('table.foldProving') : t('table.sending')}</span>
        </div>
      </div>
    );
  }
  const left = Number(s.hand.deadline) - now;
  const cc = checkCallLabel(legal);
  const rl = range ? raiseLabel(range, raiseTo) : null;
  const ps = range ? presets(b.ctx, range) : [];
  const note = !range
    ? !b.ctx.opponentsCanAct
      ? t('table.raiseNobody')
      : !b.ctx.raiseOpen && legal.call
        ? t('table.raiseClosed')
        : null
    : range.shortAllInOnly
      ? t('table.shortAllIn')
      : null;
  const bb = s.table.params.bigBlind;
  const armed = armedAt !== null && Date.now() - armedAt <= ALL_IN_CONFIRM_MS;

  return (
    <div className="actions">
      <div className="row">
        {handLine}
        <span className={`yourturn${left <= 10 ? ' yourturn--urgent' : ''}`}>
          <span className="dot dot--pulse" />
          {t('table.yourTurn')} · <span className="num">{fmt.clock(left)}</span>
          {left <= 10 && <span>· {legal.check ? t('table.autoCheck', { s: Math.max(0, Math.ceil(left)) }) : t('table.autoFold', { s: Math.max(0, Math.ceil(left)) })}</span>}
        </span>
      </div>
      {range && !range.shortAllInOnly && (
        <div className="raise">
          <div className="raise__presets">
            {ps.map((p) => (
              <PresetButton key={p.key} p={p} range={range} bb={bb} pressed={raiseTo === p.total} onPick={() => (setRaiseTo(p.total), setText(''))} />
            ))}
          </div>
          <input
            className="raise__slider"
            type="range"
            min={0}
            max={SLIDER_STEPS}
            step={1}
            value={amountToSlider(raiseTo, range)}
            aria-label={t('table.act.raiseTo')}
            onChange={(e) => {
              setRaiseTo(sliderToAmount(Number(e.target.value), range, b.ctx.step));
              setText('');
            }}
          />
          <input
            className="input raise__input num"
            inputMode="decimal"
            aria-label={t('table.act.raiseTo')}
            value={text || fmt.amountInput(raiseTo, bb)}
            onChange={(e) => {
              setText(e.target.value);
              // Typed in the unit the player chose (dollars or big blinds).
              const v = parseAmountIn(e.target.value, { ...range, min: 0n }, fmt.bbMode ? bb : null);
              if (v !== null) setRaiseTo(v < range.min ? range.min : v);
            }}
            onBlur={() => setText('')}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit('raise');
            }}
          />
        </div>
      )}
      {note && (
        <div className="raise__note">
          <Icon name="info" size={14} />
          {note}
        </div>
      )}
      {armed && (
        <div className="raise__note raise__note--warn" role="status" data-testid="allin-armed">
          <Icon name="alert" size={14} />
          {t('table.allInAgain')}
        </div>
      )}
      <div className="actions__row">
        {/* No Fold while checking is free; F then checks (betting.ts toAct). */}
        {!legal.check && (
          <Tip text={t('table.act.fold')} kbd={SHORTCUTS.fold}>
            <button className="abtn abtn--fold" onClick={() => submit('fold')} aria-keyshortcuts="F">
              <span className="kbd">F</span>
              {t('table.act.fold')}
            </button>
          </Tip>
        )}
        {cc && (
          <Tip text={cc.kind === 'check' ? t('table.act.check') : t('table.act.call')} kbd={SHORTCUTS.checkCall}>
            <button className="abtn abtn--call" onClick={() => submit('checkCall')} aria-keyshortcuts={cc.kind === 'check' ? 'C F' : 'C'}>
              <span className="kbd">C</span>
              {cc.kind === 'check' ? t('table.act.check') : cc.kind === 'call' ? t('table.act.call') : t('table.act.callAllIn')}
              {cc.kind !== 'check' && <span className="abtn__amt num">{fmt.amount(cc.amount, bb)}</span>}
            </button>
          </Tip>
        )}
        {range && rl && (
          <Tip text={`${t('table.act.raise')} · ${t('table.minRaise', { amount: fmt.amount(range.min, bb) })}`} kbd={rl.kind === 'allIn' ? SHORTCUTS.allIn : SHORTCUTS.raise}>
            <button className="abtn abtn--raise" onClick={() => submit(rl.kind === 'allIn' ? 'allIn' : 'raise')} aria-keyshortcuts="R A">
              <span className="kbd">{rl.kind === 'allIn' ? 'A' : 'R'}</span>
              {rl.kind === 'allIn' ? t('table.act.allIn') : rl.kind === 'bet' ? t('table.act.betAmount') : t('table.act.raiseTo')}
              <span className="abtn__amt num">{fmt.amount(rl.total, bb)}</span>
            </button>
          </Tip>
        )}
      </div>
    </div>
  );
}
