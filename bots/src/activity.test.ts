// SPDX-License-Identifier: MIT OR Apache-2.0
// activity.ts: the report built from logs (seats across the window's start, people, own accounts and
// bots apart, new people, hands with people and bots only, results of closed and open seats checked
// against the burned chips, several cores, gas by owner and session key, days), its text, the window
// options, the cores live in a window and the ABIs of a deploy commit.
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { iTrustPokerAbi } from '@trust-poker/core';
import { abisOf, formatReport, gasText, liveDuring, parseTime, summarize, timeAt, usd, windowOf, type ActivityInput, type CoreInput, type Ev } from './activity';
import { REPO_ROOT } from './config';

const A = '0x00000000000000000000000000000000000000a1'; // a person seated before the window
const B = '0x00000000000000000000000000000000000000b1'; // a declared bot
const C = '0x00000000000000000000000000000000000000c1'; // a new person
const D = '0x00000000000000000000000000000000000000d1'; // an undeclared seat named bot_…
const E = '0x00000000000000000000000000000000000000e1'; // adds money, never sits
const F = '0x00000000000000000000000000000000000000f1'; // the operator's own account
const SA = '0x000000000000000000000000000000000000005a'; // A's session key
const SB = '0x000000000000000000000000000000000000005b'; // B's session key, then B's second one
const SB2 = '0x000000000000000000000000000000000000005c';
const X = '0x0000000000000000000000000000000000000099'; // a stranger sending a trigger
const ZERO = '0x0000000000000000000000000000000000000000';

const params = (o: Record<string, unknown> = {}) => ({ name: 'friday', inviteSigner: ZERO, smallBlind: 1n, bigBlind: 2n, maxSeats: 6, mode: 0, bond: 20n, ...o });
let li = 0;
const ev = (name: string, block: number, args: Record<string, unknown>): Ev => ({ name, block: BigInt(block), logIndex: li++, args });
const join = (block: number, seat: number, owner: string, buyIn: bigint, botKind = 0, tableId = 1n, operator = ZERO) => ev('SeatJoined', block, { tableId, seat, owner, operator, buyIn, botKind });
const hand = (block: number, handId: bigint, roster: number[], tableId = 1n) => ev('HandStarted', block, { tableId, handId, roster });

function core(o: Partial<CoreInput> = {}): CoreInput {
  return {
    label: '',
    address: '0x00000000000000000000000000000000000000ff',
    deployBlock: 1n,
    deployedAt: null,
    core: [
      ev('TableCreated', 5, { tableId: 1n, host: A, params: params() }),
      join(6, 0, A, 200n, 0, 1n, SA),
      // A won 30 chips before the window: its stack + bond at the window's start is 250.
      join(110, 1, B, 200n, 1, 1n, SB),
      join(112, 3, D, 200n),
      join(120, 2, C, 100n),
      hand(130, 1n, [0, 1, 2, 3]),
      ev('OffenderPenalized', 135, { tableId: 1n, handId: 1n, seat: 2, penalty: 5n }),
      ev('PotAwarded', 136, { tableId: 1n, handId: 1n, level: 0, amount: 30n, winners: [2] }),
      ev('HandEnded', 137, { tableId: 1n, handId: 1n, outcome: 0 }),
      ev('SeatLeft', 140, { tableId: 1n, seat: 2, owner: C, released: 150n }),
      ev('OperatorChanged', 145, { tableId: 1n, seat: 1, oldOperator: SB, newOperator: SB2 }),
      hand(150, 2n, [0, 1, 3]),
      ev('ActionTaken', 151, { tableId: 1n, handId: 2n, seat: 0, action: 0, streetTotal: 0n, timedOut: true }),
      ev('HandEnded', 152, { tableId: 1n, handId: 2n, outcome: 0 }),
      hand(160, 3n, [1, 3]),
      ev('HandEnded', 161, { tableId: 1n, handId: 3n, outcome: 2 }),
      ev('TableCreated', 170, { tableId: 2n, host: E, params: params({ name: '', inviteSigner: E }) }),
    ],
    bank: [ev('Deposited', 105, { player: E, amount: 500n }), ev('Burned', 138, { amount: 0n })],
    chat: [ev('Message', 131, { tableId: 1n, owner: C, seat: 2, text: 'hi' })],
    startSeats: { '1:0': 250n },
    // A: 250 at the start → 290; B: 220 → 200; D: 220 → 230; C: 120 in → 150 out. Sum of results:
    // A +40, B −20, D +10, C +30 = +60 ≠ 0, so the fixture's check is not zero (it is not a real game).
    openSeats: { '1:0': 290n, '1:1': 200n, '1:3': 230n },
    ...o,
  };
}

