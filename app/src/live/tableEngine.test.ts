// SPDX-License-Identifier: MIT OR Apache-2.0
// TableEngine with the real planner and crypto of client/core against a stubbed snapshot source.
import { describe, expect, it, vi } from 'vitest';
import { TxRevertedError, getCrypto, type Snapshot } from '@trust-poker/core';
import { ME, hand, idleHand, mkAddr, obl, params, player, table } from '../mock/build';
import { Action, HandState, ObligationKind, Street } from '../model/types';
import { ClientLog } from './diagnostics';
import { ProgressProver } from './prover';
import type { TableSnapshot } from '../model/snapshot';
import { START_PAUSE_FOLD_S, START_PAUSE_SHOWDOWN_S, TableEngine, liveSettings, retryDelayMs, startPauseS, turnMoved } from './tableEngine';

async function engineWith(snap: Snapshot) {
  const sent: string[] = [];
  const args: (readonly unknown[])[] = [];
  const e = new TableEngine({
    tableId: 1n,
    clients: {} as never,
    source: { readSnapshot: async () => snap, readCard: async () => Promise.reject(new Error('no cards')) } as never,
    core: '0x9A9f2CCfdE556A7E9Ff0848998Aa4a0CFD8863AE',
    chainId: 31337n,
    crypto: await getCrypto(),
    prover: new ProgressProver({ run: () => Promise.reject(new Error('no prover')) }, 'test'),
    log: new ClientLog(),
    owner: ME,
    master: new Uint8Array(32).fill(3),
    sessionWallet: () => ({}) as never,
    onChange: () => {},
  });
  e.send = async (functionName, a) => {
    sent.push(functionName);
    args.push(a);
    return { hash: `0x${'00'.repeat(32)}`, status: 'success', gasUsed: 0n, blockNumber: 2n };
  };
  return { e, sent, args };
}

/** The stub source has no cards: skip reading the own hole cards (not what these tests check). */
function noOwnCards(e: TableEngine) {
  const x = e as unknown as { recordOwnC1: () => Promise<void>; readOwnCards: () => Promise<void> };
  x.recordOwnC1 = async () => {};
  x.readOwnCards = async () => {};
}

/** Heads-up hand in Bet on the flop, seat 0 (this owner) to act facing a 40-chip bet. */
const betting = (): Snapshot => {
  const s = idleTwoReady();
  s.table = { ...s.table, handId: 5n };
  s.hand = hand({ handId: 5n, state: HandState.Bet, street: Street.Flop, currentBet: 40n, toAct: 0, players: [player(0), player(1)] });
  return s;
};

const idleTwoReady = (): Snapshot => {
  const p = params({ maxSeats: 2 });
  return {
    tableId: 1n,
    table: table(p, [{ owner: ME, established: false }, { owner: mkAddr('other'), established: false }], { hasHistory: false }),
    hand: { ...idleHand(0n), state: HandState.Idle },
    obligations: [],
    blockNumber: 1n,
    timestamp: BigInt(Math.floor(Date.now() / 1000)),
  };
};

