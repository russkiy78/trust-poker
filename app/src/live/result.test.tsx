// SPDX-License-Identifier: MIT OR Apache-2.0
// Result banner regressions (live beta): sitting down at an empty
// table showed "You win …" from a hand other people had played there long before.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeEventTopics, getAbiItem, type AbiEvent, type Log } from 'viem';
import { getCrypto, iTrustPokerAbi, type Snapshot } from '@trust-poker/core';
import { I18nProvider } from '../i18n';
import { ME, hand, idleHand, mkAddr, params, table } from '../mock/build';
import { HandState } from '../model/types';
import { ResultBanner, useWho } from '../ui/table/Center';
import type { TableSnapshot } from '../model/snapshot';
import { ClientLog } from './diagnostics';
import { ProgressProver } from './prover';
import { TableEngine } from './tableEngine';

const CORE = '0x541c26aa728414fAF0Cc4b962AD884832Fc4e248';
const OTHER = mkAddr('winner');
const OTHER2 = mkAddr('loser');

let txN = 0;
function ev(eventName: string, args: Record<string, unknown>, block: bigint): Log {
  const item = getAbiItem({ abi: iTrustPokerAbi, name: eventName } as never) as AbiEvent;
  const indexed = Object.fromEntries(item.inputs.filter((i) => i.indexed).map((i) => [i.name!, args[i.name!]]));
  const rest = item.inputs.filter((i) => !i.indexed);
  return {
    address: CORE.toLowerCase(),
    topics: encodeEventTopics({ abi: iTrustPokerAbi, eventName, args: indexed } as never),
    data: encodeAbiParameters(rest, rest.map((i) => args[i.name!]) as never),
    blockNumber: block,
    blockHash: `0x${'11'.repeat(32)}`,
    transactionHash: `0x${(++txN).toString(16).padStart(64, '0')}`,
    transactionIndex: 0,
    logIndex: 0,
    removed: false,
  } as unknown as Log;
}

const started = (block: bigint) => ev('HandStarted', { tableId: 1n, handId: 1n, roster: [0, 1], buttonSeat: 0, sbSeat: 0, bbSeat: 1, posters: 0, resilient: false }, block);
const awarded = (block: bigint) => ev('PotAwarded', { tableId: 1n, handId: 1n, level: 0, amount: 400n, winners: [0] }, block);
const ended = (block: bigint) => ev('HandEnded', { tableId: 1n, handId: 1n, outcome: 0 }, block);

async function engine(snap: () => Snapshot, logs: () => Log[], owner = ME) {
  const publicClient = {
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => logs().filter((l) => l.blockNumber! >= fromBlock && l.blockNumber! <= toBlock),
  };
  return new TableEngine({
    tableId: 1n,
    clients: { publicClient } as never,
    source: { readSnapshot: async () => snap(), readCard: async () => Promise.reject(new Error('no cards')) } as never,
    core: CORE,
    chainId: 5042002n,
    crypto: await getCrypto(),
    prover: new ProgressProver({ run: () => Promise.reject(new Error('no prover')) }, 'test'),
    log: new ClientLog(),
    owner,
    master: null,
    sessionWallet: null,
    onChange: () => {},
  });
}

const p = params({ maxSeats: 2 });