function input(o: Partial<ActivityInput> = {}): ActivityInput {
  return {
    network: 'Test',
    realMoney: false,
    fromBlock: 100n,
    toBlock: 200n,
    fromTime: 1000,
    toTime: 2000,
    cores: [core()],
    names: [ev('NameSet', 115, { owner: C, key: '0x', name: 'carol' })],
    nameOf: { [A]: 'alice', [B]: 'bot_one', [C]: 'carol', [D]: 'bot_two', [E]: '', [F]: 'me' },
    anchors: [
      [100n, 1000],
      [200n, 2000],
    ],
    knownBefore: [A],
    own: [],
    historyFrom: 1n,
    gas: null,
    deploys: [],
    ...o,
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
    expect(r.counts).toEqual({ active: 3, sat: 2, played: 2, playedWithPeople: 2, new: 2, newPlayed: 1, bots: 2 });
  });

  it('describes each person: hands, time seated, result from the window start, money, chat, new or not', () => {
    const r = summarize(input());
    expect(r.people.map((p) => p.name || p.address.toLowerCase())).toEqual(['alice', 'carol', E]);
    const [alice, carol, e] = r.people;
    // Seated before the window and still seated: the whole window, result from its stack at the start.
    expect(alice).toMatchObject({ sat: true, isNew: false, joins: 0, hands: 2, peopleHands: 1, actions: 1, timeouts: 1, seatSeconds: 1000, result: 40n, tables: ['1'] });
    // Joined and left inside the window: released − (buy-in + bond).
    expect(carol).toMatchObject({ sat: true, isNew: true, joins: 1, hands: 1, penalties: 1, penaltyChips: 5n, potsWon: 1, seatSeconds: 200, result: 30n, messages: 1, firstSeen: 1150, lastSeen: 1400 });
    expect(e).toMatchObject({ sat: false, isNew: true, deposits: 1, deposited: 500n, result: null });
    expect(r.money).toMatchObject({ deposits: 1, deposited: 500n, withdrawals: 0, results: { won: 70n, lost: 0n, net: 70n, unknown: 0 } });
    expect(r.chat).toEqual({ messages: 1, reactions: 0 });
    expect(r.newNames).toEqual([{ address: expect.stringMatching(/^0x0+c1$/i), name: 'carol' }]);
    expect(r.bots.map((b) => b.name)).toEqual(['bot_one', 'bot_two']);
    expect(r.botMoney.results).toEqual({ won: 10n, lost: 20n, net: -10n, unknown: 0 });
    expect(r.check).toBe(60n);
  });

  it('adds top-ups after the window start to the stack at the start', () => {
    const c = core();
    c.core.push(ev('ToppedUp', 175, { tableId: 1n, seat: 0, stackAdded: 50n, bondAdded: 0n }));
    c.openSeats = { ...c.openSeats, '1:0': 340n };
    expect(summarize(input({ cores: [c] })).people[0]!.result).toBe(40n);
  });

  it('leaves the result unknown when a seat could not be read at the start or the end', () => {
    expect(summarize(input({ cores: [core({ openSeats: {} })] })).people[0]!.result).toBeNull();
    const r = summarize(input({ cores: [core({ startSeats: {} })] }));
    expect(r.people[0]!.result).toBeNull();
    expect(r.money.results.unknown).toBe(1);
    expect(r.check).toBeNull();
  });

  it('balances every chip: people + own accounts + bots + burned = 0', () => {
    const c: CoreInput = {
      ...core(),
      core: [
        ev('TableCreated', 5, { tableId: 1n, host: A, params: params({ bond: 0n }) }),
        join(110, 0, A, 100n),
        join(111, 1, F, 100n),
        join(112, 2, B, 100n, 1),
        hand(120, 1n, [0, 1, 2]),
        ev('SeatLeft', 130, { tableId: 1n, seat: 0, owner: A, released: 60n }),
        ev('SeatLeft', 131, { tableId: 1n, seat: 1, owner: F, released: 110n }),
        ev('SeatLeft', 132, { tableId: 1n, seat: 2, owner: B, released: 125n }),
      ],
      bank: [ev('Burned', 129, { amount: 5n })],
      chat: [],
      startSeats: {},
      openSeats: {},
    };
    const r = summarize(input({ cores: [c], own: [F], names: [] }));
    expect(r.people.map((p) => p.name)).toEqual(['alice']);
    expect(r.own.map((p) => p.name)).toEqual(['me']);
    expect(r.money.results.net).toBe(-40n);
    expect(r.ownMoney.results.net).toBe(10n);
    expect(r.botMoney.results.net).toBe(25n);
    expect(r.burned).toBe(5n);
    expect(r.check).toBe(0n);
    // The operator's own account plays as a person in the hand's count, not in the people's.
    expect(r.hands.peopleHands).toBe(1);
    expect(r.counts).toMatchObject({ active: 1, sat: 1, played: 1, playedWithPeople: 1 });
    expect(r.days.find((x) => x.hands)!.played).toBe(1);
    const text = formatReport(r, input().nameOf);
    expect(text).toContain('Check: people -$0.40 + you +$0.35 + burned +$0.05 = $0.00 (every chip accounted for)');
    expect(text).toContain('your accounts (me) won $0.10, lost $0.00, net +$0.10');
  });

  it('keeps the tables of several cores apart and sums a person over them', () => {
    const second: CoreInput = {
      ...core(),
      label: 'b',
      address: '0x00000000000000000000000000000000000000fe',
      deployBlock: 150n,
      core: [ev('TableCreated', 151, { tableId: 1n, host: C, params: params({ name: 'saturday' }) }), join(152, 0, C, 100n), ev('SeatLeft', 190, { tableId: 1n, seat: 0, owner: C, released: 125n })],
      bank: [],
      chat: [],
      startSeats: {},
      openSeats: {},
    };
    const r = summarize(input({ cores: [core({ label: 'a' }), second] }));
    expect(r.tables.list.map((t) => `${t.id} ${t.name}`)).toEqual(['a:1 friday', 'a:2 ', 'b:1 saturday']);
    const carol = r.people.find((p) => p.name === 'carol')!;
    expect(carol).toMatchObject({ joins: 2, tables: ['a:1', 'b:1'], result: 35n });
    expect(r.cores.map((c) => c.label)).toEqual(['a', 'b']);
  });

  it('charges gas to the owner through its session keys, others apart, and counts unpriced transactions', () => {
    const gas = {
      txs: [
        { hash: '0x1', from: SA, fee: 10n },
        { hash: '0x2', from: A, fee: 5n },
        { hash: '0x3', from: SB, fee: 7n },
        { hash: '0x4', from: SB2, fee: 3n },
        { hash: '0x5', from: X, fee: 1n },
      ],
      sent: { [SA]: 3, [A]: 1, [SB]: 1, [SB2]: 1, [X]: 1 },
      symbol: 'XPL',
      decimals: 18,
      usd: null,
    };
    const r = summarize(input({ gas, deploys: [{ label: 'core', txs: 2, fee: 100n }] }));
    const alice = r.people[0]!;
    expect(alice).toMatchObject({ gasFee: 15n, gasTxs: 2, sentTxs: 4 });
    expect(r.bots.find((b) => b.name === 'bot_one')).toMatchObject({ gasFee: 10n, gasTxs: 2, sentTxs: 2 });
    expect(r.gas).toMatchObject({ people: 15n, bots: 10n, own: 0n, others: 1n, txs: { people: 2, bots: 2, own: 0, others: 1 }, unpriced: 2, deploy: 100n, deployTxs: 2 });
  });

  it('splits the window into UTC days', () => {
    const day = 86400;
    const r = summarize(
      input({
        fromTime: 10 * day - 500,
        toTime: 10 * day + 500,
        anchors: [
          [100n, 10 * day - 500],
          [200n, 10 * day + 500],
        ],
      }),
    );
    expect(r.days.map((x) => [x.day, x.hands, x.played, x.newPeople, x.deposited, x.messages])).toEqual([
      ['1970-01-10', 1, 2, 2, 500n, 1],
      ['1970-01-11', 2, 1, 0, 0n, 0],
    ]);
  });

  it('notes a window that starts at the deploy', () => {
    expect(summarize(input({ cores: [core({ deployBlock: 100n })] })).sinceDeploy).toBe(true);
  });

  it('prints dollars, gas and the report', () => {
    expect(usd(1234n)).toBe('$12.34');
    expect(usd(-5n)).toBe('-$0.05');
    expect(usd(40n, true)).toBe('+$0.40');
    const g = { symbol: 'XPL', decimals: 18, usd: 0.5 };
    expect(gasText(1234567890000000n, g)).toBe('0.00123 XPL (~$0.00062)');
    expect(gasText(580000000000n, { ...g, usd: null })).toBe('0.00000058 XPL');
    expect(gasText(2n * 10n ** 18n, g)).toBe('2 XPL (~$1.00)');
    expect(gasText(0n, g)).toBe('0 XPL (~$0.00)');
    const d = input();
    const text = formatReport(summarize(d), d.nameOf);
    expect(text.split('\n')[0]).toBe('Trust Poker activity · Test (test money)');
    expect(formatReport(summarize({ ...d, realMoney: true }), d.nameOf).split('\n')[0]).toBe('Trust Poker activity · Test (real money)');
    expect(text).toContain('People (bots and your own accounts apart): 3 active, 2 sat down, 2 played, 2 with other people');
    expect(text).toContain('New on the network: 2 (1 of them played)');
    expect(text).toContain('bots only (no person dealt in): 1');
    expect(text).toMatch(/alice +0x0000…00A1 +1 +2 +1 +17m +\+\$0\.40/);
    expect(text).toContain('Active without sitting down:\n  0x0000…00e1 [new]: added $5.00 · 00:17');
    expect(text).toContain('New nicknames: carol');
    expect(text).toContain('Check: people +$0.70 + you -$0.10 + burned $0.00 = +$0.60');
  });
});

