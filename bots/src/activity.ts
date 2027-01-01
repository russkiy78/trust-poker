// SPDX-License-Identifier: MIT OR Apache-2.0
// `activity`: what happened on a network over a window of time (the last 24 hours by default; any
// number of hours or days, a calendar week, or two given times), read from the chain alone, without
// keys: tables played and created, hands and how they ended, the people who came, sat down and
// played (new ones apart), what they added, withdrew, won and lost, the gas they paid, table chat,
// new nicknames, the same for the operator's own accounts and the bots, what the banks burned, and the
// deployments. One report per network: test money and real money are never added up. Bots are
// counted apart: a seat that declared a bot kind at `join` (PROTOCOL §4.2) or an owner whose
// nickname starts with "bot_" (names.ts); so are the operator's own accounts (the addresses of its
// env files, config.ts ownAddresses).
//
// Sources: every core of the network that was live during the window (the network's deployment
// record, its earlier versions in git, records named with --record), each decoded with the ABI of
// the commit it was deployed from: core logs (seat and table events from the deploy, everything
// else in the window), bank logs (deposits, withdrawals, burns), TableChat and
// NameRegistry logs, tableView of the tables where someone sits at the window's start and end,
// receipts of the window's transactions (gas) and the senders' nonces. "New" means no seat, deposit
// or nickname on the network before the window, as far as the known cores and the NameRegistry go.
// Watching a table and opening the app leave nothing on chain, so they are not counted.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { decodeEventLog, formatUnits, getAddress, toEventSelector, type Abi, type Address, type Chain, type PublicClient, type Transport } from 'viem';
import { BotKind, HandOutcome, enumName, iTrustPokerAbi, registerNetwork, SeatStatus, TableMode, tableChatAbi, tokenBankAbi } from '@trust-poker/core';
import { REPO_ROOT, type NetworkConfig } from './config';
import { nameRegistryAbi, registryAddress } from './names';
import { RateLimiter, makeBotClients } from './rpc';

type Raw = Record<string, unknown>;

/** A decoded log. */
export interface Ev {
  name: string;
  block: bigint;
  logIndex: number;
  args: Raw;
}

/** One core and its bank and TableChat, as read for the window. */
export interface CoreInput {
  /** Short name used before table ids when the report covers several cores ('' for one core). */
  label: string;
  address: Address;
  deployBlock: bigint;
  /** Deploy time from the record (ISO), if it says. */
  deployedAt: string | null;
  /** Core events up to the window's end in chain order: seat and table events from the deploy, the rest from the window's start. */
  core: Ev[];
  /** Bank events of the window: Deposited, Withdrawn, Burned (Forfeited on retired cores). */
  bank: Ev[];
  /** TableChat events of the window. */
  chat: Ev[];
  /** Stack + bond, at the block before the window, of the seats taken then, by `<tableId>:<seat>` (a missing one: result unknown). */
  startSeats: Record<string, bigint>;
  /** Stack + bond, at the window's last block, of the seats still taken then. */
  openSeats: Record<string, bigint>;
}

/** The fee of one transaction (from its receipt). */
export interface TxFee {
  hash: string;
  /** Lower-case sender. */
  from: string;
  /** Gas used × effective gas price, in the gas token's base units. */
  fee: bigint;
}

export interface GasInput {
  /** Receipts of the transactions that left a log at a core, bank, TableChat or NameRegistry in the window. */
  txs: TxFee[];
  /** Transactions sent in the window by an address (nonce at the window's end minus before it), lower-case. */
  sent: Record<string, number>;
  symbol: string;
  decimals: number;
  /** Dollar price of the gas token (display only), null if no feed answered. */
  usd: number | null;
}

export interface ActivityInput {
  network: string;
  /** The network's dollars are real money (not a test network). */
  realMoney: boolean;
  /** The window: its first and last block and their times (unix seconds). */
  fromBlock: bigint;
  toBlock: bigint;
  fromTime: number;
  toTime: number;
  /** The cores live during the window, oldest first. */
  cores: CoreInput[];
  /** NameRegistry events of the window (the registry is shared by every core of the network). */
  names: Ev[];
  /** Nicknames by lower-case owner address ('' = none). */
  nameOf: Record<string, string>;
  /** (block, unix time) pairs in ascending order; event times are interpolated between them. */
  anchors: [bigint, number][];
  /** Lower-case addresses with a seat, deposit or nickname on the network before the window. */
  knownBefore: string[];
  /** The operator's own addresses (lower-case): shown apart from the people. */
  own: string[];
  /** The first block the history behind `knownBefore` covers, or null when none was read. */
  historyFrom: bigint | null;
  /** Fees and senders' transaction counts, or null when not read (--no-gas). */
  gas: GasInput | null;
  /** Deployments made in the window (from their records). */
  deploys: { label: string; txs: number; fee: bigint }[];
}

export interface PersonRow {
  address: Address;
  name: string;
  bot: boolean;
  /** One of the operator's own accounts (not a bot). */
  own: boolean;
  /** Sat at a table during the window. */
  sat: boolean;
  /** No seat, deposit or nickname on the network before the window. */
  isNew: boolean;
  joins: number;
  tables: string[];
  hands: number;
  /** Hands dealt to this one and at least one other person (bots apart). */
  peopleHands: number;
  actions: number;
  timeouts: number;
  penalties: number;
  /** Chips taken by penalties (OffenderPenalized). */
  penaltyChips: bigint;
  potsWon: number;
  /** Seconds seated inside the window. */
  seatSeconds: number;
  /** Chips: what left the tables (or sits there at the end) minus what came in (or sat there at the start), inside the window; null when a stack could not be read. */
  result: bigint | null;
  deposits: number;
  deposited: bigint;
  withdrawals: number;
  withdrawn: bigint;
  /** Gas paid by the owner and its session keys for the window's transactions that left a log (base units of the gas token). */
  gasFee: bigint;
  gasTxs: number;
  /** Transactions the owner and its session keys sent in the window (from nonces), null if not read. */
  sentTxs: number | null;
  messages: number;
  reactions: number;
  firstSeen: number | null;
  lastSeen: number | null;
}

export interface TableRow {
  /** `<core label>:<tableId>`, or the table id alone for one core. */
  id: string;
  name: string;
  isPrivate: boolean;
  smallBlind: bigint;
  bigBlind: bigint;
  maxSeats: number;
  mode: string;
  host: Address | null;
  /** Created inside the window (time), else null. */
  createdAt: number | null;
  hands: number;
  /** Hands with two or more people (bots apart). */
  peopleHands: number;
  /** Hands dealt to bots only (no person in the roster). */
  botOnlyHands: number;
  people: Address[];
  bots: Address[];
  firstHand: number | null;
  lastHand: number | null;
  messages: number;
}

/** One UTC day of the window. */
export interface DayRow {
  day: string;
  hands: number;
  peopleHands: number;
  botOnlyHands: number;
  /** People dealt into at least one hand that day. */
  played: number;
  /** New people whose first trace on the network was that day. */
  newPeople: number;
  deposited: bigint;
  withdrawn: bigint;
  messages: number;
}

/** Won, lost and net chips of a group (results that could not be read are left out and counted). */
export interface Results {
  won: bigint;
  lost: bigint;
  net: bigint;
  unknown: number;
}

export interface GasTotals {
  people: bigint;
  own: bigint;
  bots: bigint;
  /** Senders that are no seat's owner or session key (permissionless triggers of others). */
  others: bigint;
  txs: { people: number; own: number; bots: number; others: number };
  /** Transactions sent in the window without a log at the network's contracts (failed ones, transfers, approvals): not priced. */
  unpriced: number;
  /** Deployments made in the window. */
  deploy: bigint;
  deployTxs: number;
  symbol: string;
  decimals: number;
  usd: number | null;
}

