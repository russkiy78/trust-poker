// SPDX-License-Identifier: MIT OR Apache-2.0
// Table screen (TEST_UI.md §4.2, §5): header, automation switches, seats, board,
// own hand, controls, obligations, showdown, log, developer panel.
import { useEffect, useState } from 'react';
import { isAddress, type Address, type Hex } from 'viem';
import { ANVIL_KEYS } from '@trust-poker/core';
import { iBankAbi } from '@trust-poker/core';
import { dollarsInput, parseDollars } from '@trust-poker/core';
import { seatKeyPair, signInvite } from '@trust-poker/core';
import { actArgs, buildFoldCall, buildJoinCall } from '@trust-poker/core';
import type { Snapshot } from '@trust-poker/core';
import {
  Action,
  HandState,
  NONE,
  ObligationKind,
  RedealStep,
  SeatStatus,
  Street,
  TableMode,
  enumName,
  sameAddress,
  type HandPlayerView,
  type HandView,
} from '@trust-poker/core';
import { DEFAULT_SWITCHES, type Switches } from '@trust-poker/core';
import { CardTable, holeIndices } from '@trust-poker/core';
import { fromChainPoint, openCard } from '@trust-poker/core';
import { DevPanel } from './DevPanel';
import { useEnv } from './env';
import { card, chips, shortAddr } from './format';
import { executorContext, useAutomation, useChainNow, useCrypto, usePrivateState, useTableData, type Automation, type PrivateState } from './hooks';
import { loadInviteKey } from './Lobby';
import { log } from './log';
import { LogView } from './LogView';

const SWITCH_KEY = 'trust-poker.switches';

function useSwitches(): [Switches, (s: Switches) => void] {
  const [s, setS] = useState<Switches>(() => {
    try {
      return { ...DEFAULT_SWITCHES, ...(JSON.parse(sessionStorage.getItem(SWITCH_KEY) ?? '{}') as Partial<Switches>) };
    } catch {
      return DEFAULT_SWITCHES;
    }
  });
  const set = (v: Switches) => {
    setS(v);
    try {
      sessionStorage.setItem(SWITCH_KEY, JSON.stringify(v));
    } catch {
      // ignore
    }
  };
  return [s, set];
}

function playerLabel(addr: string): string {
  const i = ANVIL_KEYS.findIndex((k) => sameAddress(k.address, addr));
  return i >= 0 ? `Player ${i + 1}` : shortAddr(addr);
}

function SwitchBar({ s, set }: { s: Switches; set: (s: Switches) => void }) {
  const items: [keyof Switches, string][] = [
    ['autoProtocol', 'Auto protocol'],
    ['autoReveal', 'Auto reveal at showdown'],
    ['autoStart', 'Auto start'],
    ['autoSettle', 'Auto settle'],
    ['offline', 'Offline'],
  ];
  return (
    <div className="switches">
      {items.map(([k, label]) => (
        <label key={k} className={k === 'offline' && s.offline ? 'bad' : ''}>
          <input type="checkbox" checked={s[k]} onChange={(e) => set({ ...s, [k]: e.target.checked })} /> {label}
        </label>
      ))}
    </div>
  );
}