describe('TableEngine', () => {
  // CLIENT §4 "Finishing hands": a seat that asked to leave folds when its turn comes, once per turn.
  it('folds for a seat that asked to leave when its turn to bet comes', async () => {
    const s = betting();
    s.table = { ...s.table, seats: s.table.seats.map((x, i) => (i === 0 ? { ...x, leaveRequested: true } : x)) };
    s.hand = { ...s.hand, street: Street.River, board: [1, 2, 3, 4, 5], deadline: s.timestamp + 60n };
    s.obligations = [obl(0, ObligationKind.Action)];
    const { e, sent, args } = await engineWith(s);
    noOwnCards(e);
    await e.tick();
    await vi.waitFor(() => expect(sent).toEqual(['act']));
    expect(args[0]).toContain(Action.Fold);
    await e.tick();
    e.stop();
    expect(sent).toEqual(['act']);
  });

  it('never folds for a seat that stays', async () => {
    const s = betting();
    s.hand = { ...s.hand, street: Street.River, board: [1, 2, 3, 4, 5], deadline: s.timestamp + 60n };
    s.obligations = [obl(0, ObligationKind.Action)];
    const { e, sent } = await engineWith(s);
    noOwnCards(e);
    await e.tick();
    await new Promise((r) => setTimeout(r, 20));
    e.stop();
    expect(sent).toEqual([]);
  });

  // Regression: the re-check after the 0–3 s trigger delay saw its own action key as pending and
  // aborted, so startHand / settle / timeout / evict were never sent.
  it('sends a permissionless trigger (startHand) after the random delay and re-check', async () => {
    const { e, sent } = await engineWith(idleTwoReady());
    await e.tick();
    const deadline = Date.now() + 5000;
    while (!sent.includes('startHand') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    e.stop();
    expect(sent).toEqual(['startHand']);
  }, 10_000);

  it('does not send a trigger that is no longer valid after the delay', async () => {
    const snap = idleTwoReady();
    const { e, sent } = await engineWith(snap);
    await e.tick();
    // Another client started the hand meanwhile: the re-read shows KeyGen.
    snap.hand = { ...snap.hand, state: HandState.KeyGen };
    snap.table = { ...snap.table, handId: 1n };
    await new Promise((r) => setTimeout(r, 3300));
    e.stop();
    expect(sent).not.toContain('startHand');
  }, 10_000);

  it('describes its state for diagnostics without secrets', async () => {
    const { e } = await engineWith(idleTwoReady());
    await e.tick();
    e.stop();
    expect(e.describe()).toMatch(/^table 1: state 0 hand 0 seat 0 \| automation on/);
  });
});

describe('TableEngine betting', () => {
  // Regression: the action bar came back on the pre-action snapshot right after the transaction
  // was mined, inviting a second action.
  it('keeps the action locked until a snapshot after the action is read', async () => {
    const before = idleTwoReady();
    before.hand = { ...before.hand, state: HandState.Bet, toAct: 0, players: [{ seat: 0 } as never, { seat: 1 } as never] };
    const after = { ...before, hand: { ...before.hand, toAct: 1 }, blockNumber: 3n };
    let mined = false;
    const { e } = await engineWith(before);
    (e.d.source as unknown as { readSnapshot: () => Promise<Snapshot> }).readSnapshot = async () => (mined ? after : before);
    await e.tick(); // the engine shows the pre-action snapshot, as in the live client
    const views: (number | null)[] = [];
    e.send = async () => {
      mined = true;
      return { hash: `0x${'00'.repeat(32)}`, status: 'success', gasUsed: 0n, blockNumber: 3n };
    };
    const origChange = e.d.onChange;
    (e.d as { onChange: () => void }).onChange = () => {
      const v = e.view();
      if (v && !v.pending) views.push(v.hand.toAct);
      origChange();
    };
    await e.act({ action: 1, raiseTo: 0n });
    e.stop();
    // Every unlocked view after the action shows the next player to act, never the old one.
    expect(views.length).toBeGreaterThan(0);
    expect(views.every((t) => t === 1)).toBe(true);
  });
});

// The "play next hand" switch moved only once its transaction was mined and a new
// snapshot was read, so it looked dead for seconds; the extra clicks then flipped it back and forth.
describe('TableEngine own seat changes', () => {
  const p = params({ maxSeats: 2 });
  /** Idle table after a hand: this seat waits for the big blind; nothing for the engine to send. */
  const at = (blockNumber: bigint, postToEnter: boolean): Snapshot => ({
    tableId: 1n,
    table: table(p, [{ owner: ME, established: false, postToEnter }, { owner: mkAddr('other') }], { hasHistory: true }),
    hand: { ...idleHand(0n), state: HandState.Idle },
    obligations: [],
    blockNumber,
    timestamp: BigInt(Math.floor(Date.now() / 1000)),
  });

  async function watcher(first: Snapshot) {
    const src = { snap: first };
    const e = new TableEngine({
      tableId: 1n,
      clients: {} as never,
      source: { readSnapshot: async () => src.snap, readCard: async () => Promise.reject(new Error('no cards')) } as never,
      core: '0x9A9f2CCfdE556A7E9Ff0848998Aa4a0CFD8863AE',
      chainId: 31337n,
      crypto: await getCrypto(),
      prover: new ProgressProver({ run: () => Promise.reject(new Error('no prover')) }, 'test'),
      log: new ClientLog(),
      owner: ME,
      master: null,
      sessionWallet: null,
      onChange: () => {},
    });
    await e.tick();
    const shown = () => e.view()?.table.seats[0]?.postToEnter;
    return { e, src, shown };
  }

  const mined = (blockNumber: bigint) => ({ hash: `0x${'00'.repeat(32)}` as const, status: 'success' as const, gasUsed: 0n, blockNumber });

  it('shows the change from the click until a snapshot that includes it is read', async () => {
    const { e, src, shown } = await watcher(at(1n, false));
    let atSend: boolean | undefined;
    e.send = async () => {
      atSend = shown();
      return mined(3n);
    };
    await e.sendSeatChange('postToEnter', { postToEnter: true }, 'postToEnter', [1n, true], 'postToEnter');
    expect(atSend).toBe(true);
    // A lagging endpoint still answers with the block before the transaction.
    await e.tick();
    expect(shown()).toBe(true);
    src.snap = at(3n, true);
    await e.tick();
    expect(shown()).toBe(true);
    // From here the chain decides: the change was dropped once a snapshot included it.
    src.snap = at(4n, false);
    await e.tick();
    e.stop();
    expect(shown()).toBe(false);
  });

  it('a failed or reverted change shows the chain again', async () => {
    const { e, shown } = await watcher(at(1n, false));
    e.send = async () => Promise.reject(new Error('rpc down'));
    await expect(e.sendSeatChange('postToEnter', { postToEnter: true }, 'postToEnter', [1n, true], 'postToEnter')).rejects.toThrow('rpc down');
    expect(shown()).toBe(false);
    e.send = async () => ({ ...mined(3n), status: 'reverted' });
    await expect(e.sendSeatChange('postToEnter', { postToEnter: true }, 'postToEnter', [1n, true], 'postToEnter')).rejects.toThrow('reverted');
    e.stop();
    expect(shown()).toBe(false);
  });

  it('a later click replaces an earlier one still being sent', async () => {
    const { e, src, shown } = await watcher(at(1n, false));
    const receipts: ((r: ReturnType<typeof mined>) => void)[] = [];
    e.send = () => new Promise((resolve) => receipts.push(resolve));
    const on = e.sendSeatChange('postToEnter', { postToEnter: true }, 'postToEnter', [1n, true], 'postToEnter');
    const off = e.sendSeatChange('postToEnter', { postToEnter: false }, 'postToEnter', [1n, false], 'postToEnter');
    expect(shown()).toBe(false);
    src.snap = at(3n, true);
    receipts[0]!(mined(3n));
    await on;
    expect(shown()).toBe(false);
    src.snap = at(4n, false);
    receipts[1]!(mined(4n));
    await off;
    e.stop();
    expect(shown()).toBe(false);
  });

  it('a held hand-end view shows the own seat settings live', () => {
    const view = (s: Snapshot, me: Partial<Snapshot['table']['seats'][number]> = {}) =>
      ({ mySeat: 0, table: { ...s.table, seats: s.table.seats.map((x, i) => (i === 0 ? { ...x, ...me } : x)) } }) as unknown as TableSnapshot;
    const held = view(at(1n, false));
    const t = liveSettings(held, view(at(2n, true), { stack: 1n }));
    expect(t.seats[0]?.postToEnter).toBe(true);
    // Stacks stay those of the hand that ended.
    expect(t.seats[0]?.stack).toBe(held.table.seats[0]?.stack);
    // Another player in the seat: nothing is taken over.
    expect(liveSettings(held, view(at(2n, true), { owner: mkAddr('newcomer') }))).toBe(held.table);
  });
});

// Watchers read the table chat too (only seated players write).
describe('TableEngine table chat', () => {
  it('a watcher reads the chat of a table whose chat is on', async () => {
    const snap: Snapshot = {
      tableId: 1n,
      table: table(params({ maxSeats: 2, chat: true }), [{ owner: mkAddr('a') }, { owner: mkAddr('b') }], { hasHistory: true }),
      hand: { ...idleHand(0n), state: HandState.Idle },
      obligations: [],
      blockNumber: 50n,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
    };
    const message = { eventName: 'Message', args: { tableId: 1n, owner: mkAddr('a'), seat: 0, text: 'gl' }, transactionHash: `0x${'11'.repeat(32)}`, logIndex: 0, blockNumber: 49n };
    const e = new TableEngine({
      tableId: 1n,
      clients: { publicClient: { getLogs: async () => [], getContractEvents: async () => [message] } } as never,
      source: { readSnapshot: async () => snap, readCard: async () => Promise.reject(new Error('no cards')) } as never,
      core: '0x9A9f2CCfdE556A7E9Ff0848998Aa4a0CFD8863AE',
      chainId: 31337n,
      crypto: await getCrypto(),
      prover: new ProgressProver({ run: () => Promise.reject(new Error('no prover')) }, 'test'),
      log: new ClientLog(),
      owner: mkAddr('watcher'),
      master: null,
      sessionWallet: null,
      tableChat: mkAddr('chat'),
      onChange: () => {},
    });
    await e.tick();
    e.stop();
    const v = e.view();
    expect(v?.mySeat).toBeNull();
    expect(v?.chat?.map((l) => l.text)).toEqual(['gl']);
  });
});

// CLIENT §4 decisions: this client's automatic startHand waits after the previous hand ended, so
// the result can be seen; the wait depends on what there is to see: none when no card was turned
// face up.
describe('TableEngine startHand pause after a hand', () => {
  it('startPauseS: showdown 5 s, fold with a board 3 s, nothing face up 0 s, unknown 5 s', () => {
    expect(startPauseS({ board: [1, 2, 3, 4, 5], shown: { 0: [6, 7] } })).toBe(START_PAUSE_SHOWDOWN_S);
    expect(startPauseS({ board: [1, 2, 3, 0, 0], shown: {} })).toBe(START_PAUSE_FOLD_S);
    expect(startPauseS({ board: [], shown: {} })).toBe(0);
    expect(startPauseS(null)).toBe(START_PAUSE_SHOWDOWN_S);
    expect(START_PAUSE_SHOWDOWN_S).toBe(5);
  });

  // Everyone folded preflop → nothing to show → no pause.
  it('starts the next hand without a pause after a preflop fold', async () => {
    const snap = idleTwoReady();
    snap.hand = { ...snap.hand, handId: 1n, state: HandState.Settle };
    const { e, sent } = await engineWith(snap);
    await e.tick(); // the hand is settling (seen live)
    (e as unknown as { logs: unknown[] }).logs = [
      { eventName: 'HandStarted', args: { tableId: 1n, handId: 1n, roster: [0, 1], buttonSeat: 0, sbSeat: 0, bbSeat: 1 }, blockNumber: 1n, logIndex: 0 },
      { eventName: 'ActionTaken', args: { tableId: 1n, handId: 1n, seat: 0, action: Action.Fold, streetTotal: 5n, timedOut: false }, blockNumber: 2n, logIndex: 0 },
      { eventName: 'HandEnded', args: { tableId: 1n, handId: 1n, outcome: 0 }, blockNumber: 2n, logIndex: 1 },
    ];
    snap.hand = { ...snap.hand, state: HandState.Idle };
    snap.blockNumber = 2n;
    await e.tick(); // ended: Settle → Idle
    const deadline = Date.now() + 4500; // the trigger rule's 0–3 s jitter only
    while (!sent.includes('startHand') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    e.stop();
    expect(sent).toContain('startHand');
  }, 10_000);

  it('does not start the next hand right after the previous one ended', async () => {
    const snap = idleTwoReady();
    snap.hand = { ...snap.hand, handId: 1n, state: HandState.Settle };
    const { e, sent } = await engineWith(snap);
    await e.tick(); // the hand is settling (seen live)
    snap.hand = { ...snap.hand, state: HandState.Idle };
    snap.blockNumber = 2n;
    await e.tick(); // ended: Settle → Idle
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 500));
      await e.tick();
    }
    e.stop();
    expect(sent).not.toContain('startHand');
    expect(e.lastWaiting.join(' ')).toMatch(/after the last hand ended/);
  }, 15_000);
});

