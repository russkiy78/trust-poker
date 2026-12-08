// SPDX-License-Identifier: UNLICENSED
// `activity`: what happened at a network's core over the last hours (default 24), read from the
// chain alone, without keys: tables played and created, hands and how they ended, the people who
// sat down (their tables, hands, time seated, result), money added and withdrawn, table chat and
// new nicknames. Bots are counted apart: a seat that declared a bot kind at `join` (PROTOCOL §4.2)
// or an owner whose nickname starts with "bot_" (names.ts).
//
// Sources: logs of the core (seat and table events from its deploy block, everything else from the
// window's first block), the bank (deposits, withdrawals), TableChat and NameRegistry (window only),
// and tableView of the tables where someone still sits at the end (stacks of the open seats).
// Watching a table and opening the app leave nothing on chain, so they are not counted.
import fs from 'node:fs';
import { decodeEventLog, getAddress, toEventSelector, type Abi, type Address, type Chain, type PublicClient, type Transport } from 'viem';
import { BotKind, HandOutcome, enumName, iTrustPokerAbi, normalizeTableView, registerNetwork, SeatStatus, TableMode, tableChatAbi, tokenBankAbi } from '@trust-poker/core';
import type { NetworkConfig } from './config';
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

export interface ActivityInput {
  network: string;
  coreAddress: Address;
  /** The core's deploy block (the window never starts before it). */
  deployBlock: bigint;
  /** The window: its first and last block and their times (unix seconds). */
  fromBlock: bigint;
  toBlock: bigint;
  fromTime: number;
  toTime: number;
  /** Core events up to `toBlock` in chain order: seat and table events from the deploy, the rest from `fromBlock`. */
  core: Ev[];
  /** Bank, TableChat and NameRegistry events of the window. */
  bank: Ev[];
  chat: Ev[];
  names: Ev[];
  /** Nicknames by lower-case owner address ('' = none). */
  nameOf: Record<string, string>;
  /** (block, unix time) pairs in ascending order; event times are interpolated between them. */
  anchors: [bigint, number][];
  /** Stack + bond of the seats still taken at `toBlock`, by `<tableId>:<seat>`. */
  openSeats: Record<string, bigint>;
}

export interface PersonRow {
  address: Address;
  name: string;
  bot: boolean;
  /** Sat at a table during the window. */
  sat: boolean;
  /** First seat at this core inside the window. */
  isNew: boolean;
  joins: number;
  tables: string[];
  hands: number;
  actions: number;
  timeouts: number;
  penalties: number;
  potsWon: number;
  /** Seconds seated inside the window. */
  seatSeconds: number;
  /** Chips: released and still seated minus bought in, over the seat sessions that overlap the window; null when a stack could not be read. */
  result: bigint | null;
  deposits: number;
  deposited: bigint;
  withdrawals: number;
  withdrawn: bigint;
  messages: number;
  reactions: number;
  firstSeen: number | null;
  lastSeen: number | null;
}