function Seats({ snap, priv }: { snap: Snapshot; priv: PrivateState }) {
  const { table, hand } = snap;
  const inHand = hand.state !== HandState.Idle;
  const byseat = new Map<number, [number, HandPlayerView]>(hand.players.map((p, i) => [p.seat, [i, p]]));
  return (
    <section>
      <h3>Seats</h3>
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Player</th>
            <th>Stack</th>
            <th>Bond</th>
            <th>Status</th>
            <th>Strikes</th>
            <th>Pos</th>
            {inHand && (
              <>
                <th>In pot</th>
                <th>Street</th>
                <th>Hand status</th>
                <th>Flags</th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {table.seats.slice(0, table.params.maxSeats).map((s, i) => {
            const hp = byseat.get(i);
            const empty = s.status === SeatStatus.Empty;
            const pos = [
              inHand && hand.buttonSeat === i ? 'BTN' : '',
              inHand && hand.sbSeat === i ? 'SB' : '',
              inHand && hand.bbSeat === i ? 'BB' : '',
            ].filter(Boolean);
            return (
              <tr key={i} className={i === priv.seat ? 'me' : ''}>
                <td>{i}</td>
                <td>
                  {empty ? '—' : playerLabel(s.owner)}
                  {!empty && !sameAddress(s.owner, s.operator) && <span className="muted"> via {shortAddr(s.operator)}</span>}
                </td>
                <td>{empty ? '' : chips(s.stack)}</td>
                <td>{empty ? '' : chips(s.bond)}</td>
                <td>
                  {empty ? 'empty' : s.status === SeatStatus.Ready ? 'ready' : 'sitting out'}
                  {s.leaveRequested && ' (leaving)'}
                  {s.sitOutNext && ' (sit out next)'}
                </td>
                <td>{empty ? '' : s.strikes}</td>
                <td>{pos.join(' ')}</td>
                {inHand && (
                  <>
                    <td>{hp ? chips(hp[1].contribution) : ''}</td>
                    <td>{hp ? chips(hp[1].streetAmount) : ''}</td>
                    <td>
                      {hp ? (hp[1].folded ? 'folded' : hp[1].allIn ? 'all-in' : 'active') : ''}
                      {hp && hand.state === HandState.Bet && hand.toAct === hp[0] && <b> ← to act</b>}
                    </td>
                    <td>{hp ? [hp[1].released && 'released', !hp[1].holder && 'not a key holder', hp[1].penalized && 'penalized', hp[1].acted && 'acted'].filter(Boolean).join(', ') : ''}</td>
                  </>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

function Board({ snap }: { snap: Snapshot }) {
  return (
    <section>
      <h3>Board</h3>
      <p className="cards">{snap.hand.board.map((id, i) => <span key={i}>{card(id)}</span>)}</p>
      <p>
        Pot {chips(snap.hand.pot)} <span className="muted">(contributions only; penalties wait in the hand's penalty pool and are shared at its end — §10.4)</span>
      </p>
    </section>
  );
}

function MyHand({ snap, priv }: { snap: Snapshot; priv: PrivateState }) {
  const { mock } = useEnv();
  let body: React.ReactNode;
  if (priv.seat === null) body = 'not seated';
  else if (priv.rosterIndex === null || snap.hand.state === HandState.Idle) body = 'not in a hand';
  else if (snap.hand.state < HandState.Bet) body = `waiting for the deal (${enumName(HandState, snap.hand.state)})`;
  else if (mock) body = 'mock mode: no ciphertexts to decrypt';
  else if (priv.ownCards.length === 0) body = 'reading cards…';
  else
    body = (
      <span className="cards">
        {priv.ownCards.map((c) => (
          <span key={c.index}>{c.cardId ? card(c.cardId) : `waiting for shares (${c.have} of ${c.need})`}</span>
        ))}
      </span>
    );
  return (
    <section>
      <h3>My hand</h3>
      <p>{body}</p>
    </section>
  );
}

/**
 * Bank (PROTOCOL §3.1, TokenBank): the owner's free chips, deposit (TestDollar → chips) and withdraw
 * (free chips → native at an address, default the owner). Amounts in dollars: one chip = $0.01.
 */
function BankControls({ snap }: { snap: Snapshot }) {
  const env = useEnv();
  const [depositText, setDepositText] = useState('10');
  const [withdrawText, setWithdrawText] = useState('');
  const [withdrawTo, setWithdrawTo] = useState('');
  const [free, setFree] = useState<bigint | null>(null);
  const owner = env.identity.owner.address;
  const bank = env.deployment?.kind === 'deployed' ? env.deployment.file.bank : null;
  const disabled = env.mock || !bank;
  const tip = disabled ? 'needs the deployed bank' : '';

  // Re-read the free balance on every new snapshot block (deposits, joins, leaves all move it).
  useEffect(() => {
    if (!bank) return;
    let live = true;
    void env.clients.publicClient.readContract({ address: bank, abi: iBankAbi, functionName: 'balanceOf', args: [owner] }).then(
      (v) => live && setFree(v as bigint),
      () => live && setFree(null),
    );
    return () => {
      live = false;
    };
  }, [env.clients, bank, owner, snap.blockNumber]);

  const amountOf = (text: string, what: string): bigint | null => {
    const v = parseDollars(text);
    if (v === null || v === 0n) log.add({ kind: 'error', text: `${what}: "${text}" is not a positive dollar amount (at most two decimals)` });
    return v === null || v === 0n ? null : v;
  };
  const deposit = () => {
    const chips = amountOf(depositText, 'deposit');
    if (chips !== null) void env.deposit(chips).catch(() => {});
  };
  const withdraw = () => {
    const chips = amountOf(withdrawText, 'withdraw');
    const to = withdrawTo.trim() || owner;
    if (!isAddress(to)) {
      log.add({ kind: 'error', text: `withdraw: "${to}" is not an address` });
      return;
    }
    if (chips !== null) void env.withdraw(to as Address, chips).catch(() => {});
  };
  return (
    <section>
      <h3>Bank</h3>
      <p>
        Free: {free === null ? '…' : `$${dollarsInput(free)} (${chips(free)} chips)`}
        {' · '}$<input size={7} inputMode="decimal" value={depositText} onChange={(e) => setDepositText(e.target.value)} />{' '}
        <button disabled={disabled} title={tip} onClick={deposit}>
          Deposit
        </button>
        {' · '}$<input size={7} inputMode="decimal" placeholder={free === null ? '' : dollarsInput(free)} value={withdrawText} onChange={(e) => setWithdrawText(e.target.value)} />{' '}
        to <input size={14} placeholder={shortAddr(owner)} title={`empty: the owner ${owner}`} value={withdrawTo} onChange={(e) => setWithdrawTo(e.target.value)} />{' '}
        <button disabled={disabled} title={tip} onClick={withdraw}>
          Withdraw
        </button>
      </p>
    </section>
  );
}

function SeatControls({ snap, priv, invite }: { snap: Snapshot; priv: PrivateState; invite: Hex | null }) {
  const env = useEnv();
  const [buyIn, setBuyIn] = useState(snap.table.params.minBuyIn.toString());
  const [topUp, setTopUp] = useState('0');
  const [joinSeat, setJoinSeat] = useState<number | undefined>(undefined);
  const c = useCrypto();
  const disabled = env.mock;
  const tip = env.mock ? 'needs the deployed core' : '';
  const send = (fn: string, args: unknown[]) => void env.sendCore(fn, args).catch(() => {});
  const tableId = snap.tableId;

  if (priv.seat === null) {
    const free = snap.table.seats.flatMap((s, i) => (i < snap.table.params.maxSeats && s.status === SeatStatus.Empty ? [i] : []));
    const target = joinSeat ?? free[0];
    const join = async () => {
      if (!c || !env.master || !env.core || env.deployment?.kind !== 'deployed' || target === undefined) return;
      const owner = env.identity.owner.address;
      const table = { chainId: BigInt(env.chainId), core: env.core, owner };
      try {
        const amount = BigInt(buyIn || '0');
        const balance = (await env.clients.publicClient.readContract({
          address: env.deployment.file.bank,
          abi: iBankAbi,
          functionName: 'balanceOf',
          args: [owner],
        })) as bigint;
        const need = amount + snap.table.params.bond;
        if (balance < need) await env.deposit(need - balance);
        const inviteSig: Hex = invite ? await signInvite(invite, table.chainId, env.core, tableId, owner) : '0x';
        const seatKey = seatKeyPair(c, env.master, { ...table, tableId, seat: target });
        const call = await buildJoinCall({ crypto: c, prover: env.prover }, { tableId, seat: target, buyIn: amount, seatKey, table, inviteSig });
        if (call.note) log.add({ kind: 'info', text: call.note });
        await env.sendCore(call.functionName, call.args, `join seat ${target}`);
      } catch (e) {
        log.add({ kind: 'error', text: `join: ${(e as Error).message.split('\n')[0]}` });
      }
    };
    return (
      <section>
        <h3>Seat</h3>
        <p>
          Seat{' '}
          <select value={target ?? ''} onChange={(e) => setJoinSeat(Number(e.target.value))}>
            {free.map((i) => (
              <option key={i} value={i}>
                {i}
              </option>
            ))}
          </select>{' '}
          buy-in <input type="number" value={buyIn} onChange={(e) => setBuyIn(e.target.value)} />{' '}
          <button disabled={disabled || target === undefined || !c || !env.master} title={tip} onClick={() => void join()}>
            Join
          </button>
          {invite && <span className="muted"> · invite key present</span>}
          {!invite && snap.table.inviteSigner !== '0x0000000000000000000000000000000000000000' && (
            <span className="warn"> · private table: open the invite link</span>
          )}
        </p>
        <p className="muted">
          Join first deposits the missing chips (buy-in + bond less the free balance; 0.01 TestDollar each, minted if the owner lacks them) from the owner, then proves the seat key (Schnorr key proof, PROTOCOL §2.2) that receives the other players' escrow shares (§6.13).
        </p>
      </section>
    );
  }
  return (
    <section>
      <h3>Seat {priv.seat}</h3>
      <p>
        <button disabled={disabled} title={tip} onClick={() => send('leaveTable', [tableId])}>Leave</button>{' '}
        <button disabled={disabled} title={tip} onClick={() => send('sitOut', [tableId])}>Sit out</button>{' '}
        <button disabled={disabled} title={tip} onClick={() => send('sitIn', [tableId])}>Sit in</button>{' '}
        <button disabled={disabled} title={tip} onClick={() => send('postToEnter', [tableId, true])}>Post to enter</button>{' '}
        <button disabled={disabled} title={tip} onClick={() => send('postToEnter', [tableId, false])}>Wait for BB</button>{' '}
        <input type="number" value={topUp} onChange={(e) => setTopUp(e.target.value)} />
        <button disabled={disabled} title={tip} onClick={() => send('topUp', [tableId, BigInt(topUp || '0')])}>Top up</button>{' '}
        <button disabled={disabled} title={tip} onClick={() => send('topUpBond', [tableId])}>Top up bond</button>
      </p>
    </section>
  );
}

function BettingControls({ snap, priv, switches }: { snap: Snapshot; priv: PrivateState; switches: Switches }) {
  const env = useEnv();
  const c = useCrypto();
  const { hand, table } = snap;
  const me = priv.rosterIndex !== null ? hand.players[priv.rosterIndex] : undefined;
  const myTurn = hand.state === HandState.Bet && priv.rosterIndex !== null && hand.toAct === priv.rosterIndex;
  const stack = priv.seat !== null ? table.seats[priv.seat]!.stack : 0n;
  const street = me?.streetAmount ?? 0n;
  const maxTo = street + stack;
  const minTo = hand.currentBet + hand.raiseIncrement < maxTo ? hand.currentBet + hand.raiseIncrement : maxTo;
  const [raiseTo, setRaiseTo] = useState('');
  const [busy, setBusy] = useState('');
  useEffect(() => setRaiseTo(minTo.toString()), [minTo]);
  if (!myTurn || !me) return null;
  const toCall = hand.currentBet > street ? (hand.currentBet - street < stack ? hand.currentBet - street : stack) : 0n;
  // §7.3: raising needs raiseOpen and chips above the call; a raise below the minimum is only legal all-in.
  const canRaise = me.raiseOpen && maxTo > hand.currentBet;
  const blocked = env.mock || switches.offline || busy !== '';
  const act = async (a: Action, total = 0n) => {
    let call: { functionName: string; args: readonly unknown[] } = { functionName: 'act', args: actArgs(hand, snap.tableId, a, total) };
    if (a === Action.Fold && c) {
      // A voluntary fold carries release shares for every unrevealed community card (§6.5;
      // announced: mandatory while community cards are unrevealed).
      try {
        setBusy('proving release shares…');
        call = await buildFoldCall(executorContext(env, snap, priv, c), snap.tableId, priv.seat ?? undefined);
      } catch (e) {
        log.add({ kind: 'error', text: `release shares: ${(e as Error).message}; folding without them` });
      }
    }
    setBusy('sending…');
    const releases = (call.args[6] as unknown[]).length;
    await env
      .sendCore(call.functionName, call.args, `act ${enumName(Action, a)}${total ? ` ${total}` : ''}${releases ? ' + release' : ''}`)
      .catch(() => {})
      .finally(() => setBusy(''));
  };
  return (
    <section className="betting">
      <h3>Your turn ({enumName(Street, hand.street)})</h3>
      <p>
        <button disabled={blocked} onClick={() => void act(Action.Fold)}>Fold</button>{' '}
        <button disabled={blocked || toCall > 0n} onClick={() => void act(Action.Check)}>Check</button>{' '}
        <button disabled={blocked || toCall === 0n} onClick={() => void act(Action.Call)}>Call {chips(toCall)}</button>{' '}
        Raise to <input type="number" min={minTo.toString()} max={maxTo.toString()} value={raiseTo} onChange={(e) => setRaiseTo(e.target.value)} />
        <span className="muted"> (min {chips(minTo)}, max {chips(maxTo)})</span>{' '}
        <button disabled={blocked || !canRaise} onClick={() => void act(Action.RaiseTo, BigInt(raiseTo || '0'))}>Raise</button>{' '}
        <button disabled={blocked} onClick={() => void (canRaise ? act(Action.RaiseTo, maxTo) : act(Action.Call))}>
          All-in
        </button>{' '}
        <span className="muted">{busy}</span>
      </p>
      {!me.raiseOpen && <p className="muted">Raising is closed for you this round (§7.3): call or fold.</p>}
      <p className="muted">Fold carries release shares for the unrevealed community cards.</p>
    </section>
  );
}

function HandControls({ snap, now, switches }: { snap: Snapshot; now: bigint; switches: Switches }) {
  const env = useEnv();
  const { hand } = snap;
  const blocked = env.mock || switches.offline;
  const ready = snap.table.seats.filter((s) => s.status === SeatStatus.Ready && s.stack > 0n && s.bond >= snap.table.params.bond).length;
  const afterDeadline = hand.state !== HandState.Idle && hand.state !== HandState.Settle && now > hand.deadline;
  const send = (fn: string) => void env.sendCore(fn, [snap.tableId]).catch(() => {});
  return (
    <section>
      <h3>Hand</h3>
      <p>
        <button disabled={blocked || hand.state !== HandState.Idle || ready < 2} onClick={() => send('startHand')}>Start hand</button>{' '}
        <button disabled={blocked || !afterDeadline} onClick={() => send('timeout')}>Call timeout()</button>{' '}
        <button disabled={blocked || hand.state !== HandState.Settle} onClick={() => send('settle')}>Settle</button>
        {hand.state === HandState.Showdown && (
          <>
            {' '}
            <button disabled={blocked} onClick={() => void env.sendCore('muck', [snap.tableId, hand.handId]).catch(() => {})}>Muck</button>
          </>
        )}
      </p>
    </section>
  );
}

function Obligations({ snap, priv, auto }: { snap: Snapshot; priv: PrivateState; auto: Automation }) {
  return (
    <section>
      <h3>Obligations</h3>
      {snap.obligations.length === 0 ? (
        <p className="muted">none</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Seat</th>
              <th>Type</th>
              <th>Cards (deck idx) / candidates</th>
              <th>Done</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {snap.obligations.map((o, i) => (
              <tr key={i} className={o.seat === priv.seat ? 'me' : ''}>
                <td>{o.seat}</td>
                <td>{enumName(ObligationKind, o.kind)}</td>
                <td>{o.cardMask ? o.cardMask.toString(2).split('').reverse().flatMap((b, k) => (b === '1' ? [k] : [])).join(', ') : ''}</td>
                <td>{o.fulfilled ? 'yes' : 'no'}</td>
                <td>
                  {o.seat === priv.seat && !o.fulfilled && o.kind !== ObligationKind.Action && (
                    <button onClick={() => auto.doNow(o)}>Do it now</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted">
        Automation: {auto.result?.action ? `next → ${auto.result.action.reason}` : 'idle'}
        {auto.result?.waiting.length ? ` · ${auto.result.waiting.join(' · ')}` : ''}
        {auto.pending.size > 0 && ` · pending: ${[...auto.pending].join(', ')}`}
        {auto.paused.size > 0 && ` · paused: ${[...auto.paused].join(', ')}`}
      </p>
    </section>
  );
}

/** Revealed hands: CardRevealed events (hole cards at settlement, §10.1), else full accumulators. */
function Showdown({ snap, revealed }: { snap: Snapshot; revealed: ReadonlyMap<number, number> }) {
  const env = useEnv();
  const c = useCrypto();
  const [fromAcc, setFromAcc] = useState<Map<number, number>>(new Map());
  const { hand } = snap;
  const show = hand.state === HandState.Showdown || hand.state === HandState.Settle || (hand.state === HandState.Idle && hand.n > 0);
  useEffect(() => {
    if (!show || !c || env.mock || hand.state === HandState.Idle) return setFromAcc(new Map());
    let live = true;
    const table = new CardTable(c);
    const idxs = Array.from({ length: 2 * hand.n }, (_, i) => i);
    void Promise.all(
      idxs.map(async (idx) => {
        const s = await env.source.readCard(snap.tableId, idx);
        if (s.mask !== (1 << hand.n) - 1) return [idx, 0] as const;
        return [idx, openCard(c, table, { c1: fromChainPoint(s.c1), c2: fromChainPoint(s.c2) }, fromChainPoint(s.acc)).cardId] as const;
      }),
    ).then((r) => live && setFromAcc(new Map(r)), () => {});
    return () => {
      live = false;
    };
  }, [show, c, env.mock, env.source, snap.tableId, snap.blockNumber, hand.n, hand.state]);
  if (!show) return null;
  const cardAt = (idx: number) => revealed.get(idx) ?? fromAcc.get(idx) ?? 0;
  return (
    <section>
      <h3>Showdown{hand.state === HandState.Idle ? ' (last hand)' : ''}</h3>
      {env.mock ? (
        <p className="muted">mock mode</p>
      ) : (
        <ul>
          {hand.players.map((p, i) => (
            <li key={p.seat}>
              seat {p.seat} ({playerLabel(snap.table.seats[p.seat]?.owner ?? '')}): {p.folded ? 'folded ' : ''}
              <span className="cards">{holeIndices(hand.n, i).map((idx) => <span key={idx}>{card(cardAt(idx))}</span>)}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="muted">Winners and amounts per pot level: PotAwarded events in the log.</p>
    </section>
  );
}

export function TablePage({ tableId, invite }: { tableId: bigint; invite: string | null }) {
  const env = useEnv();
  const c = useCrypto();
  const data = useTableData(tableId);
  const priv = usePrivateState(data, c);
  const [switches, setSwitches] = useSwitches();
  const auto = useAutomation(data, priv, c, switches);
  const now = useChainNow(data.snap, data.fetchedAt);
  const inviteKey = (invite as Hex | null) ?? loadInviteKey(tableId);
  const snap = data.snap;

  if (!snap) {
    return (
      <section>
        <p>{data.error ? <span className="bad">{data.error}</span> : 'loading table…'}</p>
        <a href="#/">back to lobby</a>
      </section>
    );
  }
  const { table, hand } = snap;
  const p = table.params;
  const left = hand.state !== HandState.Idle && hand.deadline > 0n ? hand.deadline - now : null;
  return (
    <div className="table-page">
      <section className="table-header">
        <h2>
          Table #{tableId.toString()} <a href="#/">lobby</a>
        </h2>
        <p>
          {p.maxSeats} seats · blinds {chips(p.smallBlind)}/{chips(p.bigBlind)} · buy-in {chips(p.minBuyIn)}–{chips(p.maxBuyIn)} · bond{' '}
          {chips(p.bond)} · {enumName(TableMode, p.mode)} {hand.state !== HandState.Idle && `(hand: ${hand.resilient ? 'resilient' : 'strict'})`} ·{' '}
          {table.inviteSigner === '0x0000000000000000000000000000000000000000' ? 'public' : 'private'}
        </p>
        <p>
          hand #{hand.handId.toString()} · <b>{enumName(HandState, hand.state)}</b>
          {hand.state === HandState.Bet || hand.state === HandState.Reveal ? ` ${enumName(Street, hand.street)}` : ''}
          {hand.state === HandState.Shuffle && ` round ${hand.shuffleRound}/${hand.n}`}
          {hand.state === HandState.Runout && ` · step ${hand.runoutStep}`}
          {hand.state === HandState.Redeal &&
            ` · new deck ${hand.deckGen}: ${enumName(RedealStep, hand.redealStep)}${redealDetail(hand)}`}
          {hand.state !== HandState.Redeal && hand.deckGen > 0 && ` · deck ${hand.deckGen}`}
          {hand.recoveredSeat !== NONE && ` · recovered seat ${hand.recoveredSeat}`}
          {hand.sharePhase > 0 && ` · phase ${hand.sharePhase === 1 ? 'A (folded holders)' : `B (contenders), tier ${hand.tier}`}`}
          {hand.designating &&
            ` · designated contender: ${hand.designatedSeat === NONE ? `drawn after block ${hand.phaseBlock}` : `seat ${hand.designatedSeat}${hand.designationFixed ? '' : ' (not fixed yet)'}`}`}
          {left !== null && <span className={left < 0n ? 'bad' : ''}> · deadline {left < 0n ? `passed ${-left} s ago` : `in ${left} s`}</span>}
          {hand.toAct !== NONE && hand.state === HandState.Bet && ` · to act: roster ${hand.toAct}`} · you are {env.identity.label}
          {data.error && <span className="bad"> · {data.error}</span>}
        </p>
        <SwitchBar s={switches} set={setSwitches} />
      </section>
      <div className="columns">
        <div>
          <Seats snap={snap} priv={priv} />
          <Board snap={snap} />
          <MyHand snap={snap} priv={priv} />
          <BettingControls snap={snap} priv={priv} switches={switches} />
          <SeatControls snap={snap} priv={priv} invite={inviteKey} />
          <BankControls snap={snap} />
          <HandControls snap={snap} now={now} switches={switches} />
          <Obligations snap={snap} priv={priv} auto={auto} />
          <Showdown snap={snap} revealed={data.revealed} />
        </div>
        <div>
          <LogView />
          <DevPanel snap={snap} priv={priv} />
        </div>
      </div>
    </div>
  );
}

/**
 * PROTOCOL §9: the step detail of a new deck: the number of holders (folded ones too) that
 * re-encrypt their hole cards, the shuffle round out of the holders (every holder shuffles), or the
 * candidates of the exclusion pass.
 */
function redealDetail(hand: HandView): string {
  if (hand.redealStep === RedealStep.Reencrypt) return ` by ${hand.players.filter((p) => p.holder).length} holders (folded ones too)`;
  if (hand.redealStep === RedealStep.Shuffle) return ` round ${hand.redealRound}/${hand.players.filter((p) => p.holder).length}`;
  return ` candidates ${hand.passStart}–${hand.passEnd - 1}`;
}