export interface ActivityReport {
  network: string;
  /** The network's dollars are real money (not a test network). */
  realMoney: boolean;
  cores: { label: string; address: Address; deployBlock: bigint; deployedAt: string | null }[];
  from: { block: bigint; time: number };
  to: { block: bigint; time: number };
  /** The window starts at the first core's deploy (the cores are younger than the window asked for). */
  sinceDeploy: boolean;
  /** Since when "new" is known (time of the first block of the history read), or null. */
  historyFrom: number | null;
  counts: {
    /** People (bots and own accounts apart) with any trace in the window. */
    active: number;
    sat: number;
    /** Dealt into at least one hand. */
    played: number;
    /** Dealt into a hand with at least one other person. */
    playedWithPeople: number;
    new: number;
    newPlayed: number;
    bots: number;
  };
  tables: { played: number; created: number; createdPublic: number; createdPrivate: number; list: TableRow[] };
  hands: { started: number; ended: number; outcomes: Record<string, number>; peopleHands: number; botOnlyHands: number; humanTimeouts: number; humanPenalties: number };
  days: DayRow[];
  /** Everyone but bots and the operator's own accounts who did something on chain in the window, the ones who sat first. */
  people: PersonRow[];
  /** The operator's own accounts (bots apart) active in the window. */
  own: PersonRow[];
  bots: PersonRow[];
  money: { deposits: number; deposited: bigint; withdrawals: number; withdrawn: bigint; results: Results };
  ownMoney: { deposited: bigint; withdrawn: bigint; results: Results };
  botMoney: { deposited: bigint; withdrawn: bigint; results: Results };
  /**
   * Chips the banks took out of the tables in the window to no player: burned lost frozen amounts
   * (PROTOCOL §10.4); a retired core's `Forfeited` counts the same way.
   */
  burned: bigint;
  /** Results of people, own accounts and bots + burned: 0 when every chip is accounted for, null if a result is unknown. */
  check: bigint | null;
  gas: GasTotals | null;
  chat: { messages: number; reactions: number };
  /** Nicknames set in the window. */
  newNames: { address: Address; name: string }[];
}

/** Unix time of `block`, interpolated between the anchors (clamped to the first and last). */
export function timeAt(anchors: readonly [bigint, number][], block: bigint): number {
  if (!anchors.length) return 0;
  if (block <= anchors[0]![0]) return anchors[0]![1];
  for (let i = 1; i < anchors.length; i++) {
    const [b1, t1] = anchors[i]!;
    if (block <= b1) {
      const [b0, t0] = anchors[i - 1]!;
      return b1 === b0 ? t1 : Math.round(t0 + ((t1 - t0) * Number(block - b0)) / Number(b1 - b0));
    }
  }
  return anchors[anchors.length - 1]![1];
}

const lower = (a: unknown): string => String(a).toLowerCase();
const isZero = (a: unknown): boolean => /^0x0{40}$/i.test(String(a));
const utcDay = (t: number): string => new Date(t * 1000).toISOString().slice(0, 10);

interface Session {
  owner: string;
  table: string;
  joinBlock: bigint;
  /** Chips that came in (buy-in, bond, top-ups), or the stack + bond at the window's start; null: unknown. */
  locked: bigint | null;
}

type Person = PersonRow & { tableSet: Set<string> };

function results(rows: readonly PersonRow[]): Results {
  const r: Results = { won: 0n, lost: 0n, net: 0n, unknown: 0 };
  for (const p of rows) {
    if (!p.sat) continue;
    if (p.result === null) r.unknown++;
    else if (p.result > 0n) r.won += p.result;
    else r.lost -= p.result;
  }
  r.net = r.won - r.lost;
  return r;
}