export interface TableRow {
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

export interface ActivityReport {
  network: string;
  core: Address;
  from: { block: bigint; time: number };
  to: { block: bigint; time: number };
  /** The core is younger than the hours asked for: the window starts at its deploy. */
  sinceDeploy: boolean;
  tables: { played: number; created: number; createdPublic: number; createdPrivate: number; list: TableRow[] };
  hands: { started: number; ended: number; outcomes: Record<string, number>; peopleHands: number; botOnlyHands: number; humanTimeouts: number; humanPenalties: number };
  /** Everyone but bots who did something on chain in the window, the ones who sat first. */
  people: PersonRow[];
  bots: PersonRow[];
  money: { deposits: number; deposited: bigint; withdrawals: number; withdrawn: bigint };
  chat: { messages: number; reactions: number };
  /** Nicknames set in the window (NameRegistry is shared by every core of the network). */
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

interface Session {
  owner: string;
  table: string;
  joinBlock: bigint;
  locked: bigint;
}

/** Builds the report from the logs (pure: no chain access). */
export function summarize(d: ActivityInput): ActivityReport {
  const at = (b: bigint) => timeAt(d.anchors, b);
  const inWindow = (b: bigint) => b >= d.fromBlock && b <= d.toBlock;
  const nameOf = (a: string) => d.nameOf[a] ?? '';

  const tables = new Map<string, TableRow & { bond: bigint }>();
  const seats = new Map<string, Session>();
  const declared = new Set<string>();
  const firstJoin = new Map<string, bigint>();
  const people = new Map<string, PersonRow & { tableSet: Set<string>; result: bigint | null }>();
  const tablePeople = new Map<string, Set<string>>();

  const person = (a: string) => {
    let p = people.get(a);
    if (!p) {
      p = {
        address: getAddress(a),
        name: nameOf(a),
        bot: false,
        sat: false,
        isNew: false,
        joins: 0,
        tables: [],
        tableSet: new Set(),
        hands: 0,
        actions: 0,
        timeouts: 0,
        penalties: 0,
        potsWon: 0,
        seatSeconds: 0,
        result: 0n,
        deposits: 0,
        deposited: 0n,
        withdrawals: 0,
        withdrawn: 0n,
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
    p.result = released === null || p.result === null ? null : p.result + released - s.locked;
    sitAt(s.owner, s.table);
  };

  const hands = { started: 0, ended: 0, outcomes: {} as Record<string, number>, peopleHands: 0, botOnlyHands: 0, humanTimeouts: 0, humanPenalties: 0 };
  const handPeople = new Map<string, string[]>();

  for (const e of d.core) {
    const a = e.args;
    const tid = a.tableId === undefined ? '' : String(a.tableId);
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
        if (!firstJoin.has(owner)) firstJoin.set(owner, e.block);
        seats.set(`${tid}:${a.seat}`, { owner, table: tid, joinBlock: e.block, locked: BigInt(a.buyIn as bigint) + table(tid).bond });
        if (inWindow(e.block)) {
          const p = seen(owner, e.block);
          p.joins++;
          sitAt(owner, tid);
        }
        break;
      }
      case 'ToppedUp': {
        const s = seats.get(`${tid}:${a.seat}`);
        if (s) s.locked += BigInt(a.stackAdded as bigint) + BigInt(a.bondAdded as bigint);
        if (s && inWindow(e.block)) seen(s.owner, e.block);
        break;
      }
      case 'SeatLeft': {
        const key = `${tid}:${a.seat}`;
        const s = seats.get(key);
        seats.delete(key);
        if (s) closeSession(s, e.block, BigInt(a.released as bigint));
        if (s && inWindow(e.block)) seen(s.owner, e.block);
        break;
      }
      case 'HandStarted': {
        const owners = (a.roster as readonly number[]).map((i) => seats.get(`${tid}:${i}`)?.owner).filter((x): x is string => !!x);
        handPeople.set(`${tid}:${a.handId}`, owners);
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
        const s = seats.get(`${tid}:${a.seat}`);
        if (!s) break;
        const p = seen(s.owner, e.block);
        p.actions++;
        if (a.timedOut) p.timeouts++;
        break;
      }
      case 'OffenderPenalized': {
        const s = seats.get(`${tid}:${a.seat}`);
        if (s) seen(s.owner, e.block).penalties++;
        break;
      }
      case 'PotAwarded':
        for (const w of a.winners as readonly number[]) {
          const s = seats.get(`${tid}:${w}`);
          if (s) person(s.owner).potsWon++;
        }
        break;
    }
  }
  // Seats still taken at the end of the window.
  for (const [key, s] of seats) closeSession(s, d.toBlock, d.openSeats[key] ?? null);

  for (const e of d.bank) {
    const p = seen(lower(e.args.player), e.block);
    if (e.name === 'Deposited') {
      p.deposits++;
      p.deposited += BigInt(e.args.amount as bigint);
    } else if (e.name === 'Withdrawn') {
      p.withdrawals++;
      p.withdrawn += BigInt(e.args.amount as bigint);
    }
  }
  const tableMessages = new Map<string, number>();
  for (const e of d.chat) {
    const p = seen(lower(e.args.owner), e.block);
    if (e.name === 'Message') {
      p.messages++;
      const id = String(e.args.tableId);
      tableMessages.set(id, (tableMessages.get(id) ?? 0) + 1);
    } else p.reactions++;
  }
  const newNames: ActivityReport['newNames'] = [];
  for (const e of d.names) {
    if (e.name !== 'NameSet') continue;
    seen(lower(e.args.owner), e.block);
    newNames.push({ address: getAddress(String(e.args.owner)), name: String(e.args.name) });
  }

  const isBot = (a: string) => declared.has(a) || nameOf(a).startsWith('bot_');
  for (const [a, p] of people) {
    p.bot = isBot(a);
    const first = firstJoin.get(a);
    p.isNew = first !== undefined && inWindow(first);
    p.tables = [...p.tableSet].sort((x, y) => Number(x) - Number(y));
    if (!p.sat) p.result = null;
  }
  for (const [key, owners] of handPeople) {
    const t = table(key.split(':')[0]!);
    const n = owners.filter((o) => !isBot(o)).length;
    if (n >= 2) {
      hands.peopleHands++;
      t.peopleHands++;
    } else if (n === 0) {
      hands.botOnlyHands++;
      t.botOnlyHands++;
    }
  }
  for (const p of people.values()) {
    if (p.bot) continue;
    hands.humanTimeouts += p.timeouts;
    hands.humanPenalties += p.penalties;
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
  list.sort((x, y) => y.hands - x.hands || Number(x.id) - Number(y.id));

  const strip = ({ tableSet: _s, ...p }: PersonRow & { tableSet: Set<string> }): PersonRow => p;
  const order = (x: PersonRow, y: PersonRow) => Number(y.sat) - Number(x.sat) || y.hands - x.hands || y.seatSeconds - x.seatSeconds || (x.firstSeen ?? 0) - (y.firstSeen ?? 0);
  const all = [...people.values()].map(strip);
  const humans = all.filter((p) => !p.bot).sort(order);
  const created = list.filter((t) => t.createdAt !== null);

  return {
    network: d.network,
    core: d.coreAddress,
    from: { block: d.fromBlock, time: d.fromTime },
    to: { block: d.toBlock, time: d.toTime },
    sinceDeploy: d.fromBlock <= d.deployBlock,
    tables: {
      played: list.filter((t) => t.hands > 0).length,
      created: created.length,
      createdPublic: created.filter((t) => !t.isPrivate).length,
      createdPrivate: created.filter((t) => t.isPrivate).length,
      list,
    },
    hands,
    people: humans,
    bots: all.filter((p) => p.bot && p.sat).sort(order),
    money: {
      deposits: humans.reduce((s, p) => s + p.deposits, 0),
      deposited: humans.reduce((s, p) => s + p.deposited, 0n),
      withdrawals: humans.reduce((s, p) => s + p.withdrawals, 0),
      withdrawn: humans.reduce((s, p) => s + p.withdrawn, 0n),
    },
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
};

export function formatReport(r: ActivityReport, names: Record<string, string>): string {
  const who = (a: string) => label({ name: names[a.toLowerCase()] ?? '', address: a });
  const out: string[] = [];
  const hours = Math.round((r.to.time - r.from.time) / 360) / 10;
  out.push(`Trust Poker activity · ${r.network} · core ${r.core}`);
  out.push(`${dayTime(r.from.time)} – ${dayTime(r.to.time)} UTC (${hours} h${r.sinceDeploy ? ', since the core was deployed' : ''}), blocks ${r.from.block}–${r.to.block}`);
  const sat = r.people.filter((p) => p.sat);
  out.push('');
  out.push(
    `Summary: ${r.tables.played} table(s) played, ${r.hands.started} hand(s); ${sat.length} person(s) sat down (${sat.filter((p) => p.isNew).length} new at this core), ` +
      `${r.hands.peopleHands} hand(s) with two or more people; ${r.bots.length} bot(s) played.`,
  );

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
        t.firstHand === null ? '—' : `${hhmm(t.firstHand)}–${hhmm(t.lastHand!)}`,
        t.createdAt === null ? 'earlier' : `${hhmm(t.createdAt)} by ${t.host ? who(t.host) : '?'}`,
        String(t.messages),
      ]);
    }
    out.push(...grid(rows, new Set([0, 4, 5, 6, 7, 9, 12])));
  }

