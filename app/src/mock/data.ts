// SPDX-License-Identifier: MIT OR Apache-2.0
// Static mock data for the lobby, account, onboarding, settings and hand history.
import { cards, type CardId } from '../model/cards';
import { buildHistory, type HandRecord, type PokerEvent } from '../model/events';
import { lobbyTableFromView } from '../model/lobby';
import type { AccountState, DeviceInfo, LobbyTable, RpcEndpoint, TableChatLine, TableSnapshot } from '../model/snapshot';
import { Action, HandOutcome, HandState, SeatStatus, Street, type Address, type TableView } from '../model/types';
import { ME, MY_SESSION, mkAddr, mkHash, params, table } from './build';
import { SCENARIOS, huEvents } from './scenarios';

/** One XPL (the mock network is Plasma Testnet: gas in XPL, money in USDC). */
const XPL = 10n ** 18n;
const now = () => Math.floor(Date.now() / 1000);

// ------------------------------------------------------------------ lobby

/** A mock table: its full view (to open it without a scenario) and its hand's state. */
export interface MockTable {
  tableId: bigint;
  table: TableView;
  hand: { state: HandState; street: Street };
}

/** A table from a scenario frame; `mine = false` puts another player in the account's seat. */
function fromScenario(id: string, frame = 0, mine = true): MockTable {
  const sc = SCENARIOS.find((s) => s.id === id)!;
  const s = sc.frames[frame]!.build(now());
  const other = mkAddr(`lobby:${id}:other`);
  const seats = mine ? s.table.seats : s.table.seats.map((x) => (x.owner === ME ? { ...x, owner: other, operator: other } : x));
  return { tableId: sc.tableId, table: { ...s.table, seats }, hand: { state: s.hand.state, street: s.hand.street } };
}

function idleTable(tableId: bigint, p: ReturnType<typeof params>, seated: number, over: { invite?: Address; host?: Address } = {}): MockTable {
  const seats = Array.from({ length: p.maxSeats }, (_, i) => (i < seated ? { owner: mkAddr(`lobby:${tableId}:${i}`), stack: p.maxBuyIn / 2n } : null));
  return {
    tableId,
    table: table({ ...p, inviteSigner: over.invite ?? p.inviteSigner }, seats, { host: over.host ?? p.inviteSigner, handId: 0n }),
    hand: { state: HandState.Idle, street: Street.Preflop },
  };
}

/** The mock tables. PROTOCOL §4.6: the lobby lists only tables where someone sits. */
export function mockTables(): MockTable[] {
  const inviteSigner = mkAddr('invite-signer:40');
  return [
    fromScenario('hu', 7),
    fromScenario('sidepots', 0),
    fromScenario('protocol', 1),
    fromScenario('redeal', 4, false),
    fromScenario('timeouts', 1, false),
    fromScenario('sitout', 0, false),
    fromScenario('ninemax', 0),
    fromScenario('allin', 0, false),
    idleTable(33n, params({ maxSeats: 2, bigBlind: 100n, smallBlind: 50n, minBuyIn: 4000n, maxBuyIn: 20000n, bond: 1000n, name: 'High stakes', chat: true }), 1),
    idleTable(34n, params({ maxSeats: 6, bigBlind: 200n, smallBlind: 100n, minBuyIn: 8000n, maxBuyIn: 40000n, bond: 2000n, name: 'Бот-тренировка', maxMediumBots: 2, maxStrongBots: 1 }), 1),
    idleTable(36n, params({ maxSeats: 9, bigBlind: 2n, smallBlind: 1n, minBuyIn: 80n, maxBuyIn: 400n, bond: 20n }), 3),
    idleTable(40n, params({ maxSeats: 6, bigBlind: 20n, smallBlind: 10n, minBuyIn: 800n, maxBuyIn: 4000n, bond: 200n, name: 'Friday friends', chat: true }), 2, { invite: inviteSigner, host: mkAddr('host:40') }),
    idleTable(41n, params({ maxSeats: 2, bigBlind: 10n, smallBlind: 5n, minBuyIn: 400n, maxBuyIn: 2000n, bond: 100n, maxMediumBots: 1 }), 1, { invite: mkAddr('invite-signer:41'), host: ME }),
  ];
}

export function mockLobby(): LobbyTable[] {
  return mockTables().map((t) => lobbyTableFromView(t.tableId, t.table, t.hand));
}

// ------------------------------------------------------------------ account