describe('activity window', () => {
  const now = parseTime('2026-12-13T16:30');

  it('parses dates and times as UTC unless a zone is given', () => {
    expect(parseTime('2026-12-07')).toBe(Date.UTC(2026, 11, 7) / 1000);
    expect(parseTime('2026-12-07T08:30')).toBe(Date.UTC(2026, 11, 7, 8, 30) / 1000);
    expect(parseTime('2026-12-07T08:30+01:00')).toBe(Date.UTC(2026, 11, 7, 7, 30) / 1000);
    expect(() => parseTime('yesterday')).toThrow(/not a date/);
  });

  it('gives the last hours or days, a calendar week, or two times', () => {
    expect(windowOf({}, now)).toEqual({ from: now - 86400, to: now });
    expect(windowOf({ hours: 6 }, now)).toEqual({ from: now - 6 * 3600, to: now });
    expect(windowOf({ days: 7 }, now)).toEqual({ from: now - 7 * 86400, to: now });
    // Sunday 2026-12-13: the week began on Monday 2026-12-07.
    expect(windowOf({ week: true }, now)).toEqual({ from: parseTime('2026-12-07'), to: now });
    expect(windowOf({ week: '2026-11-30' }, now)).toEqual({ from: parseTime('2026-11-30'), to: parseTime('2026-12-07') - 1 });
    expect(windowOf({ week: '2026-12-03' }, now)).toEqual({ from: parseTime('2026-11-30'), to: parseTime('2026-12-07') - 1 });
    expect(windowOf({ from: '2026-12-10', to: '2026-12-11' }, now)).toEqual({ from: parseTime('2026-12-10'), to: parseTime('2026-12-11') });
    expect(windowOf({ from: '2026-12-10', to: '2027-01-01' }, now)).toEqual({ from: parseTime('2026-12-10'), to: now });
  });

  it('refuses conflicting or empty windows', () => {
    expect(() => windowOf({ hours: 1, week: true }, now)).toThrow(/one of/);
    expect(() => windowOf({ to: '2026-12-10' }, now)).toThrow(/--to needs --from/);
    expect(() => windowOf({ from: '2026-12-12', to: '2026-12-11' }, now)).toThrow(/before/);
    expect(() => windowOf({ week: '2026-12-14' }, now)).toThrow(/not begun/);
    expect(() => windowOf({ days: 0 }, now)).toThrow(/positive/);
  });

  it('picks the cores live during the window', () => {
    const list = [{ startBlock: 10n }, { startBlock: 50n }, { startBlock: 90n }];
    expect(liveDuring(list, 60n, 100n)).toEqual([list[1], list[2]]);
    expect(liveDuring(list, 20n, 40n)).toEqual([list[0]]);
    expect(liveDuring(list, 50n, 60n)).toEqual([list[1]]);
    expect(liveDuring(list, 95n, 99n)).toEqual([list[2]]);
    expect(liveDuring(list, 1n, 5n)).toEqual([]);
  });

  it("decodes a core with its deploy commit's ABIs, the current ones without a commit", () => {
    const head = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const events = (abi: readonly { type: string; name?: string }[]) => abi.filter((i) => i.type === 'event').map((i) => i.name).sort();
    expect(events(abisOf({ abiCommit: head }).core as never)).toEqual(events(iTrustPokerAbi as never));
    expect(abisOf({ abiCommit: null }).core).toBe(iTrustPokerAbi);
  });
});