  const outcomes = Object.entries(r.hands.outcomes)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${n} ${OUTCOME_TEXT[k] ?? k}`)
    .join(', ');
  out.push('', `Hands: ${r.hands.started} started, ${r.hands.ended} ended${outcomes ? ` (${outcomes})` : ''}`);
  out.push(`  with two or more people: ${r.hands.peopleHands}; bots only (no person dealt in): ${r.hands.botOnlyHands}`);
  out.push(`  people's timed-out actions: ${r.hands.humanTimeouts}; penalties on people: ${r.hands.humanPenalties}`);

  out.push('', `People (bots apart): ${sat.length} sat down, ${sat.filter((p) => p.isNew).length} of them new at this core`);
  if (sat.length) {
    const rows = [['name', 'address', 'new', 'tables', 'hands', 'actions', 'seated', 'result', 'pots', 'timeouts', 'penalties', 'added', 'withdrawn', 'chat', 'seen (UTC)']];
    for (const p of sat) {
      rows.push([
        p.name || '—',
        short(p.address),
        p.isNew ? 'yes' : '',
        p.tables.join(','),
        String(p.hands),
        String(p.actions),
        duration(p.seatSeconds),
        p.result === null ? '?' : usd(p.result, true),
        String(p.potsWon),
        String(p.timeouts),
        String(p.penalties),
        p.deposited ? usd(p.deposited) : '—',
        p.withdrawn ? usd(p.withdrawn) : '—',
        p.messages || p.reactions ? `${p.messages}/${p.reactions}` : '—',
        p.firstSeen === null ? '—' : `${hhmm(p.firstSeen)}–${hhmm(p.lastSeen!)}`,
      ]);
    }
    out.push(...grid(rows, new Set([4, 5, 6, 7, 8, 9, 10, 11, 12])));
    out.push('  result: chips back and still seated minus bought in, over seat sessions that overlap the window; chat: messages/reactions');
  }
  const others = r.people.filter((p) => !p.sat);
  if (others.length) {
    out.push('', 'Active without sitting down:');
    for (const p of others) {
      const what = [p.deposits ? `added ${usd(p.deposited)}` : '', p.withdrawals ? `withdrew ${usd(p.withdrawn)}` : '', r.newNames.some((n) => n.address === p.address) ? 'set a nickname' : '']
        .filter(Boolean)
        .join(', ');
      out.push(`  ${p.name ? `${p.name} (${short(p.address)})` : short(p.address)}: ${what || 'seen'} · ${hhmm(p.firstSeen!)}`);
    }
  }