/** Builds the report from the logs (pure: no chain access). */
export function summarize(d: ActivityInput): ActivityReport {
  const at = (b: bigint) => timeAt(d.anchors, b);
  const inWindow = (b: bigint) => b >= d.fromBlock && b <= d.toBlock;
  const nameOf = (a: string) => d.nameOf[a] ?? '';
  const knownBefore = new Set(d.knownBefore);
  const own = new Set(d.own);

  const tables = new Map<string, TableRow & { bond: bigint }>();
  const declared = new Set<string>();
  const operators = new Map<string, string>();
  const people = new Map<string, Person>();
  const tablePeople = new Map<string, Set<string>>();

  const person = (a: string) => {
    let p = people.get(a);
    if (!p) {
      p = {
        address: getAddress(a),
        name: nameOf(a),
        bot: false,
        own: false,
        sat: false,
        isNew: false,
        joins: 0,
        tables: [],
        tableSet: new Set(),
        hands: 0,
        peopleHands: 0,
        actions: 0,
        timeouts: 0,
        penalties: 0,
        penaltyChips: 0n,
        potsWon: 0,
        seatSeconds: 0,
        result: 0n,
        deposits: 0,
        deposited: 0n,
        withdrawals: 0,
        withdrawn: 0n,
        gasFee: 0n,
        gasTxs: 0,
        sentTxs: null,
        messages: 0,
        reactions: 0,
        firstSeen: null,
        lastSeen: null,
      };
      people.set(a, p);
    }
    return p;
  };
  const seen = (a: string, block: bigint) => {
    const p = person(a);
    const t = at(block);
    if (p.firstSeen === null || t < p.firstSeen) p.firstSeen = t;
    if (p.lastSeen === null || t > p.lastSeen) p.lastSeen = t;
    return p;
  };
  const table = (id: string) => {
    let t = tables.get(id);
    if (!t) {
      t = { id, name: '', isPrivate: false, smallBlind: 0n, bigBlind: 0n, maxSeats: 0, mode: '?', host: null, createdAt: null, hands: 0, peopleHands: 0, botOnlyHands: 0, people: [], bots: [], firstHand: null, lastHand: null, messages: 0, bond: 0n };
      tables.set(id, t);
    }
    return t;
  };
  const sitAt = (owner: string, tableId: string) => {
    let s = tablePeople.get(tableId);
    if (!s) tablePeople.set(tableId, (s = new Set()));
    s.add(owner);
    const p = person(owner);
    p.sat = true;
    p.tableSet.add(tableId);
  };
  /** A seat session overlapping the window: time seated inside it and the result. */
  const closeSession = (s: Session, endBlock: bigint, released: bigint | null) => {
    if (endBlock < d.fromBlock) return;
    const p = person(s.owner);
    const from = Math.max(at(s.joinBlock), d.fromTime);
    const to = Math.min(at(endBlock), d.toTime);
    p.seatSeconds += Math.max(0, to - from);
    p.result = released === null || s.locked === null || p.result === null ? null : p.result + released - s.locked;
    sitAt(s.owner, s.table);
  };

  const hands = { started: 0, ended: 0, outcomes: {} as Record<string, number>, peopleHands: 0, botOnlyHands: 0, humanTimeouts: 0, humanPenalties: 0 };
  const handPeople: { table: string; owners: string[]; block: bigint }[] = [];
  const moves: { owner: string; block: bigint; kind: 'in' | 'out'; amount: bigint }[] = [];
  const messages: { owner: string; block: bigint }[] = [];
  const tableMessages = new Map<string, number>();
  let burned = 0n;

  for (const c of d.cores) {
    const tkey = (tid: string) => (c.label ? `${c.label}:${tid}` : tid);
    const seats = new Map<string, Session>();
    let crossed = false;
    /** Sessions open when the window starts count from their stack + bond at that moment. */
    const crossStart = () => {
      crossed = true;
      for (const [key, s] of seats) s.locked = c.startSeats[key] ?? null;
    };
    for (const e of c.core) {
      if (!crossed && e.block >= d.fromBlock) crossStart();
      const a = e.args;
      const local = a.tableId === undefined ? '' : String(a.tableId);
      const tid = tkey(local);
      switch (e.name) {
        case 'TableCreated': {
          const t = table(tid);
          const p = a.params as Raw;
          t.name = String(p.name ?? '');
          t.isPrivate = !isZero(p.inviteSigner);
          t.smallBlind = BigInt(p.smallBlind as bigint);
          t.bigBlind = BigInt(p.bigBlind as bigint);
          t.maxSeats = Number(p.maxSeats);
          t.mode = enumName(TableMode, Number(p.mode));
          t.bond = BigInt(p.bond as bigint);
          t.host = getAddress(String(a.host));
          if (inWindow(e.block)) {
            t.createdAt = at(e.block);
            seen(lower(a.host), e.block);
          }
          break;
        }
        case 'InviteSignerChanged':
          table(tid).isPrivate = !isZero(a.inviteSigner);
          break;
        case 'SeatJoined': {
          const owner = lower(a.owner);
          if (Number(a.botKind) !== BotKind.None) declared.add(owner);
          if (a.operator !== undefined && !isZero(a.operator)) operators.set(lower(a.operator), owner);
          seats.set(`${local}:${a.seat}`, { owner, table: tid, joinBlock: e.block, locked: BigInt(a.buyIn as bigint) + table(tid).bond });
          if (inWindow(e.block)) {
            const p = seen(owner, e.block);
            p.joins++;
            sitAt(owner, tid);
          }
          break;
        }
        case 'OperatorChanged': {
          const s = seats.get(`${local}:${a.seat}`);
          if (s && !isZero(a.newOperator)) operators.set(lower(a.newOperator), s.owner);
          break;
        }
        case 'ToppedUp': {
          const s = seats.get(`${local}:${a.seat}`);
          if (s && s.locked !== null) s.locked += BigInt(a.stackAdded as bigint) + BigInt(a.bondAdded as bigint);
          if (s && inWindow(e.block)) seen(s.owner, e.block);
          break;
        }
        case 'SeatLeft': {
          const key = `${local}:${a.seat}`;
          const s = seats.get(key);
          seats.delete(key);
          if (s) closeSession(s, e.block, BigInt(a.released as bigint));
          if (s && inWindow(e.block)) seen(s.owner, e.block);
          break;
        }
        case 'HandStarted': {
          const owners = (a.roster as readonly number[]).map((i) => seats.get(`${local}:${i}`)?.owner).filter((x): x is string => !!x);
          handPeople.push({ table: tid, owners, block: e.block });
          hands.started++;
          const t = table(tid);
          t.hands++;
          const time = at(e.block);
          if (t.firstHand === null) t.firstHand = time;
          t.lastHand = time;
          for (const o of owners) {
            seen(o, e.block).hands++;
            sitAt(o, tid);
          }
          break;
        }
        case 'HandEnded': {
          hands.ended++;
          const k = enumName(HandOutcome, Number(a.outcome));
          hands.outcomes[k] = (hands.outcomes[k] ?? 0) + 1;
          break;
        }
        case 'ActionTaken': {
          const s = seats.get(`${local}:${a.seat}`);
          if (!s) break;
          const p = seen(s.owner, e.block);
          p.actions++;
          if (a.timedOut) p.timeouts++;
          break;
        }
        case 'OffenderPenalized': {
          const s = seats.get(`${local}:${a.seat}`);
          if (!s) break;
          const p = seen(s.owner, e.block);
          p.penalties++;
          p.penaltyChips += BigInt((a.penalty as bigint | undefined) ?? 0n);
          break;
        }
        case 'PotAwarded':
          for (const w of a.winners as readonly number[]) {
            const s = seats.get(`${local}:${w}`);
            if (s) person(s.owner).potsWon++;
          }
          break;
      }
    }
    if (!crossed) crossStart();
    // Seats still taken at the end of the window.
    for (const [key, s] of seats) closeSession(s, d.toBlock, c.openSeats[key] ?? null);

    for (const e of c.bank) {
      if (e.name === 'Burned' || e.name === 'Forfeited') burned += BigInt(e.args.amount as bigint);
      else if (e.name === 'Deposited' || e.name === 'Withdrawn') {
        const owner = lower(e.args.player);
        const p = seen(owner, e.block);
        const amount = BigInt(e.args.amount as bigint);
        if (e.name === 'Deposited') {
          p.deposits++;
          p.deposited += amount;
          moves.push({ owner, block: e.block, kind: 'in', amount });
        } else if (e.name === 'Withdrawn') {
          p.withdrawals++;
          p.withdrawn += amount;
          moves.push({ owner, block: e.block, kind: 'out', amount });
        }
      }
    }
    for (const e of c.chat) {
      const owner = lower(e.args.owner);
      const p = seen(owner, e.block);
      if (e.name === 'Message') {
        p.messages++;
        messages.push({ owner, block: e.block });
        const id = tkey(String(e.args.tableId));
        tableMessages.set(id, (tableMessages.get(id) ?? 0) + 1);
      } else p.reactions++;
    }
  }

  const newNames: ActivityReport['newNames'] = [];
  for (const e of d.names) {
    if (e.name !== 'NameSet') continue;
    seen(lower(e.args.owner), e.block);
    newNames.push({ address: getAddress(String(e.args.owner)), name: String(e.args.name) });
  }

  const isBot = (a: string) => declared.has(a) || nameOf(a).startsWith('bot_');
  const isPerson = (a: string) => !isBot(a) && !own.has(a);
  for (const [a, p] of people) {
    p.bot = isBot(a);
    p.own = !p.bot && own.has(a);
    p.isNew = !knownBefore.has(a);
    p.tables = [...p.tableSet].sort((x, y) => x.localeCompare(y, 'en', { numeric: true }));
    if (!p.sat) p.result = null;
  }

  // Gas: a sender is the owner itself or one of its session keys (operators).
  let gas: GasTotals | null = null;
  if (d.gas) {
    gas = { people: 0n, own: 0n, bots: 0n, others: 0n, txs: { people: 0, own: 0, bots: 0, others: 0 }, unpriced: 0, deploy: 0n, deployTxs: 0, symbol: d.gas.symbol, decimals: d.gas.decimals, usd: d.gas.usd };
    const ownerOf = (from: string) => (people.has(from) ? from : operators.get(from));
    const priced = new Map<string, number>();
    for (const t of d.gas.txs) {
      priced.set(t.from, (priced.get(t.from) ?? 0) + 1);
      const o = ownerOf(t.from);
      const p = o === undefined ? undefined : people.get(o);
      if (!p) {
        gas.others += t.fee;
        gas.txs.others++;
        continue;
      }
      p.gasFee += t.fee;
      p.gasTxs++;
      if (p.bot) {
        gas.bots += t.fee;
        gas.txs.bots++;
      } else if (p.own) {
        gas.own += t.fee;
        gas.txs.own++;
      } else {
        gas.people += t.fee;
        gas.txs.people++;
      }
    }
    for (const [from, n] of Object.entries(d.gas.sent)) {
      gas.unpriced += Math.max(0, n - (priced.get(from) ?? 0));
      const o = ownerOf(from);
      const p = o === undefined ? undefined : people.get(o);
      if (p) p.sentTxs = (p.sentTxs ?? 0) + n;
    }
    for (const x of d.deploys) {
      gas.deploy += x.fee;
      gas.deployTxs += x.txs;
    }
  }

  const days = new Map<string, DayRow & { who: Set<string> }>();
  const dayOf = (t: number) => {
    const k = utcDay(t);
    let r = days.get(k);
    if (!r) days.set(k, (r = { day: k, hands: 0, peopleHands: 0, botOnlyHands: 0, played: 0, newPeople: 0, deposited: 0n, withdrawn: 0n, messages: 0, who: new Set() }));
    return r;
  };
  for (let t = d.fromTime; t <= d.toTime; t += 86400) dayOf(t);
  dayOf(d.toTime);

  for (const h of handPeople) {
    const t = table(h.table);
    const humans = h.owners.filter((o) => !isBot(o));
    const day = dayOf(at(h.block));
    day.hands++;
    for (const o of humans) if (isPerson(o)) day.who.add(o);
    if (humans.length >= 2) {
      hands.peopleHands++;
      t.peopleHands++;
      day.peopleHands++;
      for (const o of humans) person(o).peopleHands++;
    } else if (humans.length === 0) {
      hands.botOnlyHands++;
      t.botOnlyHands++;
      day.botOnlyHands++;
    }
  }
  for (const m of moves) {
    if (!isPerson(m.owner)) continue;
    const day = dayOf(at(m.block));
    if (m.kind === 'in') day.deposited += m.amount;
    else day.withdrawn += m.amount;
  }
  for (const m of messages) if (isPerson(m.owner)) dayOf(at(m.block)).messages++;
  for (const p of people.values()) {
    if (p.bot) continue;
    hands.humanTimeouts += p.timeouts;
    hands.humanPenalties += p.penalties;
    if (!p.own && p.isNew && p.firstSeen !== null) dayOf(p.firstSeen).newPeople++;
  }

  const list: TableRow[] = [];
  for (const t of tables.values()) {
    const seated = [...(tablePeople.get(t.id) ?? [])];
    if (!t.hands && t.createdAt === null && !seated.length) continue;
    const { bond: _bond, ...row } = t;
    list.push({
      ...row,
      people: seated.filter((o) => !isBot(o)).map((o) => getAddress(o)),
      bots: seated.filter(isBot).map((o) => getAddress(o)),
      messages: tableMessages.get(t.id) ?? 0,
    });
  }
  list.sort((x, y) => y.hands - x.hands || x.id.localeCompare(y.id, 'en', { numeric: true }));

  const strip = ({ tableSet: _s, ...p }: Person): PersonRow => p;
  const order = (x: PersonRow, y: PersonRow) => Number(y.sat) - Number(x.sat) || y.hands - x.hands || y.seatSeconds - x.seatSeconds || (x.firstSeen ?? 0) - (y.firstSeen ?? 0);
  const all = [...people.values()].map(strip);
  const humans = all.filter((p) => !p.bot && !p.own).sort(order);
  const mine = all.filter((p) => p.own).sort(order);
  const bots = all.filter((p) => p.bot && (p.sat || p.deposits || p.withdrawals || p.gasTxs)).sort(order);
  const created = list.filter((t) => t.createdAt !== null);
  const money = {
    deposits: humans.reduce((s, p) => s + p.deposits, 0),
    deposited: humans.reduce((s, p) => s + p.deposited, 0n),
    withdrawals: humans.reduce((s, p) => s + p.withdrawals, 0),
    withdrawn: humans.reduce((s, p) => s + p.withdrawn, 0n),
    results: results(humans),
  };
  const moneyOf = (rows: PersonRow[]) => ({ deposited: rows.reduce((s, p) => s + p.deposited, 0n), withdrawn: rows.reduce((s, p) => s + p.withdrawn, 0n), results: results(rows) });
  const ownMoney = moneyOf(mine);
  const botMoney = moneyOf(bots);
  const newPeople = humans.filter((p) => p.isNew);

  return {
    network: d.network,
    realMoney: d.realMoney,
    cores: d.cores.map((c) => ({ label: c.label, address: c.address, deployBlock: c.deployBlock, deployedAt: c.deployedAt })),
    from: { block: d.fromBlock, time: d.fromTime },
    to: { block: d.toBlock, time: d.toTime },
    sinceDeploy: d.cores.length > 0 && d.fromBlock <= d.cores[0]!.deployBlock,
    historyFrom: d.historyFrom === null ? null : timeAt(d.anchors, d.historyFrom),
    counts: {
      active: humans.length,
      sat: humans.filter((p) => p.sat).length,
      played: humans.filter((p) => p.hands > 0).length,
      playedWithPeople: humans.filter((p) => p.peopleHands > 0).length,
      new: newPeople.length,
      newPlayed: newPeople.filter((p) => p.hands > 0).length,
      bots: bots.filter((p) => p.sat).length,
    },
    tables: {
      played: list.filter((t) => t.hands > 0).length,
      created: created.length,
      createdPublic: created.filter((t) => !t.isPrivate).length,
      createdPrivate: created.filter((t) => t.isPrivate).length,
      list,
    },
    hands,
    days: [...days.values()].sort((x, y) => x.day.localeCompare(y.day)).map(({ who, ...r }) => ({ ...r, played: who.size })),
    people: humans,
    own: mine,
    bots,
    money,
    ownMoney,
    botMoney,
    burned,
    check: money.results.unknown || ownMoney.results.unknown || botMoney.results.unknown ? null : money.results.net + ownMoney.results.net + botMoney.results.net + burned,
    gas,
    chat: { messages: humans.reduce((s, p) => s + p.messages, 0), reactions: humans.reduce((s, p) => s + p.reactions, 0) },
    newNames,
  };
}