describe('hand result banner (regression)', () => {
  it('opening a table shows no banner for a hand that ended before (spectator or new occupant)', async () => {
    // Seat 0 won hand 1 long ago; ME sits there now.
    const snap: Snapshot = {
      tableId: 1n,
      table: table(p, [{ owner: ME, established: false }], { hasHistory: true }),
      hand: { ...idleHand(1n), startBlock: 90n },
      obligations: [],
      blockNumber: 100n,
      timestamp: 1n,
    };
    const logs = [started(90n), awarded(95n), ended(95n)];
    for (const owner of [ME, mkAddr('spectator')]) {
      const e = await engine(() => snap, () => logs, owner);
      await e.tick();
      expect(e.view()!.events.some((x) => x.type === 'HandEnded')).toBe(true);
      expect(e.view()!.result).toBeNull();
      e.stop();
    }
  });

  it('a hand that ends while watching shows its banner; "you" follows the seat in that hand, not the current one', async () => {
    const running: Snapshot = {
      tableId: 1n,
      table: table(p, [{ owner: OTHER, established: true }, { owner: OTHER2, established: true }], { hasHistory: true }),
      hand: { ...hand({ handId: 1n, pot: 0n, players: [{ seat: 0 } as never, { seat: 1 } as never] }), state: HandState.Bet, startBlock: 90n },
      obligations: [],
      blockNumber: 100n,
      timestamp: 1n,
    };
    let snap = running;
    let logs = [started(90n)];
    const e = await engine(() => snap, () => logs);
    await e.tick();
    // The hand ends while the view is open: seat 0 (OTHER) wins.
    snap = { ...running, hand: { ...idleHand(1n), startBlock: 90n }, blockNumber: 110n };
    logs = [...logs, awarded(105n), ended(105n)];
    await e.tick();
    let r = e.view()!.result!;
    expect(r).not.toBeNull();
    expect(r.mySeat).toBeNull();
    expect(r.owners?.[0]).toBe(OTHER);
    // OTHER leaves and ME takes seat 0 while the banner is still up.
    snap = { ...snap, table: table(p, [{ owner: ME, established: false }, { owner: OTHER2, established: true }], { hasHistory: true }), blockNumber: 120n };
    await e.tick();
    const v = e.view()!;
    r = v.result!;
    expect(v.mySeat).toBe(0);
    expect(r.mySeat).toBeNull();
    const html = renderToString(
      <I18nProvider lang="en" showBB={false}>
        <ResultBanner s={v} />
      </I18nProvider>,
    );
    expect(html).not.toMatch(/You win/i);
    expect(html).toContain(OTHER.slice(0, 6));
    e.stop();
  });

  it('the seated winner still sees "You win"', async () => {
    const running: Snapshot = {
      tableId: 1n,
      table: table(p, [{ owner: ME, established: true }, { owner: OTHER2, established: true }], { hasHistory: true }),
      hand: { ...hand({ handId: 1n, pot: 0n, players: [{ seat: 0 } as never, { seat: 1 } as never] }), state: HandState.Bet, startBlock: 90n },
      obligations: [],
      blockNumber: 100n,
      timestamp: 1n,
    };
    let snap = running;
    let logs = [started(90n)];
    const e = await engine(() => snap, () => logs);
    await e.tick();
    snap = { ...running, hand: { ...idleHand(1n), startBlock: 90n }, blockNumber: 110n };
    logs = [...logs, awarded(105n), ended(105n)];
    await e.tick();
    const v = e.view()!;
    expect(v.result!.mySeat).toBe(0);
    const html = renderToString(
      <I18nProvider lang="en" showBB={false}>
        <ResultBanner s={v} />
      </I18nProvider>,
    );
    expect(html).toMatch(/You win/i);
    e.stop();
  });
});

// Regression (live run): after both players left, the spectator's hand log named every action
// "0x0000…0000" (the seats were empty again); a new occupant would have been called "You".
it('the hand log names the players of that hand, even after their seats were emptied or retaken', async () => {
  const running: Snapshot = {
    tableId: 1n,
    table: table(p, [{ owner: OTHER, established: true }, { owner: OTHER2, established: true }], { hasHistory: true }),
    hand: { ...hand({ handId: 1n, pot: 0n, players: [{ seat: 0 } as never, { seat: 1 } as never] }), state: HandState.Bet, startBlock: 90n },
    obligations: [],
    blockNumber: 100n,
    timestamp: 1n,
  };
  let snap = running;
  let logs = [started(90n)];
  const e = await engine(() => snap, () => logs);
  await e.tick();
  // The hand ends, both leave, ME sits on seat 0.
  snap = { ...running, table: table(p, [{ owner: ME, established: false }], { hasHistory: true }), hand: { ...idleHand(1n), startBlock: 90n }, blockNumber: 110n };
  logs = [...logs, awarded(105n), ended(105n)];
  await e.tick();
  const v = e.view()!;
  function Names({ s }: { s: TableSnapshot }) {
    const who = useWho(s);
    return <span>{`${who(0)} | ${who(1)}`}</span>;
  }
  const html = renderToString(
    <I18nProvider lang="en" showBB={false}>
      <Names s={v} />
    </I18nProvider>,
  );
  expect(html).not.toMatch(/You|0x0000/);
  expect(html).toContain(OTHER.slice(0, 6));
  expect(html).toContain(OTHER2.slice(0, 6));
  e.stop();
});