export function mockAccount(): AccountState {
  const t = now();
  return {
    wallet: { kind: 'browser', name: 'Browser wallet', owner: ME },
    gas: (5n * XPL) / 100n,
    money: 2500n,
    chips: 996_260n,
    seats: [
      { tableId: 7n, seat: 0, stack: 1_740n, bond: 100n, inHand: true, leaving: false },
      { tableId: 3n, seat: 2, stack: 2_000n, bond: 200n, inHand: false, leaving: false },
    ],
    sessions: [
      {
        keyNumber: 1,
        address: MY_SESSION,
        grant: { owner: ME, session: MY_SESSION, tableId: 7n, maxLock: 3000n, expiry: BigInt(t + 20 * 3600 + 14 * 60), salt: 1n },
        grantId: mkHash('grant:me'),
        spent: 1340n,
        revoked: false,
        gas: (9n * XPL) / 1000n,
      },
      {
        keyNumber: 0,
        address: mkAddr('session:me:0'),
        grant: { owner: ME, session: mkAddr('session:me:0'), tableId: 3n, maxLock: 4000n, expiry: BigInt(t - 2 * 3600), salt: 0n },
        grantId: mkHash('grant:me:old'),
        spent: 1700n,
        revoked: true,
        gas: (4n * XPL) / 10000n,
      },
    ],
  };
}

export const NO_ACCOUNT: AccountState = { wallet: null, gas: 0n, money: 0n, chips: 0n, sessions: [] };

// ------------------------------------------------------------------ onboarding

export function mockDevice(): DeviceInfo {
  return { threads: 16, shuffleSeconds: 0.2 };
}

// ------------------------------------------------------------------ settings

/** Mock RPC list: the Plasma Testnet endpoints (networks/plasma-testnet.json) and an example of a player's own. */
export function mockRpc(real = false): RpcEndpoint[] {
  if (real)
    return [
      { url: 'https://rpc.plasma.to', provider: 'primary', official: true, enabled: true, latencyMs: 71 },
      { url: 'https://plasma.gateway.tenderly.co', provider: 'plasma.gateway.tenderly.co', official: true, enabled: true, latencyMs: 88 },
    ];
  return [
    { url: 'https://testnet-rpc.plasma.to', provider: 'primary', official: true, enabled: true, latencyMs: 71 },
    { url: 'https://plasma-testnet.gateway.tenderly.co', provider: 'plasma-testnet.gateway.tenderly.co', official: true, enabled: true, latencyMs: 88 },
    { url: 'https://plasma-testnet.example.org/rpc', provider: 'plasma-testnet.example.org', official: false, enabled: true, latencyMs: null, lastError: '429' },
  ];
}

// ------------------------------------------------------------------ hand history

function hand(id: bigint, t: number, roster: number[], button: number, sb: number, bb: number, body: PokerEvent[], outcome: HandOutcome = HandOutcome.Settled): PokerEvent[] {
  return [
    { type: 'HandStarted', handId: id, time: t, roster, buttonSeat: button, sbSeat: sb, bbSeat: bb },
    ...body,
    { type: 'HandEnded', handId: id, outcome },
  ];
}
const st = (id: bigint, street: Street): PokerEvent => ({ type: 'StateChanged', handId: id, state: HandState.Bet, street, deadline: 0n });
const ac = (id: bigint, seat: number, action: Action, streetTotal: bigint, timedOut = false): PokerEvent => ({ type: 'ActionTaken', handId: id, seat, action, streetTotal, timedOut });
const cr = (id: bigint, deckIndex: number, cardId: CardId): PokerEvent => ({ type: 'CardRevealed', handId: id, deckIndex, cardId });
const board2 = (id: bigint, b: CardId[]): PokerEvent[] => [cr(id, 5, b[0]!), cr(id, 6, b[1]!), cr(id, 7, b[2]!), cr(id, 9, b[3]!), cr(id, 11, b[4]!)];