// ------------------------------------------------------------------ text

/** Chips as dollars (one chip = $0.01). */
export function usd(chips: bigint, signed = false): string {
  const v = chips < 0n ? -chips : chips;
  const sign = chips < 0n ? '-' : signed && chips > 0n ? '+' : '';
  return `${sign}$${v / 100n}.${(v % 100n).toString().padStart(2, '0')}`;
}

/** An amount of the gas token: up to six significant decimals, and its dollar value when the price is known. */
export function gasText(wei: bigint, g: { symbol: string; decimals: number; usd: number | null }, withUsd = true): string {
  const n = Number(formatUnits(wei, g.decimals));
  const amount = n === 0 ? '0' : n.toFixed(Math.min(18, Math.max(4, 2 - Math.floor(Math.log10(n))))).replace(/\.?0+$/, '');
  if (!withUsd || g.usd === null) return `${amount} ${g.symbol}`;
  const v = n * g.usd;
  return `${amount} ${g.symbol} (~${v >= 0.01 || v === 0 ? `$${v.toFixed(2)}` : `$${v.toPrecision(2)}`})`;
}

const hhmm = (t: number) => new Date(t * 1000).toISOString().slice(11, 16);
const dayTime = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ');
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const label = (p: { name: string; address: string }) => p.name || short(p.address);

export function duration(s: number): string {
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

function grid(rows: string[][], right: ReadonlySet<number>): string[] {
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => '  ' + r.map((c, i) => (right.has(i) ? c.padStart(w[i]!) : c.padEnd(w[i]!))).join('  ').trimEnd());
}

const OUTCOME_TEXT: Record<string, string> = {
  Settled: 'settled',
  SplitSettled: 'split after hole-card failures',
  CancelledPreDeal: 'cancelled before the deal',
  ProtocolFault: 'protocol fault',
  Voided: 'voided (contributions returned)',
};

function resultsText(r: Results): string {
  return `won ${usd(r.won)}, lost ${usd(r.lost)}, net ${usd(r.net, true)}${r.unknown ? ` (${r.unknown} result(s) unknown)` : ''}`;
}

/** Rows of person-like accounts (people, own accounts, bots) as a table. */
function personGrid(rows: readonly PersonRow[], gas: GasTotals | null, when: (t: number) => string, withNew: boolean): string[] {
  const head = ['name', 'address', ...(withNew ? ['new'] : []), 'tables', 'hands', 'w/ people', 'seated', 'result', 'pots', 'timeouts', 'penalties', 'added', 'withdrawn', ...(gas ? ['gas', 'txs'] : []), 'chat', 'seen (UTC)'];
  const out = [head];
  for (const p of rows) {
    out.push([
      p.name || '—',
      short(p.address),
      ...(withNew ? [p.isNew ? 'yes' : ''] : []),
      p.tables.length > 3 ? `${p.tables.length} tables` : p.tables.join(',') || '—',
      String(p.hands),
      String(p.peopleHands),
      duration(p.seatSeconds),
      p.result === null ? (p.sat ? '?' : '—') : usd(p.result, true),
      String(p.potsWon),
      String(p.timeouts),
      p.penalties ? `${p.penalties} (${usd(p.penaltyChips)})` : '0',
      p.deposited ? usd(p.deposited) : '—',
      p.withdrawn ? usd(p.withdrawn) : '—',
      ...(gas ? [gasText(p.gasFee, gas, false), String(p.sentTxs ?? p.gasTxs)] : []),
      p.messages || p.reactions ? `${p.messages}/${p.reactions}` : '—',
      p.firstSeen === null ? '—' : `${when(p.firstSeen)}–${when(p.lastSeen!)}`,
    ]);
  }
  const k = withNew ? 1 : 0;
  return grid(out, new Set([3, 4, 5, 6, 7, 8, 9, 10, 11, ...(gas ? [12, 13] : [])].map((i) => i + k)));
}