// Bots started the next hand within seconds and the showdown vanished at once.
describe('finished hand stays on screen (hold)', () => {
  const endHand = async (showdown: boolean) => {
    const running: Snapshot = {
      tableId: 1n,
      table: table(p, [{ owner: ME, established: true }, { owner: OTHER2, established: true }], { hasHistory: true }),
      hand: { ...hand({ handId: 1n, pot: 0n, players: [{ seat: 0 } as never, { seat: 1 } as never] }), state: HandState.Bet, startBlock: 90n },
      obligations: [],
      blockNumber: 100n,
      timestamp: 1n,
    };
    let snap = running;
    let logs = [started(90n)];
    const e = await engine(() => snap, () => logs);
    await e.tick();
    snap = { ...running, hand: { ...idleHand(1n), startBlock: 90n }, blockNumber: 110n };
    logs = [...logs, ...(showdown ? [ev('CardRevealed', { tableId: 1n, handId: 1n, deckIndex: 0, cardId: 12 }, 104n)] : []), awarded(105n), ended(105n)];
    await e.tick();
    return { e, setSnap: (x: Snapshot) => (snap = x), running };
  };

  it('keeps the showdown 6 s after HandEnded even when the next hand starts; the next hand shows as upcoming', async () => {
    const { e, setSnap, running } = await endHand(true);
    const t0 = Date.now();
    expect(e.view(t0)!.result).not.toBeNull();
    // The next hand starts (key generation): the old result stays, the new hand is "upcoming".
    setSnap({ ...running, hand: { ...hand({ handId: 2n, pot: 0n, players: [{ seat: 0 } as never, { seat: 1 } as never] }), state: HandState.KeyGen, startBlock: 120n }, blockNumber: 121n });
    await e.tick();
    const held = e.view(t0 + 5000)!;
    expect(held.result?.handId).toBe(1n);
    expect(held.upcoming?.hand.handId).toBe(2n);
    const after = e.view(t0 + 6500)!;
    expect(after.result).toBeNull();
    expect(after.upcoming).toBeUndefined();
    expect(after.hand.handId).toBe(2n);
    e.stop();
  });

  it('3 s without a showdown, and never over my own betting turn', async () => {
    const { e, setSnap, running } = await endHand(false);
    const t0 = Date.now();
    e.view(t0);
    setSnap({ ...running, hand: { ...hand({ handId: 2n, pot: 0n, players: [{ seat: 0 } as never, { seat: 1 } as never] }), state: HandState.KeyGen, startBlock: 120n }, blockNumber: 121n });
    await e.tick();
    expect(e.view(t0 + 2000)!.result?.handId).toBe(1n);
    expect(e.view(t0 + 3500)!.result).toBeNull();
    // A new hold, then my turn to bet in the next hand: the hold ends at once.
    const { e: e2, setSnap: set2, running: r2 } = await endHand(true);
    const t1 = Date.now();
    e2.view(t1);
    set2({ ...r2, hand: { ...hand({ handId: 2n, pot: 0n, toAct: 0, players: [{ seat: 0 } as never, { seat: 1 } as never] }), state: HandState.Bet, startBlock: 120n }, blockNumber: 121n });
    await e2.tick();
    expect(e2.view(t1 + 1000)!.hand.handId).toBe(2n);
    e.stop();
    e2.stop();
  });
});

// Players asked to keep seeing their own cards, folded ones too, until the next hand.
describe('own hole cards after the hand (CLIENT §4 "Own cards")', () => {
  const players = [{ seat: 0 } as never, { seat: 1 } as never];
  const running: Snapshot = {
    tableId: 1n,
    table: table(p, [{ owner: ME, established: true }, { owner: OTHER2, established: true }], { hasHistory: true }),
    hand: { ...hand({ handId: 1n, pot: 0n, players }), state: HandState.Bet, startBlock: 90n },
    obligations: [],
    blockNumber: 100n,
    timestamp: 1n,
  };
  const over: Snapshot = { ...running, hand: { ...idleHand(1n), startBlock: 90n }, blockNumber: 110n };
  const play = async (after: Snapshot) => {
    let snap = running;
    let logs = [started(90n)];
    const e = await engine(() => snap, () => logs);
    // Decrypted while the hand ran (readOwnCards needs the master secret, which this engine lacks).
    (e as unknown as { ownCards: Map<string, number[]> }).ownCards.set('1', [5, 18]);
    await e.tick();
    expect(e.view()!.myHole).toEqual([5, 18]);
    snap = after;
    logs = [...logs, awarded(105n), ended(105n)];
    await e.tick();
    return { e, next: async (x: Snapshot) => ((snap = x), e.tick()) };
  };

  it('stay with the result and go with it: never carried into the next hand', async () => {
    const { e, next } = await play(over);
    const t0 = Date.now();
    expect(e.view(t0)).toMatchObject({ result: { handId: 1n }, myHole: [5, 18] });
    await next({ ...running, hand: { ...hand({ handId: 2n, pot: 0n, players }), state: HandState.KeyGen, startBlock: 120n }, blockNumber: 121n });
    const held = e.view(t0 + 2000)!;
    expect(held.myHole).toEqual([5, 18]);
    expect(held.upcoming!.myHole).toBeNull();
    const after = e.view(t0 + 7000)!;
    expect(after.hand.handId).toBe(2n);
    expect(after.myHole).toBeNull();
    e.stop();
  });

  it('are gone once the player left the seat', async () => {
    const { e } = await play({ ...over, table: table(p, [null, { owner: OTHER2, established: true }], { hasHistory: true }) });
    expect(e.view()!.mySeat).toBeNull();
    expect(e.view()!.myHole).toBeNull();
    e.stop();
  });
});
