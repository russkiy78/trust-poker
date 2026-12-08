// SPDX-License-Identifier: UNLICENSED
// activity.ts: the report built from logs (seats across the window's start, people and bots apart,
// hands with people and bots only, results of closed and open seats, money and chat) and its text.
import { describe, expect, it } from 'vitest';
import { formatReport, summarize, timeAt, usd, type ActivityInput, type Ev } from './activity';

const A = '0x00000000000000000000000000000000000000a1'; // a person seated before the window
const B = '0x00000000000000000000000000000000000000b1'; // a declared bot
const C = '0x00000000000000000000000000000000000000c1'; // a new person
const D = '0x00000000000000000000000000000000000000d1'; // an undeclared seat named bot_…
const E = '0x00000000000000000000000000000000000000e1'; // adds money, never sits
const ZERO = '0x0000000000000000000000000000000000000000';

const params = (o: Record<string, unknown> = {}) => ({ name: 'friday', inviteSigner: ZERO, smallBlind: 1n, bigBlind: 2n, maxSeats: 6, mode: 0, bond: 20n, ...o });
let li = 0;
const ev = (name: string, block: number, args: Record<string, unknown>): Ev => ({ name, block: BigInt(block), logIndex: li++, args });
const join = (block: number, seat: number, owner: string, buyIn: bigint, botKind = 0, tableId = 1n) => ev('SeatJoined', block, { tableId, seat, owner, buyIn, botKind });
const hand = (block: number, handId: bigint, roster: number[]) => ev('HandStarted', block, { tableId: 1n, handId, roster });

function input(): ActivityInput {
  return {
    network: 'Test',
    coreAddress: '0x00000000000000000000000000000000000000ff',
    deployBlock: 1n,
    fromBlock: 100n,
    toBlock: 200n,
    fromTime: 1000,
    toTime: 2000,
    core: [
      ev('TableCreated', 5, { tableId: 1n, host: A, params: params() }),
      join(6, 0, A, 200n),
      join(110, 1, B, 200n, 1),
      join(112, 3, D, 200n),
      join(120, 2, C, 100n),
      hand(130, 1n, [0, 1, 2, 3]),
      ev('OffenderPenalized', 135, { tableId: 1n, handId: 1n, seat: 2, penalty: 5n }),
      ev('PotAwarded', 136, { tableId: 1n, handId: 1n, level: 0, amount: 30n, winners: [2] }),
      ev('HandEnded', 137, { tableId: 1n, handId: 1n, outcome: 0 }),
      ev('SeatLeft', 140, { tableId: 1n, seat: 2, owner: C, released: 150n }),
      hand(150, 2n, [0, 1, 3]),
      ev('ActionTaken', 151, { tableId: 1n, handId: 2n, seat: 0, action: 0, streetTotal: 0n, timedOut: true }),
      ev('HandEnded', 152, { tableId: 1n, handId: 2n, outcome: 0 }),
      hand(160, 3n, [1, 3]),
      ev('HandEnded', 161, { tableId: 1n, handId: 3n, outcome: 2 }),
      ev('TableCreated', 170, { tableId: 2n, host: E, params: params({ name: '', inviteSigner: E }) }),
    ],
    bank: [ev('Deposited', 105, { player: E, amount: 500n })],
    chat: [ev('Message', 131, { tableId: 1n, owner: C, seat: 2, text: 'hi' })],
    names: [ev('NameSet', 115, { owner: C, key: '0x', name: 'carol' })],
    nameOf: { [A]: 'alice', [B]: 'bot_one', [C]: 'carol', [D]: 'bot_two', [E]: '' },
    anchors: [
      [100n, 1000],
      [200n, 2000],
    ],
    openSeats: { '1:0': 260n, '1:1': 200n, '1:3': 200n },
  };
}