export function formatReport(r: ActivityReport, names: Record<string, string>): string {
  const who = (a: string) => label({ name: names[a.toLowerCase()] ?? '', address: a });
  const out: string[] = [];
  const span = r.to.time - r.from.time;
  const long = span > 26 * 3600;
  const when = (t: number) => (long ? dayTime(t).slice(5) : hhmm(t));
  const length = span >= 48 * 3600 ? `${Math.round(span / 8640) / 10} days` : `${Math.round(span / 360) / 10} h`;
  const g = r.gas;
  const gasOf = (wei: bigint) => (g ? `; gas ${gasText(wei, g)}` : '');
  out.push(`Trust Poker activity · ${r.network} (${r.realMoney ? 'real' : 'test'} money)`);
  out.push(`${dayTime(r.from.time)} – ${dayTime(r.to.time)} UTC (${length}${r.sinceDeploy ? ', since the core was deployed' : ''}), blocks ${r.from.block}–${r.to.block}`);
  for (const c of r.cores) out.push(`  core ${c.label ? `${c.label} ` : ''}${c.address}${c.deployedAt ? `, deployed ${c.deployedAt.slice(0, 16).replace('T', ' ')} UTC` : ''}`);

  const k = r.counts;
  const youNet = r.ownMoney.results.net + r.botMoney.results.net;
  out.push('', 'Summary');
  out.push(`  People (bots and your own accounts apart): ${k.active} active, ${k.sat} sat down, ${k.played} played, ${k.playedWithPeople} with other people`);
  out.push(`  New on the network: ${k.new} (${k.newPlayed} of them played)`);
  out.push(`  Hands: ${r.hands.started} (${r.hands.peopleHands} with two or more people, ${r.hands.botOnlyHands} bots only); tables played ${r.tables.played}, created ${r.tables.created}`);
  out.push(`  People's money: added ${usd(r.money.deposited)}, withdrawn ${usd(r.money.withdrawn)}; at the tables ${resultsText(r.money.results)}${gasOf(g?.people ?? 0n)}`);
  out.push(`  You: bots ${resultsText(r.botMoney.results)}${gasOf(g?.bots ?? 0n)}`);
  if (r.own.length) out.push(`       your accounts (${r.own.map(label).join(', ')}) ${resultsText(r.ownMoney.results)}${gasOf(g?.own ?? 0n)}`);
  out.push(
    `       together at the tables ${usd(youNet, true)}${g ? `; gas ${gasText(g.bots + g.own + g.deploy, g)}${g.deployTxs ? ' with the deployments' : ''}` : ''}; ` +
      `burned ${usd(r.burned)}`,
  );
  if (r.check !== null) {
    out.push(
      `  Check: people ${usd(r.money.results.net, true)} + you ${usd(youNet, true)} + burned ${usd(r.burned, true)} = ${usd(r.check, true)}` +
        (r.check === 0n ? ' (every chip accounted for)' : " (a hand was running at the window's start or end)"),
    );
  }

  if (long && r.days.length > 1) {
    out.push('', 'By day (UTC; played, new, added, withdrawn, chat: people only)');
    const rows = [['day', 'hands', '2+ people', 'bots only', 'played', 'new', 'added', 'withdrawn', 'chat']];
    for (const x of r.days) {
      rows.push([x.day, String(x.hands), String(x.peopleHands), String(x.botOnlyHands), String(x.played), String(x.newPeople), x.deposited ? usd(x.deposited) : '—', x.withdrawn ? usd(x.withdrawn) : '—', String(x.messages)]);
    }
    out.push(...grid(rows, new Set([1, 2, 3, 4, 5, 6, 7, 8])));
  }

  out.push('', `Tables: ${r.tables.played} played; ${r.tables.created} created (${r.tables.createdPublic} public, ${r.tables.createdPrivate} private)`);
  if (r.tables.list.length) {
    const rows = [['#', 'name', 'kind', 'blinds', 'seats', 'hands', '2+ people', 'bots only', 'people', 'bots', 'hands (UTC)', 'created', 'chat']];
    for (const t of r.tables.list) {
      rows.push([
        t.id,
        t.name || '—',
        `${t.isPrivate ? 'private' : 'public'}${t.mode === 'Strict' ? ' strict' : ''}`,
        `${usd(t.smallBlind)}/${usd(t.bigBlind)}`,
        String(t.maxSeats),
        String(t.hands),
        String(t.peopleHands),
        String(t.botOnlyHands),
        t.people.map(who).join(', ') || '—',
        String(t.bots.length),
        t.firstHand === null ? '—' : `${when(t.firstHand)}–${when(t.lastHand!)}`,
        t.createdAt === null ? 'earlier' : `${when(t.createdAt)} by ${t.host ? who(t.host) : '?'}`,
        String(t.messages),
      ]);
    }
    out.push(...grid(rows, new Set([4, 5, 6, 7, 9, 12])));
  }

  const outcomes = Object.entries(r.hands.outcomes)
    .sort((a, b) => b[1] - a[1])
    .map(([key, n]) => `${n} ${OUTCOME_TEXT[key] ?? key}`)
    .join(', ');
  out.push('', `Hands: ${r.hands.started} started, ${r.hands.ended} ended${outcomes ? ` (${outcomes})` : ''}`);
  out.push(`  with two or more people (your own accounts count as people): ${r.hands.peopleHands}; bots only (no person dealt in): ${r.hands.botOnlyHands}`);
  out.push(`  people's timed-out actions: ${r.hands.humanTimeouts}; penalties on people: ${r.hands.humanPenalties}`);

  const sat = r.people.filter((p) => p.sat);
  out.push('', `People (bots and your own accounts apart): ${sat.length} sat down, ${sat.filter((p) => p.isNew).length} of them new on the network`);
  if (sat.length) {
    out.push(...personGrid(sat, g, when, true));
    out.push('  result: chips that left the tables or sit there at the end, minus chips brought in or sitting there at the start; txs: transactions sent; chat: messages/reactions');
  }
  const others = r.people.filter((p) => !p.sat);
  if (others.length) {
    out.push('', 'Active without sitting down:');
    for (const p of others) {
      const what = [
        p.deposits ? `added ${usd(p.deposited)}` : '',
        p.withdrawals ? `withdrew ${usd(p.withdrawn)}` : '',
        r.newNames.some((n) => n.address === p.address) ? 'set a nickname' : '',
        p.messages ? `${p.messages} chat message(s)` : '',
      ]
        .filter(Boolean)
        .join(', ');
      out.push(`  ${p.name ? `${p.name} (${short(p.address)})` : short(p.address)}${p.isNew ? ' [new]' : ''}: ${what || 'seen'} · ${when(p.firstSeen!)}`);
    }
  }
  out.push('', `Money (people): added ${usd(r.money.deposited)} in ${r.money.deposits} deposit(s); withdrawn ${usd(r.money.withdrawn)} in ${r.money.withdrawals} withdrawal(s)`);
  out.push(`  at the tables: ${resultsText(r.money.results)}`);
  out.push(`Table chat (people): ${r.chat.messages} message(s), ${r.chat.reactions} reaction(s)`);
  out.push(`New nicknames: ${r.newNames.length ? r.newNames.map((n) => n.name).join(', ') : '—'}`);

  if (r.own.length) {
    out.push('', `Your accounts (bots apart): ${resultsText(r.ownMoney.results)}; added ${usd(r.ownMoney.deposited)}, withdrawn ${usd(r.ownMoney.withdrawn)}`);
    out.push(...personGrid(r.own, g, when, false));
  }
  out.push('', `Bots: ${r.counts.bots} played; ${resultsText(r.botMoney.results)}; added ${usd(r.botMoney.deposited)}, withdrawn ${usd(r.botMoney.withdrawn)}`);
  if (r.bots.length) out.push(...personGrid(r.bots, g, when, false));

  if (g) {
    const total = g.people + g.own + g.bots + g.others;
    out.push('', `Gas (transactions that left a log at the network's contracts; ${g.symbol} at its market price${g.usd === null ? ': unknown' : ` ~$${g.usd}`})`);
    out.push(`  people ${gasText(g.people, g)} in ${g.txs.people} tx; your accounts ${gasText(g.own, g)} in ${g.txs.own} tx; bots ${gasText(g.bots, g)} in ${g.txs.bots} tx`);
    out.push(`  others ${gasText(g.others, g)} in ${g.txs.others} tx; all ${gasText(total, g)}`);
    out.push(`  sent without such a log (failed, gas transfers to session keys, approvals): ${g.unpriced} tx, not priced`);
    if (g.deployTxs) out.push(`  deployments in the window: ${gasText(g.deploy, g)} in ${g.deployTxs} tx`);
  }
  if (r.historyFrom !== null) out.push('', `"new": no seat, deposit or nickname on the network before the window (history read from ${dayTime(r.historyFrom)} UTC)`);
  return out.join('\n');
}

// ------------------------------------------------------------------ window

/** Seconds since the epoch of `s`: a date (UTC midnight) or a date and time (UTC unless it names a zone). */
export function parseTime(s: string): number {
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : /(Z|[+-]\d{2}:?\d{2})$/.test(s) ? s : `${s}Z`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`not a date or time: ${s} (YYYY-MM-DD or YYYY-MM-DDTHH:MM, UTC)`);
  return Math.floor(ms / 1000);
}

export interface WindowOptions {
  hours?: number;
  days?: number;
  /** A calendar week (Monday 00:00 UTC to the next Monday): true = the current one, or a date inside it. */
  week?: true | string;
  from?: string;
  to?: string;
}

/** The window's start and end (unix seconds) for the options, `now` being the newest block's time; the end never passes `now`. */
export function windowOf(o: WindowOptions, now: number): { from: number; to: number } {
  const set = [o.hours !== undefined, o.days !== undefined, o.week !== undefined, o.from !== undefined].filter(Boolean).length;
  if (set > 1) throw new Error('give one of --hours, --days, --week, --from');
  if (o.to !== undefined && o.from === undefined) throw new Error('--to needs --from');
  if (o.week !== undefined) {
    const t = o.week === true ? now : parseTime(o.week);
    const midnight = Math.floor(t / 86400) * 86400;
    const monday = midnight - ((new Date(midnight * 1000).getUTCDay() + 6) % 7) * 86400;
    if (monday > now) throw new Error(`--week ${o.week}: the week has not begun`);
    return { from: monday, to: Math.min(monday + 7 * 86400 - 1, now) };
  }
  if (o.from !== undefined) {
    const from = parseTime(o.from);
    const to = o.to === undefined ? now : Math.min(parseTime(o.to), now);
    if (!(from < to)) throw new Error('--from must come before --to and before the newest block');
    return { from, to };
  }
  const hours = o.days !== undefined ? o.days * 24 : (o.hours ?? 24);
  if (!(hours > 0)) throw new Error('--hours / --days: a positive number');
  return { from: now - Math.round(hours * 3600), to: now };
}

// ------------------------------------------------------------------ deployments

/** A deployment of the network's core, as its record says. */
export interface KnownDeployment {
  core: Address;
  bank: Address;
  chat: Address | null;
  startBlock: bigint;
  deployedAt: string | null;
  /** The commit whose ABIs decode this core's logs, or null: the current ABIs. */
  abiCommit: string | null;
  /** Deploy transactions (block, fee in base units of the gas token). */
  transactions: { block: bigint; fee: bigint }[];
  /** Where the record came from (for messages). */
  source: string;
}