// An action names the turn it was decided on; the contract
// answers StaleAction when that turn has passed, so a late click cannot act on a newer state.
describe('TableEngine turn-bound actions', () => {
  it('sends handId, street and currentBet of the snapshot the player saw', async () => {
    const seen = betting();
    const { e, args } = await engineWith(seen);
    await e.tick();
    // The chain moves on before the click is handled: the action still names the seen turn.
    const later = { ...seen, hand: { ...seen.hand, street: Street.Turn, currentBet: 0n }, blockNumber: 9n };
    (e.d.source as unknown as { readSnapshot: () => Promise<Snapshot> }).readSnapshot = async () => later;
    await e.act({ action: Action.Call, raiseTo: 0n });
    e.stop();
    expect(args[0]).toEqual([1n, 5n, Street.Flop, 40n, Action.Call, 0n, []]);
  });

  it('treats StaleAction as "the turn moved on": no error, fresh state', async () => {
    const seen = betting();
    const { e } = await engineWith(seen);
    await e.tick();
    const later = { ...seen, hand: { ...seen.hand, toAct: 1 }, blockNumber: 9n };
    (e.d.source as unknown as { readSnapshot: () => Promise<Snapshot> }).readSnapshot = async () => later;
    e.send = async () => {
      throw new TxRevertedError('StaleAction', [], null);
    };
    await expect(e.act({ action: Action.Call, raiseTo: 0n })).resolves.toBeUndefined();
    e.stop();
    expect(e.snapshot?.blockNumber).toBe(9n);
    expect(e.d.log.last(5).some((l) => /turn moved on \(StaleAction\)/.test(l.text) && l.level === 'info')).toBe(true);
    expect(e.view()?.pending).toBeNull();
  });

  it('a mined but reverted action is an error only if the turn did not move on', async () => {
    const seen = betting();
    const { e } = await engineWith(seen);
    await e.tick();
    e.send = async () => ({ hash: `0x${'00'.repeat(32)}`, status: 'reverted', gasUsed: 0n, blockNumber: 3n });
    await expect(e.act({ action: Action.Call, raiseTo: 0n })).rejects.toThrow(/reverted/);
    const later = { ...seen, hand: { ...seen.hand, street: Street.Turn }, blockNumber: 9n };
    (e.d.source as unknown as { readSnapshot: () => Promise<Snapshot> }).readSnapshot = async () => later;
    await expect(e.act({ action: Action.Call, raiseTo: 0n })).resolves.toBeUndefined();
    e.stop();
  });

  it('turnMoved compares hand, street, bet, seat to act and state', () => {
    const h = betting().hand;
    expect(turnMoved(h, h)).toBe(false);
    expect(turnMoved(h, { ...h, currentBet: 80n })).toBe(true);
    expect(turnMoved(h, { ...h, handId: 6n })).toBe(true);
    expect(turnMoved(h, { ...h, toAct: 1 })).toBe(true);
  });
});