describe('activity', () => {
  it('interpolates block times between anchors and clamps outside them', () => {
    const anchors: [bigint, number][] = [
      [100n, 1000],
      [200n, 2000],
      [300n, 2500],
    ];
    expect(timeAt(anchors, 150n)).toBe(1500);
    expect(timeAt(anchors, 250n)).toBe(2250);
    expect(timeAt(anchors, 50n)).toBe(1000);
    expect(timeAt(anchors, 400n)).toBe(2500);
  });

  it('counts tables, hands, people and bots apart', () => {
    const r = summarize(input());
    expect(r.sinceDeploy).toBe(false);
    expect(r.tables).toMatchObject({ played: 1, created: 1, createdPublic: 0, createdPrivate: 1 });
    expect(r.tables.list.map((t) => t.id)).toEqual(['1', '2']);
    const t1 = r.tables.list[0]!;
    expect(t1).toMatchObject({ name: 'friday', hands: 3, peopleHands: 1, botOnlyHands: 1, messages: 1, createdAt: null, firstHand: 1300, lastHand: 1600 });
    expect(t1.people.map((a) => a.toLowerCase()).sort()).toEqual([A, C]);
    expect(t1.bots.map((a) => a.toLowerCase()).sort()).toEqual([B, D]);
    expect(r.hands).toMatchObject({ started: 3, ended: 3, peopleHands: 1, botOnlyHands: 1, humanTimeouts: 1, humanPenalties: 1 });
    expect(r.hands.outcomes).toEqual({ Settled: 2, CancelledPreDeal: 1 });
  });

  it('describes each person: hands, time seated, result, money, chat', () => {
    const r = summarize(input());
    expect(r.people.map((p) => p.name || p.address.toLowerCase())).toEqual(['alice', 'carol', E]);
    const [alice, carol, e] = r.people;
    // Seated before the window and still seated: the whole window, result from the open stack.
    expect(alice).toMatchObject({ sat: true, isNew: false, joins: 0, hands: 2, actions: 1, timeouts: 1, seatSeconds: 1000, result: 40n, tables: ['1'] });
    // Joined and left inside the window: released − (buy-in + bond).
    expect(carol).toMatchObject({ sat: true, isNew: true, joins: 1, hands: 1, penalties: 1, potsWon: 1, seatSeconds: 200, result: 30n, messages: 1, firstSeen: 1150, lastSeen: 1400 });
    expect(e).toMatchObject({ sat: false, deposits: 1, deposited: 500n, result: null });
    expect(r.money).toMatchObject({ deposits: 1, deposited: 500n, withdrawals: 0 });
    expect(r.chat).toEqual({ messages: 1, reactions: 0 });
    expect(r.newNames).toEqual([{ address: expect.stringMatching(/^0x0+c1$/i), name: 'carol' }]);
    expect(r.bots.map((b) => b.name)).toEqual(['bot_one', 'bot_two']);
  });

  it('leaves the result unknown when an open seat could not be read', () => {
    const d = input();
    d.openSeats = {};
    expect(summarize(d).people[0]!.result).toBeNull();
  });

  it('notes a window that starts at the deploy', () => {
    const d = input();
    d.deployBlock = 100n;
    expect(summarize(d).sinceDeploy).toBe(true);
  });

  it('prints dollars and the report', () => {
    expect(usd(1234n)).toBe('$12.34');
    expect(usd(-5n)).toBe('-$0.05');
    expect(usd(40n, true)).toBe('+$0.40');
    const d = input();
    const text = formatReport(summarize(d), d.nameOf);
    expect(text).toContain('Summary: 1 table(s) played, 3 hand(s); 2 person(s) sat down (1 new at this core), 1 hand(s) with two or more people; 2 bot(s) played.');
    expect(text).toContain('bots only (no person dealt in): 1');
    expect(text).toMatch(/alice +0x0000…00A1 +1 +2 +1 +17m +\+\$0\.40/);
    expect(text).toContain('Active without sitting down:\n  0x0000…00e1: added $5.00 · 00:17');
    expect(text).toContain('New nicknames: carol');
  });
});