interface RawRecord {
  chainId?: number;
  core?: string;
  bank?: string;
  tableChat?: string;
  startBlock?: number;
  deployedAt?: string;
  source?: { commit?: string };
  transactions?: { blockNumber?: number; gasUsed?: number | string; effectiveGasPrice?: number | string }[];
}

const git = (args: string[]): string => execFileSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 });
const hasCommit = (c: string): boolean => {
  try {
    git(['cat-file', '-e', `${c}^{commit}`]);
    return true;
  } catch {
    return false;
  }
};

function fromRecord(r: RawRecord, chainId: number, source: string, recordedIn: string | null): KnownDeployment | null {
  if (!r.core || !r.bank || r.startBlock === undefined || (r.chainId !== undefined && r.chainId !== chainId)) return null;
  const commit = r.source?.commit && hasCommit(r.source.commit) ? r.source.commit : recordedIn;
  return {
    core: getAddress(r.core),
    bank: getAddress(r.bank),
    chat: r.tableChat ? getAddress(r.tableChat) : null,
    startBlock: BigInt(r.startBlock),
    deployedAt: r.deployedAt ?? null,
    abiCommit: commit,
    transactions: (r.transactions ?? []).map((t) => ({ block: BigInt(t.blockNumber ?? 0), fee: BigInt(t.gasUsed ?? 0) * BigInt(t.effectiveGasPrice ?? 0) })),
    source,
  };
}

/**
 * Every deployment of network `net` this checkout knows, oldest first: the current record, its
 * earlier versions in git (each redeploy replaces contracts/deployments/<id>.json) and `extra`
 * record files (retired deployments kept elsewhere).
 */
export function knownDeployments(net: NetworkConfig, extra: readonly string[] = []): { list: KnownDeployment[]; notes: string[] } {
  const chainId = net.deployment.chainId;
  const notes: string[] = [];
  const out = new Map<string, KnownDeployment>();
  const add = (d: KnownDeployment | null) => {
    if (d && !out.has(d.core.toLowerCase())) out.set(d.core.toLowerCase(), d);
  };
  const rel = path.relative(REPO_ROOT, net.deployment.file);
  try {
    // The last commit that recorded the current record (its ABIs if the source commit is unknown here).
    const head = git(['log', '-1', '--format=%H', '--', rel]).trim() || null;
    add(fromRecord(JSON.parse(fs.readFileSync(net.deployment.file, 'utf8')) as RawRecord, chainId, rel, head));
    for (const h of git(['log', '--format=%H', '--', rel]).split('\n').filter(Boolean)) {
      try {
        add(fromRecord(JSON.parse(git(['show', `${h}:${rel}`])) as RawRecord, chainId, `${rel}@${h.slice(0, 7)}`, h));
      } catch {
        /* deleted or unreadable at that commit */
      }
    }
  } catch {
    notes.push('git is not available: only the current deployment record and --record files are read');
    add(fromRecord(JSON.parse(fs.readFileSync(net.deployment.file, 'utf8')) as RawRecord, chainId, rel, null));
  }
  for (const f of extra) {
    const d = fromRecord(JSON.parse(fs.readFileSync(f, 'utf8')) as RawRecord, chainId, f, null);
    if (!d) throw new Error(`${f}: not a deployment record of chain ${chainId}`);
    if (!d.abiCommit) notes.push(`${f}: its source commit is not in this checkout; its logs are decoded with the current ABIs`);
    add(d);
  }
  return { list: [...out.values()].sort((a, b) => (a.startBlock < b.startBlock ? -1 : a.startBlock > b.startBlock ? 1 : 0)), notes };
}

/** The deployments live at some time in [fromBlock, toBlock]: deployed by its end and not replaced before its start. */
export function liveDuring<T extends { startBlock: bigint }>(list: readonly T[], fromBlock: bigint, toBlock: bigint): T[] {
  return list.filter((d, i) => d.startBlock <= toBlock && (i === list.length - 1 || list[i + 1]!.startBlock > fromBlock));
}

interface Abis {
  core: Abi;
  bank: Abi;
  chat: Abi;
}

const CURRENT_ABIS: Abis = { core: iTrustPokerAbi as Abi, bank: tokenBankAbi as Abi, chat: tableChatAbi as Abi };
const abiCache = new Map<string, Abis>();

/** The client core's generated ABI file at `commit` (client/core/src/chain/abi/<file>.ts), or null. */
function abiAt(commit: string, file: string): Abi | null {
  try {
    const text = git(['show', `${commit}:client/core/src/chain/abi/${file}.ts`]);
    return JSON.parse(text.slice(text.indexOf('= [') + 2, text.lastIndexOf(']') + 1)) as Abi;
  } catch {
    return null;
  }
}

/** The ABIs a deployment's logs are decoded with: those of its commit, the current ones where git has none. */
export function abisOf(d: { abiCommit: string | null }): Abis {
  if (!d.abiCommit) return CURRENT_ABIS;
  let a = abiCache.get(d.abiCommit);
  if (!a) {
    a = { core: abiAt(d.abiCommit, 'ITrustPoker') ?? CURRENT_ABIS.core, bank: abiAt(d.abiCommit, 'TokenBank') ?? CURRENT_ABIS.bank, chat: abiAt(d.abiCommit, 'TableChat') ?? CURRENT_ABIS.chat };
    abiCache.set(d.abiCommit, a);
  }
  return a;
}

// ------------------------------------------------------------------ chain

/** Core events read from the deploy block (seats and table profiles live across the window's start). */
const HISTORY_EVENTS = ['TableCreated', 'InviteSignerChanged', 'SeatJoined', 'SeatLeft', 'ToppedUp', 'OperatorChanged'];
/** Further core events used from the window. */
const WINDOW_EVENTS = ['HandStarted', 'HandEnded', 'ActionTaken', 'OffenderPenalized', 'PotAwarded'];
/** `Forfeited`: the same outflow on retired cores (their bank's ABI has it instead of `Burned`). */
const BANK_EVENTS = ['Deposited', 'Withdrawn', 'Burned', 'Forfeited'];
const CHAT_EVENTS = ['Message', 'Reaction'];
const NAME_EVENTS_ABI = [
  { type: 'event', name: 'NameSet', inputs: [{ name: 'owner', type: 'address', indexed: true }, { name: 'key', type: 'bytes32', indexed: true }, { name: 'name', type: 'string', indexed: false }] },
] as const;

/** Selectors of the named events the ABI has (older contracts may lack some). */
function selectors(abi: Abi, names: readonly string[]): `0x${string}`[] {
  return abi.filter((i) => i.type === 'event' && names.includes(i.name)).map((i) => toEventSelector(i as never));
}

type RawLog = { data: `0x${string}`; topics: [`0x${string}`, ...`0x${string}`[]]; blockNumber: string; logIndex: string; transactionHash: string };

/** The network's first core is younger than the window. */
export class NotDeployedYet extends Error {}