export function mockHistory(): HandRecord[] {
  const t = now();
  const hu: PokerEvent[] = [
    ...hand(8n, t - 1500, [0, 1], 1, 1, 0, [st(8n, Street.Preflop), ac(8n, 1, Action.Call, 10n), ac(8n, 0, Action.RaiseTo, 40n), ac(8n, 1, Action.Fold, 10n), { type: 'PotAwarded', handId: 8n, level: 0, amount: 50n, winners: [0] }]),
    ...hand(9n, t - 1320, [0, 1], 0, 0, 1, [
      st(9n, Street.Preflop),
      ac(9n, 0, Action.Call, 10n),
      ac(9n, 1, Action.Check, 10n),
      cr(9n, 5, cards('Ts')[0]!),
      cr(9n, 6, cards('9h')[0]!),
      cr(9n, 7, cards('8c')[0]!),
      st(9n, Street.Flop),
      ac(9n, 1, Action.Check, 0n),
      ac(9n, 0, Action.Check, 0n),
      cr(9n, 9, cards('7d')[0]!),
      st(9n, Street.Turn),
      ac(9n, 1, Action.RaiseTo, 20n),
      ac(9n, 0, Action.Call, 20n),
      cr(9n, 11, cards('2s')[0]!),
      st(9n, Street.River),
      ac(9n, 1, Action.Check, 0n),
      ac(9n, 0, Action.Check, 0n),
      cr(9n, 0, cards('Jc')[0]!),
      cr(9n, 2, cards('3c')[0]!),
      cr(9n, 1, cards('Jd')[0]!),
      cr(9n, 3, cards('4h')[0]!),
      { type: 'PotAwarded', handId: 9n, level: 0, amount: 60n, winners: [0, 1] },
    ]),
    ...hand(
      10n,
      t - 1140,
      [0, 1],
      1,
      1,
      0,
      [
        { type: 'StateChanged', handId: 10n, state: HandState.KeyGen, street: Street.Preflop, deadline: 0n },
        { type: 'OffenderPenalized', handId: 10n, seat: 1, penalty: 10n, strikes: 1, folded: false },
        { type: 'PenaltiesShared', handId: 10n, amount: 10n, seats: [0] },
      ],
      HandOutcome.CancelledPreDeal,
    ),
    ...hand(11n, t - 840, [0, 1], 1, 1, 0, [
      st(11n, Street.Preflop),
      ac(11n, 1, Action.RaiseTo, 30n),
      ac(11n, 0, Action.Call, 30n),
      ...board2(11n, cards('Ac 6d 6s Kh 3d')).slice(0, 3),
      st(11n, Street.Flop),
      ac(11n, 0, Action.Check, 0n),
      ac(11n, 1, Action.RaiseTo, 25n),
      ac(11n, 0, Action.Call, 25n),
      cr(11n, 9, cards('Kh')[0]!),
      st(11n, Street.Turn),
      ac(11n, 0, Action.Check, 0n),
      ac(11n, 1, Action.RaiseTo, 70n),
      ac(11n, 0, Action.Fold, 0n),
      { type: 'PotAwarded', handId: 11n, level: 0, amount: 180n, winners: [1] },
    ]),
    ...huEvents(t - 300).all,
  ];
  const six = SCENARIOS.find((s) => s.id === 'sidepots')!.frames[2]!.build(t - 4000).events;
  const records = [...buildHistory(7n, hu, { sb: 5n, bb: 10n }), ...buildHistory(3n, six, { sb: 10n, bb: 20n })];
  return records.sort((a, b) => b.time - a.time);
}

/** The account's seat per table in the mock history (the real client takes it from `SeatJoined`). */
export const HISTORY_MY_SEAT: Record<string, number> = { '7': 0, '3': 2 };

// ------------------------------------------------------------------ nicknames (CLIENT §4.2)

const NICKS = ['bob', 'carol', 'dave_k', 'erin', 'frank99', 'grace', 'heidi', 'ivan_p', 'judy', 'mallory', 'niaj', 'olivia', 'peggy', 'rupert', 'sybil', 'trent', 'victor', 'walter', 'yuki', 'zoe_r'];

/**
 * Nicknames for the mock players: every owner found in the lobby and the scenario frames gets one,
 * except every fifth, which stays unnamed to show the short-address fallback.
 */
export function mockNames(owners: readonly string[]): Record<string, string> {
  const out: Record<string, string> = { [ME.toLowerCase()]: 'alice' };
  let i = 0;
  for (const o of owners) {
    const a = o.toLowerCase();
    if (a in out || /^0x0{40}$/.test(a)) continue;
    if (i % 5 !== 4) out[a] = NICKS[i % NICKS.length]! + (i >= NICKS.length ? String(i) : '');
    i++;
  }
  return out;
}

/** A few table chat lines for review (CLIENT §4.4): messages and reactions of the seated players. */
export function mockTableChat(s: TableSnapshot): TableChatLine[] {
  const seated = s.table.seats.flatMap((x, seat) => (x.status === SeatStatus.Empty ? [] : [{ owner: x.owner, seat }]));
  const a = seated.find((x) => x.owner !== ME) ?? seated[0];
  const me = seated.find((x) => x.owner === ME);
  if (!a) return [];
  const line = (i: number, who: { owner: Address; seat: number }, text: string | null, reaction: number | null = null): TableChatLine => ({ id: `mock-tchat-${i}`, owner: who.owner, seat: who.seat, text, reaction, block: BigInt(100 + i) });
  return [line(1, a, 'gl hf'), ...(me ? [line(2, me, 'you too'), line(3, me, null, 0)] : []), line(4, a, 'nice river', null), line(5, a, null, 6)];
}