  out.push('', `Money (people): added ${usd(r.money.deposited)} in ${r.money.deposits} deposit(s); withdrawn ${usd(r.money.withdrawn)} in ${r.money.withdrawals} withdrawal(s)`);
  out.push(`Table chat (people): ${r.chat.messages} message(s), ${r.chat.reactions} reaction(s)`);
  out.push(`New nicknames: ${r.newNames.length ? r.newNames.map((n) => n.name).join(', ') : '—'}`);

  const botHands = r.bots.reduce((s, p) => s + p.hands, 0);
  out.push('', `Bots: ${r.bots.length ? r.bots.map((b) => `${label(b)} ${b.hands} hands at ${b.tables.length} table(s)`).join('; ') : '—'}${r.bots.length ? ` (${botHands} bot seats in hands)` : ''}`);
  return out.join('\n');
}

// ------------------------------------------------------------------ chain

/** Core events read from the deploy block (seats and table profiles live across the window's start). */
const HISTORY_EVENTS = ['TableCreated', 'InviteSignerChanged', 'SeatJoined', 'SeatLeft', 'ToppedUp'];
/** Further core events read for the window only. */
const WINDOW_EVENTS = ['HandStarted', 'HandEnded', 'ActionTaken', 'OffenderPenalized', 'PotAwarded'];
const NAME_EVENTS_ABI = [
  { type: 'event', name: 'NameSet', inputs: [{ name: 'owner', type: 'address', indexed: true }, { name: 'key', type: 'bytes32', indexed: true }, { name: 'name', type: 'string', indexed: false }] },
] as const;