export interface ActivityOptions extends WindowOptions {
  rpcUrls: string[];
  rps: number;
  /** Further deployment records (retired cores whose records are not in git). */
  records?: string[];
  /** Read receipts and nonces for the gas paid (default true). */
  gas?: boolean;
  /** The operator's own addresses, shown apart from the people. */
  own?: readonly string[];
  progress?: (msg: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One JSON-RPC call through the limiter, over the RPC list in order (a few rounds with pauses).
 * Plain fetch, not viem: a page of a core's logs can be larger than viem reads.
 */
function caller(urls: readonly string[], limiter: RateLimiter) {
  const fetchFn = limiter.fetchFn();
  let id = 0;
  return async (method: string, params: unknown[]): Promise<unknown> => {
    let last: Error = new Error(`${method}: no RPC`);
    for (let attempt = 0; attempt < 3 * urls.length; attempt++) {
      const url = urls[attempt % urls.length]!;
      try {
        const res = await fetchFn(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
          signal: AbortSignal.timeout(60_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
        if (body.error) throw new Error(`${body.error.code}: ${body.error.message}`);
        return body.result;
      } catch (e) {
        last = e as Error;
      }
      await sleep(500 * 2 ** Math.min(attempt, 4));
    }
    throw new Error(`${method}: ${last.message}`);
  };
}

/** JSON-RPC batches through the limiter, over the RPC list in order, retrying calls that fail. */
function batcher(urls: readonly string[], limiter: RateLimiter, size: number) {
  const fetchFn = limiter.fetchFn();
  let id = 0;
  async function once(url: string, calls: { method: string; params: unknown[] }[]): Promise<(unknown | Error)[]> {
    const ids = calls.map(() => ++id);
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(calls.map((c, i) => ({ jsonrpc: '2.0', id: ids[i], method: c.method, params: c.params }))),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { id: number; result?: unknown; error?: { message: string } }[] | { error?: { message: string } };
    if (!Array.isArray(body)) throw new Error(body.error?.message ?? 'not a batch answer');
    const byId = new Map(body.map((x) => [x.id, x]));
    return ids.map((i) => {
      const x = byId.get(i);
      return !x ? new Error('no answer') : x.error ? new Error(x.error.message) : x.result;
    });
  }
  async function run(calls: { method: string; params: unknown[] }[]): Promise<unknown[]> {
    const out: unknown[] = new Array(calls.length);
    let todo = calls.map((_, i) => i);
    for (let attempt = 0; todo.length; attempt++) {
      if (attempt >= 8) throw new Error(`${calls[todo[0]!]!.method}: no answer after ${attempt} attempts`);
      const url = urls[attempt % urls.length]!;
      try {
        const res = await once(url, todo.map((i) => calls[i]!));
        todo = todo.filter((i, j) => {
          const r = res[j];
          if (r instanceof Error || r === null || r === undefined) return true;
          out[i] = r;
          return false;
        });
      } catch {
        /* the whole batch failed: the next endpoint, after a pause */
      }
      if (todo.length) await sleep(500 * 2 ** Math.min(attempt, 4));
    }
    return out;
  }
  /** Runs every call, `size` per batch, a few batches at a time. */
  return async (calls: { method: string; params: unknown[] }[], progress?: (done: number) => void): Promise<unknown[]> => {
    const out: unknown[] = new Array(calls.length);
    const chunks: number[] = [];
    for (let i = 0; i < calls.length; i += size) chunks.push(i);
    let next = 0;
    let done = 0;
    const worker = async () => {
      while (next < chunks.length) {
        const start = chunks[next++]!;
        const res = await run(calls.slice(start, start + size));
        res.forEach((r, j) => (out[start + j] = r));
        done += res.length;
        progress?.(done);
      }
    };
    await Promise.all([1, 2, 3, 4].map(worker));
    return out;
  };
}

async function gasUsd(feeds: readonly { url: string; path: string }[]): Promise<number | null> {
  for (const f of feeds) {
    try {
      const res = await fetch(f.url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) continue;
      let v: unknown = await res.json();
      for (const k of f.path.split('.')) v = (v as Raw | undefined)?.[k];
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return n;
    } catch {
      /* the next feed */
    }
  }
  return null;
}

/** Reads the window's logs, the seats at its start and end, receipts and nonces, then summarizes them. Returns the input too (for --json). */
export async function readActivity(net: NetworkConfig, o: ActivityOptions): Promise<{ input: ActivityInput; report: ActivityReport; notes: string[] }> {
  registerNetwork(net.profile);
  const limiter = new RateLimiter(o.rps);
  const pub = makeBotClients(net.deployment.chainId, o.rpcUrls, { limiter }).publicClient as PublicClient<Transport, Chain>;
  const chainId = await pub.getChainId();
  if (chainId !== net.deployment.chainId) throw new Error(`RPC chain id ${chainId}, deployment says ${net.deployment.chainId}`);
  const say = o.progress ?? (() => {});
  const known = net.local
    ? {
        list: [{ core: net.deployment.core, bank: net.deployment.bank, chat: null, startBlock: net.deployment.startBlock, deployedAt: null, abiCommit: null, transactions: [], source: net.deployment.file } as KnownDeployment],
        notes: [] as string[],
      }
    : knownDeployments(net, o.records ?? []);
  if (net.local) {
    const rec = JSON.parse(fs.readFileSync(net.deployment.file, 'utf8')) as { tableChat?: string };
    if (rec.tableChat) known.list[0]!.chat = getAddress(rec.tableChat);
  }
  const notes = [...known.notes];
  const registry = registryAddress({ id: net.id, local: net.local, chainId: net.deployment.chainId });
  const registryStart = (() => {
    if (!registry) return null;
    const f = path.join(REPO_ROOT, 'contracts/deployments', `${net.id}-names.json`);
    const n = fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, 'utf8')) as { startBlock?: number }).startBlock : undefined;
    return n === undefined ? null : BigInt(n);
  })();

  // The window: from the first block at or after its start to the last block at or before its end.
  const anchors = new Map<bigint, number>();
  const blockTime = async (n: bigint) => {
    let t = anchors.get(n);
    if (t === undefined) anchors.set(n, (t = Number((await pub.getBlock({ blockNumber: n })).timestamp)));
    return t;
  };
  const head = await pub.getBlock({ blockTag: 'latest' });
  anchors.set(head.number, Number(head.timestamp));
  const w = windowOf(o, Number(head.timestamp));
  const earliest = known.list[0]!.startBlock;
  /** The first block in [earliest, head] whose time is at least `t` (head + 1 if none). */
  const firstAtOrAfter = async (t: number) => {
    let lo = earliest;
    let hi = head.number + 1n;
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      if ((await blockTime(mid)) < t) lo = mid + 1n;
      else hi = mid;
    }
    return lo;
  };
  const firstDeploy = await blockTime(earliest);
  if (w.to < firstDeploy) throw new NotDeployedYet(`not deployed yet in the window (first core: ${dayTime(firstDeploy)} UTC)`);
  const fromBlock = await firstAtOrAfter(w.from);
  const toBlock = w.to >= Number(head.timestamp) ? head.number : (await firstAtOrAfter(w.to + 1)) - 1n;
  if (fromBlock > toBlock) throw new Error('no block in the window');
  const fromTime = await blockTime(fromBlock);
  const toTime = await blockTime(toBlock);
  // Anchors about every hour (at least 48 over the window), so interpolated times are within seconds.
  const step = (toBlock - fromBlock) / BigInt(Math.max(48, Math.min(400, Math.ceil((toTime - fromTime) / 3600)))) || 1n;
  for (let b = fromBlock; b < toBlock; b += step) await blockTime(b);
  say(`window: blocks ${fromBlock}–${toBlock}`);

  const live = liveDuring(known.list, fromBlock, toBlock);
  const range = BigInt(net.profile.rpc.logsBlockRange);
  const txs = new Set<string>();
  const call = caller(o.rpcUrls, limiter);
  /** Logs of `address` over [from, to] with these topic0s (all logs when null), page by page; a page that fails is read in halves. */
  const rawLogs = async (address: Address, topic0: `0x${string}`[] | null, from: bigint, to: bigint, onPage: (logs: RawLog[]) => void) => {
    if (from > to || (topic0 && !topic0.length)) return;
    const page = async (a: bigint, b: bigint): Promise<void> => {
      const filter = { address, fromBlock: `0x${a.toString(16)}`, toBlock: `0x${b.toString(16)}`, ...(topic0 ? { topics: [topic0] } : {}) };
      try {
        onPage((await call('eth_getLogs', [filter])) as RawLog[]);
      } catch (e) {
        if (b - a < 16n) throw e;
        const mid = (a + b) / 2n;
        await page(a, mid);
        await page(mid + 1n, b);
      }
    };
    for (let a = from; a <= to; a += range) await page(a, a + range - 1n > to ? to : a + range - 1n);
  };
  const decode = (abi: Abi, names: readonly string[], logs: RawLog[], out: Ev[], window: boolean) => {
    for (const l of logs) {
      if (window) txs.add(l.transactionHash);
      try {
        const ev = decodeEventLog({ abi, data: l.data, topics: l.topics }) as unknown as { eventName: string; args: Raw };
        if (names.includes(ev.eventName)) out.push({ name: ev.eventName, block: BigInt(l.blockNumber), logIndex: Number(BigInt(l.logIndex)), args: ev.args });
      } catch {
        /* another event */
      }
    }
  };
  const readGas = o.gas !== false;
  const knownBefore = new Set<string>();

