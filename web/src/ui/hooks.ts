// SPDX-License-Identifier: MIT OR Apache-2.0
// Table hooks: 1 s snapshot polling, hand events, private state, automation loop.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { decodeEventLog, type Log } from 'viem';
import { iTrustPokerAbi } from '@trust-poker/core';
import type { Snapshot } from '@trust-poker/core';
import { HandState, ZERO_ADDRESS, type Obligation } from '@trust-poker/core';
import { TxRevertedError } from '@trust-poker/core';
import { BlockedActionError, buildCall, isBenignRace, type ExecutorContext } from '@trust-poker/core';
import {
  handKeyCheck,
  keySubmittedEvents,
  previousDeck,
  receivedEscrowShares,
  redealRoundEvents,
  shuffleRoundEvents,
  type BadEscrow,
  type KeySubmittedEvent,
  type PreviousDeck,
  type ReceivedEscrowShare,
  type RedealRoundEvent,
  type ShuffleRoundEvent,
} from '@trust-poker/core';
import {
  mySeat,
  plan,
  planForObligation,
  rosterIndexOf,
  type LocalSecrets,
  type PlannedAction,
  type PlanResult,
  type Switches,
} from '@trust-poker/core';
import { CardTable, holeIndices } from '@trust-poker/core';
import { fromChainPoint, getCrypto, type Crypto } from '@trust-poker/core';
import { currentHandKeys, fullKey, seatKeyPair, type HandKeySet, type KeyPair } from '@trust-poker/core';
import { readyForOwner, recoverOwnCard, sharesFromOthers } from '@trust-poker/core';
import { useEnv } from './env';
import { log } from './log';

export function useCrypto(): Crypto | null {
  const [c, setC] = useState<Crypto | null>(null);
  useEffect(() => {
    void getCrypto().then(setC);
  }, []);
  return c;
}

/** Chain time estimate: snapshot timestamp plus wall-clock time since it was read. */
export function useChainNow(snap: Snapshot | null, fetchedAt: number): bigint {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 500);
    return () => clearInterval(t);
  }, []);
  if (!snap) return 0n;
  return snap.timestamp + BigInt(Math.floor((Date.now() - fetchedAt) / 1000));
}

export interface TableData {
  snap: Snapshot | null;
  error: string | null;
  fetchedAt: number;
  shuffleEvents: ShuffleRoundEvent[];
  /** CardRevealed of the current hand: deck index → card id (board, and hole cards at settle). */
  revealed: ReadonlyMap<number, number>;
  /** RedealRound events of the current hand: the input decks of a new deck's rounds (PROTOCOL §9.2). */
  redealEvents: RedealRoundEvent[];
  /** KeySubmitted events of the current hand and of a preparation of the next (escrows in resilient hands, §6.13). */
  keyEvents: KeySubmittedEvent[];
}