// An own obligation is never paused for good (a missed deadline costs the
// seat a penalty); it backs off 1, 2, 4, 8, 8 … s and is tried again. Only triggers are paused.
describe('TableEngine own-obligation retries', () => {
  it('retryDelayMs doubles up to 8 s', () => {
    expect([1, 2, 3, 4, 5, 9].map(retryDelayMs)).toEqual([1000, 2000, 4000, 8000, 8000, 8000]);
  });

  it('a failing own obligation backs off and is retried, never paused', async () => {
    const s = idleTwoReady();
    s.table = { ...s.table, handId: 7n };
    s.hand = hand({ handId: 7n, state: HandState.KeyGen, players: [player(0), player(1)] });
    s.obligations = [obl(0, ObligationKind.Key), obl(1, ObligationKind.Key)];
    const { e, sent } = await engineWith(s);
    // A key proof needs no prover job, so the transaction is what fails here.
    e.send = async () => Promise.reject(new Error('RPC down'));
    await e.tick(); // first attempt fails
    const attempts = () => e.d.log.last(50).filter((l) => /KeyGen: submit hand key/.test(l.text)).length;
    const deadline = Date.now() + 4000;
    while (attempts() < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      await e.tick();
    }
    e.stop();
    expect(sent).toEqual([]);
    expect(attempts()).toBeGreaterThanOrEqual(3);
    expect(e.describe()).toMatch(/paused \[\]/);
    expect(e.describe()).toMatch(/backing off \[/);
  }, 10_000);

  it('a new hand clears the back-off', async () => {
    const s = idleTwoReady();
    s.table = { ...s.table, handId: 7n };
    s.hand = hand({ handId: 7n, state: HandState.KeyGen, players: [player(0), player(1)] });
    s.obligations = [obl(0, ObligationKind.Key)];
    const { e } = await engineWith(s);
    e.send = async () => Promise.reject(new Error('RPC down'));
    await e.tick();
    await new Promise((r) => setTimeout(r, 100));
    expect(e.describe()).toMatch(/backing off/);
    s.hand = { ...idleHand(7n), state: HandState.Idle };
    s.table = { ...s.table, handId: 8n };
    s.hand = { ...s.hand, handId: 8n };
    s.obligations = [];
    s.blockNumber = 5n;
    await e.tick();
    e.stop();
    expect(e.describe()).not.toMatch(/backing off/);
  });
});

// A hand that cannot adopt the prepared one because the players
// changed says why its key generation and shuffle take longer.
describe('TableEngine roster change between hands', () => {
  const OTHER = mkAddr('other');
  const NEWCOMER = mkAddr('newcomer');
  const p = params({ maxSeats: 2 });
  const at = (handId: bigint, state: HandState, seat1: `0x${string}`): Snapshot => ({
    tableId: 1n,
    table: { ...table(p, [{ owner: ME, established: true }, { owner: seat1, established: true }], { hasHistory: true }), handId },
    hand: hand({ handId, state, players: [player(0), player(1)] }),
    obligations: [],
    blockNumber: handId * 10n,
    timestamp: BigInt(Math.floor(Date.now() / 1000)),
  });

  async function seen(...snaps: Snapshot[]) {
    let cur = snaps[0]!;
    const e = new TableEngine({
      tableId: 1n,
      clients: {} as never,
      source: { readSnapshot: async () => cur, readCard: async () => Promise.reject(new Error('no cards')) } as never,
      core: '0x9A9f2CCfdE556A7E9Ff0848998Aa4a0CFD8863AE',
      chainId: 31337n,
      crypto: await getCrypto(),
      prover: new ProgressProver({ run: () => Promise.reject(new Error('no prover')) }, 'test'),
      log: new ClientLog(),
      owner: ME,
      // Watching without automation: only the view is under test.
      master: null,
      sessionWallet: null,
      onChange: () => {},
    });
    for (const s of snaps) {
      cur = s;
      await e.tick();
    }
    e.stop();
    return e.view();
  }

  it('the seat changed hands: the next hand shuffles from scratch and says so', async () => {
    const v = await seen(at(4n, HandState.Bet, OTHER), at(5n, HandState.KeyGen, NEWCOMER));
    expect(v?.rosterChange).toEqual({ joined: 1, left: 1, satOut: 0 });
    const shuffling = await seen(at(4n, HandState.Bet, OTHER), at(5n, HandState.Shuffle, NEWCOMER));
    expect(shuffling?.rosterChange).toEqual({ joined: 1, left: 1, satOut: 0 });
  });

  it('nothing to explain: same players, the previous hand not seen, or past the shuffle', async () => {
    expect((await seen(at(4n, HandState.Bet, OTHER), at(5n, HandState.Shuffle, OTHER)))?.rosterChange).toBeUndefined();
    expect((await seen(at(5n, HandState.KeyGen, NEWCOMER)))?.rosterChange).toBeUndefined();
    expect((await seen(at(4n, HandState.Bet, OTHER), at(5n, HandState.DealHole, NEWCOMER)))?.rosterChange).toBeUndefined();
  });
});