function selectors(abi: Abi, names: readonly string[]): `0x${string}`[] {
  const out = abi.filter((i) => i.type === 'event' && names.includes(i.name)).map((i) => toEventSelector(i as never));
  if (out.length !== names.length) throw new Error(`events not in the ABI: ${names.join(', ')}`);
  return out;
}

export interface ActivityOptions {
  hours: number;
  rpcUrls: string[];
  rps: number;
  progress?: (msg: string) => void;
}

/** Reads the window's logs and the open seats, then summarizes them. Returns the input too (for --json). */
export async function readActivity(net: NetworkConfig, o: ActivityOptions): Promise<{ input: ActivityInput; report: ActivityReport }> {
  registerNetwork(net.profile);
  const limiter = new RateLimiter(o.rps);
  const pub = makeBotClients(net.deployment.chainId, o.rpcUrls, { limiter }).publicClient as PublicClient<Transport, Chain>;
  const chainId = await pub.getChainId();
  if (chainId !== net.deployment.chainId) throw new Error(`RPC chain id ${chainId}, deployment says ${net.deployment.chainId}`);
  const record = JSON.parse(fs.readFileSync(net.deployment.file, 'utf8')) as { tableChat?: string };
  const chat = record.tableChat ? getAddress(record.tableChat) : null;
  const registry = registryAddress({ id: net.id, local: net.local, chainId: net.deployment.chainId });
  const core = net.deployment.core;
  const start = net.deployment.startBlock;
  const say = o.progress ?? (() => {});

  // The window: the first block at or after (head time − hours), not before the deploy.
  const anchors = new Map<bigint, number>();
  const blockTime = async (n: bigint) => {
    let t = anchors.get(n);
    if (t === undefined) anchors.set(n, (t = Number((await pub.getBlock({ blockNumber: n })).timestamp)));
    return t;
  };
  const head = await pub.getBlock({ blockTag: 'latest' });
  anchors.set(head.number, Number(head.timestamp));
  const target = Number(head.timestamp) - Math.round(o.hours * 3600);
  let lo = start;
  let hi = head.number;
  if ((await blockTime(start)) < target) {
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      if ((await blockTime(mid)) < target) lo = mid + 1n;
      else hi = mid;
    }
  }
  const fromBlock = lo;
  const toBlock = head.number;
  // Anchors every ~1/48 of the window, so interpolated times are within seconds.
  const step = (toBlock - fromBlock) / 48n || 1n;
  for (let b = fromBlock; b < toBlock; b += step) await blockTime(b);
  say(`window: blocks ${fromBlock}–${toBlock}`);

  const range = BigInt(net.profile.rpc.logsBlockRange);
  const logs = async (address: Address, abi: Abi, names: readonly string[], from: bigint, to: bigint): Promise<Ev[]> => {
    const out: Ev[] = [];
    if (from > to) return out;
    const topics = selectors(abi, names);
    for (let a = from; a <= to; a += range) {
      const b = a + range - 1n > to ? to : a + range - 1n;
      const raw = (await pub.request({
        method: 'eth_getLogs',
        params: [{ address, fromBlock: `0x${a.toString(16)}`, toBlock: `0x${b.toString(16)}`, topics: [topics] }],
      } as never)) as { data: `0x${string}`; topics: [`0x${string}`, ...`0x${string}`[]]; blockNumber: string; logIndex: string }[];
      for (const l of raw) {
        try {
          const ev = decodeEventLog({ abi, data: l.data, topics: l.topics }) as unknown as { eventName: string; args: Raw };
          out.push({ name: ev.eventName, block: BigInt(l.blockNumber), logIndex: Number(BigInt(l.logIndex)), args: ev.args });
        } catch {
          /* another event with the same selector */
        }
      }
    }
    return out;
  };

  say(`core: seats and tables since the deploy (block ${start})`);
  const history = await logs(core, iTrustPokerAbi as Abi, HISTORY_EVENTS, start, fromBlock - 1n);
  say('core: the window');
  const recent = await logs(core, iTrustPokerAbi as Abi, [...HISTORY_EVENTS, ...WINDOW_EVENTS], fromBlock, toBlock);
  const coreEvents = [...history, ...recent].sort((x, y) => (x.block === y.block ? x.logIndex - y.logIndex : x.block < y.block ? -1 : 1));
  say('bank, table chat, nicknames');
  const bank = await logs(net.deployment.bank, tokenBankAbi as Abi, ['Deposited', 'Withdrawn'], fromBlock, toBlock);
  const chatEvents = chat ? await logs(chat, tableChatAbi as Abi, ['Message', 'Reaction'], fromBlock, toBlock) : [];
  const nameEvents = registry ? await logs(registry, NAME_EVENTS_ABI as Abi, ['NameSet'], fromBlock, toBlock) : [];

  // Stacks of the seats still taken (for their result).
  const taken = new Map<string, string>();
  for (const e of coreEvents) {
    const key = `${e.args.tableId}:${e.args.seat}`;
    if (e.name === 'SeatJoined') taken.set(key, lower(e.args.owner));
    else if (e.name === 'SeatLeft') taken.delete(key);
  }
  const openSeats: Record<string, bigint> = {};
  const openTables = [...new Set([...taken.keys()].map((k) => k.split(':')[0]!))];
  await Promise.all(
    openTables.map(async (id) => {
      const raw = await pub.readContract({ address: core, abi: iTrustPokerAbi, functionName: 'tableView', args: [BigInt(id)], blockNumber: toBlock } as never);
      normalizeTableView(raw as Raw).seats.forEach((s, i) => {
        const key = `${id}:${i}`;
        if (s.status !== SeatStatus.Empty && taken.get(key) === lower(s.owner)) openSeats[key] = BigInt(s.stack) + BigInt(s.bond);
      });
    }),
  );

  // Nicknames of everyone in the logs.
  const addrs = new Set<string>();
  for (const e of [...coreEvents, ...bank, ...chatEvents, ...nameEvents]) {
    for (const k of ['owner', 'host', 'player']) if (typeof e.args[k] === 'string') addrs.add(lower(e.args[k]));
  }
  const nameOf: Record<string, string> = {};
  if (registry) {
    const list = [...addrs] as Address[];
    for (let i = 0; i < list.length; i += 100) {
      const part = list.slice(i, i + 100);
      const res = (await pub.readContract({ address: registry, abi: nameRegistryAbi, functionName: 'namesOf', args: [part] })) as readonly string[];
      part.forEach((a, j) => (nameOf[a] = res[j] ?? ''));
    }
  }

  const input: ActivityInput = {
    network: net.profile.name,
    coreAddress: core,
    deployBlock: start,
    fromBlock,
    toBlock,
    fromTime: anchors.get(fromBlock)!,
    toTime: Number(head.timestamp),
    core: coreEvents,
    bank,
    chat: chatEvents,
    names: nameEvents,
    nameOf,
    anchors: [...anchors.entries()].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)),
    openSeats,
  };
  say(`${limiter.stats.requests} RPC requests`);
  return { input, report: summarize(input) };
}