/** Polls the snapshot every second and the current hand's events (TEST_UI.md §7). */
export function useTableData(tableId: bigint): TableData {
  const { source } = useEnv();
  const [data, setData] = useState<TableData>({ snap: null, error: null, fetchedAt: 0, shuffleEvents: [], revealed: new Map(), redealEvents: [], keyEvents: [] });
  useEffect(() => {
    let live = true;
    const poll = async () => {
      try {
        const snap = await source.readSnapshot(tableId);
        let events: Log[] = [];
        const revealed = new Map<number, number>();
        if (snap.hand.startBlock > 0n) {
          events = await source.readHandEvents(tableId, snap.hand.startBlock);
          for (const l of events) {
            try {
              const ev = decodeEventLog({ abi: iTrustPokerAbi, data: l.data, topics: l.topics });
              if (ev.eventName === 'CardRevealed' && (ev.args as { handId: bigint }).handId === snap.hand.handId) {
                const a = ev.args as { deckIndex: number; cardId: number };
                revealed.set(Number(a.deckIndex), Number(a.cardId));
              }
              const args = Object.entries(ev.args ?? {})
                .filter(([k]) => k !== 'tableId' && k !== 'deck')
                .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v, (_x, y) => (typeof y === 'bigint' ? String(y) : y)) : String(v)}`)
                .join(' ');
              log.add({ kind: 'event', text: `${ev.eventName} ${args}`, key: `${l.transactionHash}:${l.logIndex}` });
            } catch {
              // foreign log
            }
          }
        }
        if (live) setData({ snap, error: null, fetchedAt: Date.now(), shuffleEvents: shuffleRoundEvents(events), revealed, redealEvents: redealRoundEvents(events), keyEvents: keySubmittedEvents(events) });
      } catch (e) {
        if (live) setData((d) => ({ ...d, error: (e as Error).message.split('\n')[0] ?? 'error' }));
      }
    };
    void poll();
    const t = setInterval(poll, 1000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [source, tableId]);
  return data;
}

export interface OwnCard {
  index: number;
  cardId: number | null;
  /** Shares of other players already in acc. */
  have: number;
  need: number;
}

export interface PrivateState {
  seat: number | null;
  rosterIndex: number | null;
  /** The hand key and, in a resilient hand, the board key (PROTOCOL §6.1). */
  handKeys: HandKeySet | null;
  handKeyMatchesChain: boolean | null;
  ownCards: OwnCard[];
  previous: PreviousDeck;
  seatKey: KeyPair | null;
  /**
   * Escrow shares received in this resilient hand, by escrowing seat (§6.13); `bad`: escrows to
   * this seat that fail the recipient check (this hand's or a prepared next hand's), complained
   * about; `complete`: every escrow to this seat in the hand is judged (its hole shares wait).
   */
  escrow: { shares: ReadonlyMap<number, ReceivedEscrowShare>; bad: readonly BadEscrow[]; complete: boolean };
  reload(): void;
}

/** Private state rebuilt from the chain and the master secret (TEST_UI.md §3, §6). */
export function usePrivateState(data: TableData, c: Crypto | null): PrivateState {
  const { master, identity, chainId, core, source } = useEnv();
  const [epoch, setEpoch] = useState(0);
  const [ownCards, setOwnCards] = useState<OwnCard[]>([]);
  const snap = data.snap;
  const seat = snap ? mySeat(snap.table, identity.owner.address) : null;
  const rosterIndex = snap && seat !== null ? rosterIndexOf(snap.hand, seat) : null;
  const handId = snap?.hand.handId ?? 0n;
  const inHand = !!snap && snap.hand.state !== HandState.Idle && rosterIndex !== null;
  const ref = { chainId: BigInt(chainId), core: core ?? ZERO_ADDRESS, tableId: snap?.tableId ?? 0n };

  // The hand's keys, or the adopted prepared keys of a hand prepared ahead (PROTOCOL §6.10): the
  // ones the chain holds for this seat.
  const pk = rosterIndex !== null ? snap?.hand.players[rosterIndex]?.pk : undefined;
  const onChainPk = pk ? `${pk.xHi}:${pk.xLo}` : undefined;
  const resilient = snap?.hand.resilient ?? false;
  const handKeys = useMemo(
    () =>
      c && master && inHand && seat !== null && snap
        ? currentHandKeys(c, master, { ...ref, handId, seat, owner: identity.owner.address }, snap.hand, snap.table)
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [c, master, inHand, seat, handId, ref.tableId, ref.core, ref.chainId, identity, epoch, onChainPk, resilient],
  );
  const handKeyMatchesChain = snap ? handKeyCheck(snap.hand, rosterIndex, handKeys) : null;
  const seatKey = useMemo(
    () => (c && master && seat !== null ? seatKeyPair(c, master, { ...ref, seat, owner: identity.owner.address }) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [c, master, seat, ref.tableId, ref.core, ref.chainId, identity, epoch],
  );
  const escrow = useMemo(
    () =>
      c && snap
        ? receivedEscrowShares(c, {
            hand: snap.hand,
            ...(snap.next ? { next: snap.next } : {}),
            mySeat: seat,
            skEnc: seatKey?.sk ?? null,
            events: data.keyEvents,
            ctx: { chainId: ref.chainId, core: ref.core, tableId: snap.tableId, table: snap.table },
          })
        : { shares: new Map<number, ReceivedEscrowShare>(), bad: [], complete: true },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [c, snap, seat, seatKey, data.keyEvents, ref.chainId, ref.core],
  );
  const previous = useMemo<PreviousDeck>(
    () => (snap ? previousDeck(snap.hand, data.shuffleEvents, data.redealEvents) : { status: 'loading' }),
    [snap, data.shuffleEvents, data.redealEvents],
  );

  // Own hole cards: M = c2 − acc − q·c1 (q the full key) once every other share is in (§6.4).
  const state = snap?.hand.state ?? HandState.Idle;
  // The hole cards stay those of the first deck while a new deck is made (PROTOCOL §9).
  const dealt = (state >= HandState.Bet && state <= HandState.Settle) || state === HandState.Redeal;
  const n = snap?.hand.n ?? 0;
  const tableIdForCards = snap?.tableId;
  const cardsTick = snap?.blockNumber;
  const lastKey = useRef('');
  useEffect(() => {
    if (!c || !handKeys || rosterIndex === null || !dealt || source.kind !== 'chain' || tableIdForCards === undefined) {
      setOwnCards([]);
      return;
    }
    const key = `${tableIdForCards}/${handId}/${cardsTick}/${epoch}`;
    if (lastKey.current === key) return;
    lastKey.current = key;
    let live = true;
    const table = new CardTable(c);
    const q = fullKey(c, handKeys).sk;
    void Promise.all(
      holeIndices(n, rosterIndex).map(async (index) => {
        const s = await source.readCard(tableIdForCards, index);
        const have = sharesFromOthers(s.mask, n, rosterIndex);
        if (!readyForOwner(s.mask, n, rosterIndex)) return { index, cardId: null, have, need: n - 1 };
        const card = { c1: fromChainPoint(s.c1), c2: fromChainPoint(s.c2), acc: fromChainPoint(s.acc), mask: s.mask };
        return { index, cardId: recoverOwnCard(c, table, card, q).cardId, have, need: n - 1 };
      }),
    ).then(
      (cards) => live && setOwnCards(cards),
      (e: Error) => log.add({ kind: 'error', text: `own cards: ${e.message}` }),
    );
    return () => {
      live = false;
    };
  }, [c, handKeys, rosterIndex, dealt, source, tableIdForCards, handId, cardsTick, n, epoch]);

  return {
    seat,
    rosterIndex,
    handKeys,
    handKeyMatchesChain,
    ownCards,
    previous,
    seatKey,
    escrow,
    reload: () => {
      setOwnCards([]);
      lastKey.current = '';
      setEpoch((e) => e + 1);
    },
  };
}

/** Executor context of this tab for the current snapshot. */
export function executorContext(env: ReturnType<typeof useEnv>, snap: Snapshot, priv: PrivateState, c: Crypto): ExecutorContext {
  return {
    crypto: c,
    prover: env.prover,
    hand: snap.hand,
    previousDeck: priv.previous.deck,
    handKeys: priv.handKeys ?? undefined,
    seatKey: priv.seatKey ?? undefined,
    table: env.core ? { chainId: BigInt(env.chainId), core: env.core, owner: env.identity.owner.address } : undefined,
    readC1: async (i) => fromChainPoint((await env.source.readCard(snap.tableId, i)).c1),
    // A new deck (PROTOCOL §9): the hole cards' ciphertexts and shares, and the exclusion's view.
    readCard: (i) => env.source.readCard(snap.tableId, i),
    redeal: snap.redeal,
    tableView: snap.table,
    escrow: priv.escrow.shares,
    badEscrows: priv.escrow.bad,
  };
}

export interface Automation {
  result: PlanResult | null;
  pending: ReadonlySet<string>;
  paused: ReadonlySet<string>;
  /** "Do it now" for one of the tab's obligations. */
  doNow(o: Obligation): void;
}

/**
 * Runs the planner on every snapshot and executes its action (chain mode only).
 *
 * An action stays pending from the moment it starts until a snapshot at or after the block
 * of its receipt has been read: between the receipt and the next 1 s poll the old snapshot
 * still shows the obligation, and the planner would otherwise propose it again (TEST_UI §7:
 * "an obligation is never attempted twice while its transaction is pending").
 */
export function useAutomation(data: TableData, priv: PrivateState, c: Crypto | null, switches: Switches): Automation {
  const env = useEnv();
  // key → receipt block (null while the transaction is being built or mined).
  const inflight = useRef(new Map<string, bigint | null>());
  // On-chain reverts per key: one automatic retry (state may have moved under the estimate).
  const reverts = useRef(new Map<string, number>());
  const [version, rerender] = useState(0);
  const [paused, setPaused] = useState<ReadonlySet<string>>(new Set());
  const snap = data.snap;

  // Release keys whose receipt block is covered by the current snapshot.
  const seenBlock = snap?.blockNumber;
  useEffect(() => {
    if (seenBlock === undefined) return;
    let changed = false;
    for (const [k, b] of inflight.current) {
      if (b !== null && seenBlock >= b) {
        inflight.current.delete(k);
        changed = true;
      }
    }
    if (changed) rerender((x) => x + 1);
    // `version` also re-runs this when a transaction finishes: its receipt block may already be
    // covered by the current snapshot, and no further block may come (e.g. after a revert).
  }, [seenBlock, version]);

  const pending: ReadonlySet<string> = new Set(inflight.current.keys());
  const local: LocalSecrets = {
    masterReady: !!env.master,
    handKeyMatchesChain: priv.handKeyMatchesChain,
    previousDeck: priv.previous.status,
    escrowSharesFor: new Set(priv.escrow.shares.keys()),
    badEscrows: priv.escrow.bad.map((b) => ({ handId: b.handId, dealerSeat: b.dealerSeat, prepared: b.prepared })),
    // DealHole shares of a resilient hand wait until every escrow to this seat is checked (§6.13).
    escrowsChecked: priv.escrow.complete,
    pending,
    paused,
  };
  const input = snap
    ? { tableId: snap.tableId, hand: snap.hand, table: snap.table, obligations: snap.obligations, identity: { owner: env.identity.owner.address }, switches, local }
    : null;
  const result = input ? plan(input) : null;

  const execute = useCallback(
    async (a: PlannedAction) => {
      if (!snap || !c || inflight.current.has(a.key)) return;
      inflight.current.set(a.key, null);
      rerender((x) => x + 1);
      let done: bigint | undefined;
      try {
        const call = await buildCall(executorContext(env, snap, priv, c), a);
        if (call.note) log.add({ kind: 'info', text: call.note });
        const race = a.type === 'settle' || a.type === 'startHand' ? ['WrongState'] : [];
        const receipt = await env.sendCore(call.functionName, call.args, `${a.reason}`, race);
        if (receipt.status === 'reverted') {
          // Simulated fine but reverted when mined: retry once against the new state, then pause.
          const n = (reverts.current.get(a.key) ?? 0) + 1;
          reverts.current.set(a.key, n);
          if (n > 1) setPaused((s) => new Set(s).add(a.key));
          done = receipt.blockNumber;
        } else {
          done = receipt.blockNumber;
          setPaused((s) => {
            const n = new Set(s);
            n.delete(a.key);
            return n;
          });
        }
      } catch (e) {
        if (e instanceof TxRevertedError && isBenignRace(a, e.errorName)) {
          // Another tab was first: wait for a newer snapshot instead of retrying at once.
          done = snap.blockNumber + 1n;
        } else {
          if (e instanceof BlockedActionError) log.add({ kind: 'info', text: e.message });
          setPaused((s) => new Set(s).add(a.key));
        }
      } finally {
        if (done === undefined) inflight.current.delete(a.key);
        else inflight.current.set(a.key, done);
        rerender((x) => x + 1);
      }
    },
    [snap, c, env, priv],
  );

  const action = result?.action ?? null;
  useEffect(() => {
    if (!action || env.mock) return;
    void execute(action);
    // Re-run only when a new action key appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [action?.key, env.mock]);

  const doNow = (o: Obligation) => {
    if (!input) return;
    const r = planForObligation(input, o);
    if (!r.action) {
      log.add({ kind: 'info', text: `Do it now: ${r.waiting.join('; ')}` });
      return;
    }
    if (env.mock) {
      log.add({ kind: 'info', text: `mock mode, not sent: ${r.action.reason}` });
      return;
    }
    void execute(r.action);
  };

  return { result, pending, paused, doNow };
}