  const cores: CoreInput[] = [];
  for (const [i, dep] of live.entries()) {
    const abi = abisOf(dep);
    const tag = live.length > 1 ? (dep.deployedAt ? dep.deployedAt.slice(5, 10) : `c${i + 1}`) : '';
    say(`core ${dep.core}: seats and tables before the window`);
    const coreEvents: Ev[] = [];
    await rawLogs(dep.core, selectors(abi.core, HISTORY_EVENTS), dep.startBlock, fromBlock - 1n, (l) => decode(abi.core, HISTORY_EVENTS, l, coreEvents, false));
    for (const e of coreEvents) if (e.name === 'SeatJoined') knownBefore.add(lower(e.args.owner));
    say(`core ${dep.core}: the window${readGas ? ' (all logs, for the gas)' : ''}`);
    const wanted = [...HISTORY_EVENTS, ...WINDOW_EVENTS];
    const start = fromBlock > dep.startBlock ? fromBlock : dep.startBlock;
    await rawLogs(dep.core, readGas ? null : selectors(abi.core, wanted), start, toBlock, (l) => decode(abi.core, wanted, l, coreEvents, true));
    coreEvents.sort((x, y) => (x.block === y.block ? x.logIndex - y.logIndex : x.block < y.block ? -1 : 1));
    say(`core ${dep.core}: bank${dep.chat ? ', table chat' : ''}`);
    await rawLogs(dep.bank, selectors(abi.bank, ['Deposited']), dep.startBlock, fromBlock - 1n, (l) => {
      for (const x of l) knownBefore.add(lower(`0x${x.topics[1]!.slice(26)}`));
    });
    const bank: Ev[] = [];
    await rawLogs(dep.bank, selectors(abi.bank, BANK_EVENTS), start, toBlock, (l) => decode(abi.bank, BANK_EVENTS, l, bank, true));
    const chat: Ev[] = [];
    if (dep.chat) await rawLogs(dep.chat, selectors(abi.chat, CHAT_EVENTS), start, toBlock, (l) => decode(abi.chat, CHAT_EVENTS, l, chat, true));

    // Stack + bond of the seats taken at a block (from the core's own tableView).
    const seatsAt = async (block: bigint, taken: Map<string, string>) => {
      const res: Record<string, bigint> = {};
      const ids = [...new Set([...taken.keys()].map((k) => k.split(':')[0]!))];
      await Promise.all(
        ids.map(async (id) => {
          try {
            const raw = (await pub.readContract({ address: dep.core, abi: abi.core, functionName: 'tableView', args: [BigInt(id)], blockNumber: block } as never)) as { seats: Raw[] };
            raw.seats.forEach((s, j) => {
              const key = `${id}:${j}`;
              if (Number(s.status) !== SeatStatus.Empty && taken.get(key) === lower(s.owner)) res[key] = BigInt(s.stack as bigint) + BigInt(s.bond as bigint);
            });
          } catch (e) {
            notes.push(`core ${dep.core} table ${id}: tableView at block ${block} failed (${(e as Error).message.split('\n')[0]}): results there unknown`);
          }
        }),
      );
      return res;
    };
    const takenAt = (last: bigint) => {
      const taken = new Map<string, string>();
      for (const e of coreEvents) {
        if (e.block > last) break;
        const key = `${e.args.tableId}:${e.args.seat}`;
        if (e.name === 'SeatJoined') taken.set(key, lower(e.args.owner));
        else if (e.name === 'SeatLeft') taken.delete(key);
      }
      return taken;
    };
    const startSeats = fromBlock > dep.startBlock ? await seatsAt(fromBlock - 1n, takenAt(fromBlock - 1n)) : {};
    const openSeats = await seatsAt(toBlock, takenAt(toBlock));
    cores.push({ label: tag, address: dep.core, deployBlock: dep.startBlock, deployedAt: dep.deployedAt, core: coreEvents, bank, chat, startSeats, openSeats });
  }

  // Who was on the network before the window: seats and deposits at the earlier cores (each up to
  // the next deploy, when the clients moved on) and nicknames since the registry's deploy.
  say('history: earlier cores and nicknames');
  for (const [i, dep] of known.list.entries()) {
    if (live.includes(dep) || dep.startBlock >= fromBlock) continue;
    const abi = abisOf(dep);
    const nextStart = known.list[i + 1]?.startBlock ?? fromBlock;
    const end = (nextStart < fromBlock ? nextStart : fromBlock) - 1n;
    await rawLogs(dep.core, selectors(abi.core, ['SeatJoined']), dep.startBlock, end, (l) => {
      for (const x of l) if (x.topics[3]) knownBefore.add(lower(`0x${x.topics[3].slice(26)}`));
    });
    await rawLogs(dep.bank, selectors(abi.bank, ['Deposited']), dep.startBlock, end, (l) => {
      for (const x of l) knownBefore.add(lower(`0x${x.topics[1]!.slice(26)}`));
    });
  }
  const nameEvents: Ev[] = [];
  if (registry) {
    const nameSet = selectors(NAME_EVENTS_ABI as Abi, ['NameSet']);
    if (registryStart !== null) {
      await rawLogs(registry, nameSet, registryStart, fromBlock - 1n, (l) => {
        for (const x of l) knownBefore.add(lower(`0x${x.topics[1]!.slice(26)}`));
      });
    }
    await rawLogs(registry, nameSet, fromBlock, toBlock, (l) => decode(NAME_EVENTS_ABI as Abi, ['NameSet'], l, nameEvents, true));
  }
  const historyFrom = [registryStart, ...known.list.map((d) => d.startBlock)].filter((b): b is bigint => b !== null && b < fromBlock).reduce<bigint | null>((m, b) => (m === null || b < m ? b : m), null);
  if (historyFrom !== null) await blockTime(historyFrom);

  // Nicknames of everyone in the logs.
  const addrs = new Set<string>();
  for (const c of cores) for (const e of [...c.core, ...c.bank, ...c.chat]) for (const k of ['owner', 'host', 'player']) if (typeof e.args[k] === 'string') addrs.add(lower(e.args[k]));
  for (const e of nameEvents) addrs.add(lower(e.args.owner));
  const nameOf: Record<string, string> = {};
  if (registry) {
    const list = [...addrs] as Address[];
    for (let i = 0; i < list.length; i += 100) {
      const part = list.slice(i, i + 100);
      const res = (await pub.readContract({ address: registry, abi: nameRegistryAbi, functionName: 'namesOf', args: [part] })) as readonly string[];
      part.forEach((a, j) => (nameOf[a] = res[j] ?? ''));
    }
  }

  // Gas: the receipts of the window's transactions, and how many transactions each sender sent.
  let gas: GasInput | null = null;
  if (readGas) {
    const batch = batcher(o.rpcUrls, limiter, 10);
    const hashes = [...txs];
    say(`gas: ${hashes.length} receipts`);
    let last = 0;
    const receipts = (await batch(
      hashes.map((h) => ({ method: 'eth_getTransactionReceipt', params: [h] })),
      (n) => {
        if (n - last >= 1000) {
          last = n;
          say(`gas: ${n} of ${hashes.length} receipts`);
        }
      },
    )) as { from: string; gasUsed: string; effectiveGasPrice?: string; gasPrice?: string }[];
    const fees: TxFee[] = receipts.map((r, i) => ({ hash: hashes[i]!, from: lower(r.from), fee: BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice ?? r.gasPrice ?? '0x0') }));
    const senders = new Set(fees.map((f) => f.from));
    for (const c of cores) for (const e of c.core) if (e.name === 'SeatJoined' && e.block >= fromBlock) senders.add(lower(e.args.owner));
    for (const c of cores) for (const e of c.bank) if (e.args.player) senders.add(lower(e.args.player));
    const list = [...senders];
    say(`gas: nonces of ${list.length} senders`);
    const tag = (b: bigint) => `0x${b.toString(16)}`;
    const before = fromBlock > 0n ? fromBlock - 1n : 0n;
    const counts = (await batch(list.flatMap((a) => [
      { method: 'eth_getTransactionCount', params: [a, tag(before)] },
      { method: 'eth_getTransactionCount', params: [a, tag(toBlock)] },
    ]))) as string[];
    const sent: Record<string, number> = {};
    list.forEach((a, i) => (sent[a] = Number(BigInt(counts[2 * i + 1]!) - BigInt(counts[2 * i]!))));
    gas = { txs: fees, sent, symbol: net.profile.nativeCurrency.symbol, decimals: net.profile.nativeCurrency.decimals, usd: await gasUsd(net.profile.gasUsdFeeds ?? []) };
  }

  const deploys = known.list
    .map((d) => ({ d, t: d.transactions.filter((t) => t.block >= fromBlock && t.block <= toBlock) }))
    .filter((x) => x.t.length)
    .map((x) => ({ label: x.d.core, txs: x.t.length, fee: x.t.reduce((s, t) => s + t.fee, 0n) }));

  const input: ActivityInput = {
    network: net.profile.name,
    realMoney: !net.local && !net.profile.testnet,
    fromBlock,
    toBlock,
    fromTime,
    toTime,
    cores,
    names: nameEvents,
    nameOf,
    anchors: [...anchors.entries()].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)),
    knownBefore: [...knownBefore],
    own: (o.own ?? []).map(lower),
    historyFrom,
    gas,
    deploys,
  };
  say(`${limiter.stats.requests} RPC requests`);
  return { input, report: summarize(input), notes };
}
