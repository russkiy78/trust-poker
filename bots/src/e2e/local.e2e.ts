// SPDX-License-Identifier: MIT OR Apache-2.0
// Bots on a throwaway anvil (scripts/local-e2e.sh): a scripted human (core's headless Driver,
// anvil account 0) creates a public 3-seat resilient table and sits down; the fill daemon (two
// bots, anvil accounts 5 and 6, session keys, nicknames) fills it; 10 hands are played, every hand
// started by a bot only because a human was seated and ready; the human and the bots prepare the
// next hand (§6.10), so some hands start from an adopted preparation. Then the human leaves and the bots
// leave after their idle time without starting a bots-only hand. Checks: every hand settled,
// every roster holds the human, no HandStarted after the human left, startHand sent only by bot
// session keys, chip conservation (free balances + locked = deposits − withdrawals, the bank holds exactly
// their value in the dollar token, nothing burned, nothing locked at the end), all bot
// actions legal (the core would revert otherwise). Further cases: a bot joins a private table by
// invite link; a bot cut below the gas minimum leaves at the end of its hand while play goes on.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { decodeEventLog, toHex, type Address, type Hex, type Log as ViemLog } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Action, HandOutcome, HandState, LocalProver, SeatStatus, buildJoinCall, mySeat, chipsToUnits, iTrustPokerAbi, seatKeyPair, signInvite, tokenBankAbi, type Snapshot } from '@trust-poker/core';
import { erc20Abi } from 'viem';
import { Driver, type BetPolicy } from '@trust-poker/core/node';
import { localNetwork } from '../config';
import { Engine } from '../engine';
import { Log } from '../log';
import { betStateOf, legalActions, legalize } from '../policy/legal';
import { engineOptions, parseArgs } from '../cli';
import { parseInviteLink } from '../invite';
import { strategyKind } from '../policy/strategy';

const DEP = process.env.E2E_DEPLOYMENT;
const HANDS = Number(process.env.E2E_HANDS ?? 10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The scripted human's driver on the local deployment (its deployment.json carries the network block). */
function localDriver(net: ReturnType<typeof localNetwork>, e: Engine, prover: LocalProver): Driver {
  const dep = net.deployment;
  const network = (JSON.parse(fs.readFileSync(dep.file, 'utf8')) as { network: unknown }).network;
  return new Driver(
    { status: 'deployed', chainId: dep.chainId, rpcUrl: net.rpcUrls[0]!, core: dep.core, bank: dep.bank, token: dep.token, network, deployBlock: Number(dep.startBlock) } as ConstructorParameters<typeof Driver>[0],
    e.crypto,
    prover,
  );
}

/** The human's betting: a different line per hand, so bots see calls, raises, bets and folds. */
function humanPolicy(hand: () => bigint): BetPolicy {
  return (snap: Snapshot, _p, me) => {
    const s = betStateOf(snap.hand, snap.table, me);
    const l = legalActions(s);
    const pot = snap.hand.pot;
    // Never a call of more than half the chips behind, so the human cannot bust: alone with the
    // bots it would sit out, and they never start a bots-only hand (the run would wait for good).
    const guard = (d: ReturnType<typeof legalize>) => (d.action === Action.Call && 2n * l.callAmount > s.me.stack ? { action: Action.Fold } : d);
    switch (Number(hand() % 4n)) {
      case 0: // check/call down
        return guard(legalize({ kind: 'checkCall' }, s));
      case 1: // raise preflop, then check/call
        return guard(snap.hand.street === 0 ? legalize({ kind: 'raise', to: l.minRaiseTo + snap.table.params.bigBlind, allowAllIn: false }, s) : legalize({ kind: 'checkCall' }, s));
      case 2: // check, fold to a bet on the flop or later
        return guard(snap.hand.street === 0 ? legalize({ kind: 'checkCall' }, s) : legalize({ kind: 'checkFold' }, s));
      default: // bet half the pot when checked to, else call
        return guard(l.canCheck && snap.hand.street > 0 ? legalize({ kind: 'raise', to: pot / 2n, allowAllIn: false }, s) : legalize({ kind: 'checkCall' }, s));
    }
  };
}

function decode(logs: readonly ViemLog[]) {
  return logs.flatMap((l) => {
    try {
      const ev = decodeEventLog({ abi: iTrustPokerAbi, data: l.data, topics: l.topics });
      return [{ name: ev.eventName as string, args: ev.args as unknown as Record<string, unknown>, block: l.blockNumber ?? 0n, tx: l.transactionHash as Hex }];
    } catch {
      return [];
    }
  });
}

describe.skipIf(!DEP)('bots on anvil: fill a public table next to a scripted human', () => {
  let engine: Engine | null = null;
  afterAll(() => {
    if (engine) engine.stopping = true;
  });

  it(`2 bots + 1 human play ${HANDS} hands; bots never start a bots-only hand; chips are conserved`, async () => {
    const net = localNetwork(DEP!);
    const jsonLog = path.join(os.tmpdir(), `trust-poker-bots-e2e-${Date.now()}.jsonl`);
    const log = new Log(jsonLog);
    // One in-process prover for the bots and the scripted human (Σ-protocols, PROTOCOL §2).
    const prover = new LocalProver();
    const args = parseArgs([
      'fill',
      '--network', 'local',
      '--deployment', DEP!,
      '--bots', 'anvil:6,anvil:7',
      '--think', '0.2-0.6',
      '--idle-leave', '8',
      '--hand-pause', '1',
      '--lobby', '1',
      '--seed', '7',
      '--top-up-below-bb', '100', // top up after every loss: exercises topUp through the session grant
      // Two endpoint URLs (the same anvil): exercises the quorum check of share inputs and the
      // broadcast of raw transactions to every endpoint, as on a test network with an RPC list.
      '--rpc', `${net.rpcUrls[0]!.replace(/\/$/, '')},${net.rpcUrls[0]!.replace(/\/$/, '')}/`,
      ...(process.env.E2E_NAMES ? ['--names', process.env.E2E_NAMES] : []),
      // E2E_POLICY=strong-exploit,medium-loose: the strategies of the two bots (default: the default strategy).
      ...(process.env.E2E_POLICY ? ['--policy', process.env.E2E_POLICY] : []),
      // E2E_RPS=3: the bots' request budget of a public testnet RPC (with ANVIL_BLOCK_TIME=1 in scripts/local-e2e.sh).
      ...(process.env.E2E_RPS ? ['--rps', process.env.E2E_RPS] : []),
    ]);
    const opts = engineOptions(args, net);
    const e = await Engine.create({ ...opts, network: { ...net, rpcUrls: (args.rpc as string).split(',') } }, prover, log);
    engine = e;
    expect(e.confirmInputs).not.toBeNull(); // quorum of the two endpoint URLs
    expect(e.broadcast).not.toBeNull();
    await e.setupNames();
    // E2E_DIAG=1: the RPC lanes' queues every 5 s (a lane that never drains is starving).
    const diag = process.env.E2E_DIAG ? setInterval(() => console.info(`[diag] waiting ${JSON.stringify(e.limiter.waiting)} requests ${e.limiter.stats.requests}`), 5000) : null;
    expect(e.bots.map((b) => b.label)).toEqual(process.env.E2E_NAMES ? ['bot_ace', 'bot_river'] : ['bot1', 'bot2']);
    const pub = e.pub;
    const bank = net.deployment.bank;

    // Gas comes from anvil's 10,000 ETH; the bots' owners mint the local TestDollar for their chips
    // (anyone may); session keys get their gas from the owners.
    const d = localDriver(net, e, prover);
    // The human prepares the next hand as the app does (PROTOCOL §6.10), so hands start from an
    // adopted preparation too (regression: bots skipped their hole shares in such a hand).
    d.prepareNext = true;
    const H = await d.player(1); // anvil account 0: the human (direct mode; never calls startHand)
    const people: Address[] = [H.id.owner.address, ...e.bots.map((b) => b.owner.address)];
    const chipsOf = (a: Address) => pub.readContract({ address: bank, abi: tokenBankAbi, functionName: 'balanceOf', args: [a] }) as Promise<bigint>;
    const bankView = (fn: 'totalLocked' | 'totalBurned') => pub.readContract({ address: bank, abi: tokenBankAbi, functionName: fn }) as Promise<bigint>;
    const fromBlock = await pub.getBlockNumber();

    const t = await d.createTable(H, {
      maxSeats: 3,
      timeouts: { keyGen: 120, shuffleRound: 180, dealHole: 120, action: 60, reveal: 120 },
      // PROTOCOL §4.1: a table admits bots only when its creator allows them; here exactly
      // the kinds of the two bots (medium and medium by default, or as E2E_POLICY makes them).
      maxMediumBots: e.bots.filter((b) => strategyKind(b.strategy) === 'medium').length,
      maxStrongBots: e.bots.filter((b) => strategyKind(b.strategy) === 'strong').length,
    });
    await d.join(H, t, 0, 1000n);
    const fill = e.fillLoop();

    // The fill daemon seats both bots (3-seat table, one human: min(3, 1 + 2) players).
    let s = await d.snapshot(t);
    for (let i = 0; i < 240 && s.table.seats.filter((x) => x.status !== SeatStatus.Empty).length < 3; i++) {
      await sleep(500);
      s = await d.snapshot(t);
    }
    expect(s.table.seats.slice(0, 3).map((x) => x.owner)).toEqual([H.id.owner.address, e.bots[0]!.owner.address, e.bots[1]!.owner.address]);
    expect(s.table.seats[1]!.operator).toBe(e.bots[0]!.session.address); // joined through the session key (grant)

    // The human plays; bots start every hand (the human never sends startHand).
    let handNo = 0n;
    const bet = humanPolicy(() => handNo);
    const ended = new Set<bigint>();
    const t0 = Date.now();
    let leaving = false;
    while (true) {
      s = await d.snapshot(t);
      const humanSeat = s.table.seats[0]!;
      if (leaving && humanSeat.status === SeatStatus.Empty) break;
      if (!leaving && ended.size >= HANDS) {
        await d.send(H, 'leaveTable', [t], d.core, 'owner');
        leaving = true;
        continue;
      }
      if (s.hand.state !== HandState.Idle) handNo = s.hand.handId;
      if (await d.protocolStep(t, [H])) continue;
      const turn = d.playerToAct(s, [H]);
      if (turn) {
        const dec = bet(s, turn.p, turn.me);
        if (dec) await d.act(H, s, dec);
        continue;
      }
      if (await d.prepareStep(t, [H])) continue;
      for (const ev of decode(await pub.getLogs({ address: d.core, fromBlock }))) {
        if (ev.name === 'HandEnded' && ev.args.tableId === t) ended.add(ev.args.handId as bigint);
      }
      if (Date.now() - t0 > 50 * 60_000) throw new Error(`stuck: ${ended.size} hands; state ${s.hand.state}; ${d.lastWaiting.join(' | ')}`);
      await sleep(250);
    }
    const leftAt = await pub.getBlockNumber();

    // Bots leave after their idle time; no hand starts without the human.
    for (let i = 0; i < 240; i++) {
      s = await d.snapshot(t);
      if (s.table.seats.every((x) => x.status === SeatStatus.Empty)) break;
      await sleep(500);
    }
    expect(s.table.seats.every((x) => x.status === SeatStatus.Empty)).toBe(true);
    e.stopping = true;
    await fill;
    await e.idle();

    // Events of the run.
    const evs = decode(await pub.getLogs({ address: d.core, fromBlock })).filter((x) => x.args.tableId === t);
    const started = evs.filter((x) => x.name === 'HandStarted');
    const endedEv = evs.filter((x) => x.name === 'HandEnded');
    expect(endedEv.length).toBeGreaterThanOrEqual(HANDS);
    expect(endedEv.every((x) => Number(x.args.outcome) === HandOutcome.Settled)).toBe(true);
    for (const h of started) expect((h.args.roster as number[]).map(Number)).toContain(0); // the human sat in every hand
    const humanLeft = evs.find((x) => x.name === 'SeatLeft' && (x.args.owner as string).toLowerCase() === H.id.owner.address.toLowerCase())!;
    expect(humanLeft).toBeDefined();
    expect(started.filter((x) => x.block > humanLeft.block)).toEqual([]); // no bots-only hand
    const sessionKeys = new Set(e.bots.map((b) => b.session.address.toLowerCase()));
    for (const h of started) {
      const tx = await pub.getTransaction({ hash: h.tx });
      expect(sessionKeys.has(tx.from.toLowerCase())).toBe(true); // a bot started it
    }
    // Some hands started from an adopted preparation (§6.10: the deck is final in startHand's tx),
    // and the bots dealt their hole shares in those too (no penalty below).
    const deckFinalTxs = new Set(evs.filter((x) => x.name === 'DeckFinal').map((x) => x.tx));
    expect(started.filter((h) => deckFinalTxs.has(h.tx)).length).toBeGreaterThan(0);
    expect(evs.filter((x) => x.name === 'OffenderPenalized')).toEqual([]);
    const topUps = evs.filter((x) => x.name === 'ToppedUp' && Number(x.args.seat) !== 0);
    expect(topUps.length).toBeGreaterThan(0); // bots that lost chips topped up between hands
    expect(evs.filter((x) => x.name === 'ActionTaken' && x.args.timedOut === true)).toEqual([]);

    // Chip conservation: free balances + locked = everything deposited less everything
    // withdrawn, and the bank holds exactly that many chips' worth of the dollar token.
    const amountOf = (logs: readonly { args: { amount?: bigint } }[]) => logs.reduce((a, l) => a + (l.args.amount ?? 0n), 0n);
    const deposited = amountOf(await pub.getContractEvents({ address: bank, abi: tokenBankAbi, eventName: 'Deposited', fromBlock: 0n }));
    const withdrawn = amountOf(await pub.getContractEvents({ address: bank, abi: tokenBankAbi, eventName: 'Withdrawn', fromBlock: 0n }));
    expect(deposited).toBeGreaterThan(0n); // the human and both bots bought their chips
    const free = (await Promise.all(people.map(chipsOf))).reduce((a, b) => a + b, 0n);
    const [locked, burned] = [await bankView('totalLocked'), await bankView('totalBurned')];
    expect(burned).toBe(0n); // no penalties in a clean session
    expect(locked).toBe(0n);
    expect(free + locked).toBe(deposited - withdrawn);
    expect(await pub.readContract({ address: net.deployment.token, abi: erc20Abi, functionName: 'balanceOf', args: [bank] })).toBe(chipsToUnits(deposited - withdrawn, net.profile.money.decimals));

    // Report: actions by seat, gas per bot and hand.
    const actions = evs.filter((x) => x.name === 'ActionTaken');
    const bySeat: Record<string, Record<string, number>> = {};
    for (const a of actions) {
      const who = Number(a.args.seat) === 0 ? 'human' : e.bots[Number(a.args.seat) - 1]!.label;
      const k = ['fold', 'check', 'call', 'raise'][Number(a.args.action)]!;
      (bySeat[who] ??= {})[k] = ((bySeat[who] ??= {})[k] ?? 0) + 1;
    }
    const txs = fs
      .readFileSync(jsonLog, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { kind: string; bot?: string; hand?: string | null; gasUsed?: string; fn?: string; provingMs?: number; sendMs?: number })
      .filter((x) => x.kind === 'tx');
    const perBotHand: Record<string, { hands: number; txs: number; gas: bigint }> = {};
    for (const x of txs.filter((x) => x.hand)) {
      const o = (perBotHand[x.bot!] ??= { hands: 0, txs: 0, gas: 0n });
      o.txs++;
      o.gas += BigInt(x.gasUsed!);
    }
    for (const b of e.bots) if (perBotHand[b.label]) perBotHand[b.label]!.hands = new Set(txs.filter((x) => x.bot === b.label && x.hand).map((x) => x.hand)).size;
    const report = {
      hands: endedEv.length,
      wallClockS: Math.round((Date.now() - t0) / 1000),
      actionsBySeat: bySeat,
      perBot: Object.fromEntries(Object.entries(perBotHand).map(([k, v]) => [k, { hands: v.hands, txs: v.txs, gasPerHand: (v.gas / BigInt(Math.max(1, v.hands))).toString() }])),
      startHandSenders: 'bot session keys only',
      chips: { deposited: deposited.toString(), withdrawn: withdrawn.toString(), free: free.toString(), locked: locked.toString(), burned: burned.toString() },
      rpcRequests: e.limiter.stats.requests,
      rpcByMethod: e.limiter.stats.byMethod,
      prover: 'LocalProver (in process; bots and the human)',
      proverJobs: prover.history.length,
      avgJobMs: Object.fromEntries(
        [...new Set(prover.history.map((r) => r.job))].map((j) => {
          const rs = prover.history.filter((r) => r.job === j);
          return [j, Math.round(rs.reduce((a, r) => a + r.totalMs, 0) / rs.length)];
        }),
      ),
      humanLeftBlock: leftAt.toString(),
      botTopUps: topUps.length,
      raiseByBots: actions.some((a) => Number(a.args.seat) !== 0 && Number(a.args.action) === Action.RaiseTo),
    };
    console.info(`[e2e] report ${JSON.stringify(report, null, 2)}`);
    if (process.env.E2E_OUT) {
      fs.mkdirSync(path.dirname(process.env.E2E_OUT), { recursive: true });
      fs.writeFileSync(process.env.E2E_OUT, `${JSON.stringify(report, null, 2)}\n`);
    }
    log.close();
    if (diag) clearInterval(diag);
    console.info(`[e2e] json log ${jsonLog}`);
  });

  it('private table: a bot joins with the invite link; a replaced link is refused before any transaction', async () => {
    const net = localNetwork(DEP!);
    const log = new Log();
    const prover = new LocalProver();
    const args = parseArgs(['join', '--network', 'local', '--deployment', DEP!, '--bots', 'anvil:8,anvil:9', '--think', '0.2-0.4', '--idle-leave', '5', '--hand-pause', '1', '--no-names']);
    const e = await Engine.create(engineOptions(args, net), prover, log);
    engine = e;
    const d = localDriver(net, e, prover);
    const H = await d.player(2); // anvil account 1: host and human
    const key = generatePrivateKey();
    const t = await d.createTable(H, { maxSeats: 3, inviteSigner: privateKeyToAccount(key).address, maxMediumBots: 1 });
    // The host needs an invite too (PROTOCOL §4.3).
    const hostNeed = 1000n + (await d.snapshot(t)).table.params.bond - (await d.chips(H.id.owner.address));
    if (hostNeed > 0n) await d.deposit(H, hostNeed);
    const seatKey = seatKeyPair(e.crypto, H.master, { chainId: e.chainId, core: e.core, tableId: t, seat: 0, owner: H.id.owner.address });
    const hostJoin = await buildJoinCall(
      { crypto: e.crypto, prover },
      { tableId: t, seat: 0, buyIn: 1000n, seatKey, table: { chainId: e.chainId, core: e.core, owner: H.id.owner.address }, inviteSig: await signInvite(key, e.chainId, e.core, t, H.id.owner.address) },
    );
    await d.send(H, hostJoin.functionName, hostJoin.args);

    // The fill plan never picks a private table; the link does.
    const link = parseInviteLink(`https://example.invalid/beta/#/join/${t}/${key}`)!;
    expect(link.tableId).toBe(t);
    const seat = await e.join(e.bots[0]!, t, { invite: link });
    expect(seat).toBe(1);
    let s = await d.snapshot(t);
    expect(s.table.seats[1]!.owner).toBe(e.bots[0]!.owner.address);
    expect(s.table.seats[1]!.botKind).toBe(1); // declared a medium bot (PROTOCOL §4.2)
    // The table admits one medium bot: a second one is refused before any transaction.
    await expect(e.join(e.bots[1]!, t, { invite: link })).rejects.toThrow(/admits no more medium bots/);

    // One hand: the bot starts it (the human is ready), both play it out.
    const ended = async () => decode(await e.pub.getLogs({ address: d.core, fromBlock: 0n })).some((x) => x.name === 'HandEnded' && x.args.tableId === t);
    const tEnd = Date.now() + 10 * 60_000;
    while (!(await ended())) {
      if (Date.now() > tEnd) throw new Error(`hand did not end: ${d.lastWaiting.join(' | ')}`);
      s = await d.snapshot(t);
      if (await d.protocolStep(t, [H])) continue;
      const turn = d.playerToAct(s, [H]);
      if (turn) await d.act(H, s, legalize({ kind: 'checkCall' }, betStateOf(s.hand, s.table, turn.me)));
      else await sleep(250);
    }

    // The host replaces the link: the old one is refused before any transaction of the bot.
    await d.send(H, 'setInviteSigner', [t, privateKeyToAccount(generatePrivateKey()).address]);
    const nonce = await e.pub.getTransactionCount({ address: e.bots[1]!.session.address });
    await expect(e.join(e.bots[1]!, t, { invite: link })).rejects.toThrow(/no longer works/);
    expect(await e.pub.getTransactionCount({ address: e.bots[1]!.session.address })).toBe(nonce);

    // The host leaves; the bot leaves after its idle time.
    for (let i = 0; i < 600; i++) {
      s = await d.snapshot(t);
      if (s.table.seats[0]!.status === SeatStatus.Empty) break;
      if (!s.table.seats[0]!.leaveRequested) await d.send(H, 'leaveTable', [t], d.core, 'owner');
      if (await d.protocolStep(t, [H])) continue;
      const turn = d.playerToAct(s, [H]);
      if (turn) await d.act(H, s, legalize({ kind: 'checkFold' }, betStateOf(s.hand, s.table, turn.me)));
      await sleep(250);
    }
    await e.idle();
    s = await d.snapshot(t);
    expect(s.table.seats.every((x) => x.status === SeatStatus.Empty)).toBe(true);
  });

  it('a bot low on gas leaves at the end of its hand; the person and the other bot play on (join, no fill loop)', async () => {
    const net = localNetwork(DEP!);
    const log = new Log();
    const prover = new LocalProver();
    const args = parseArgs(['join', '--network', 'local', '--deployment', DEP!, '--bots', 'anvil:4,anvil:5', '--think', '0.2-0.4', '--idle-leave', '5', '--hand-pause', '1', '--no-names']);
    const e = await Engine.create(engineOptions(args, net), prover, log);
    engine = e;
    const d = localDriver(net, e, prover);
    const H = await d.player(3); // anvil account 2: the person
    const pub = e.pub;
    const fromBlock = await pub.getBlockNumber();
    const t = await d.createTable(H, {
      maxSeats: 3,
      timeouts: { keyGen: 120, shuffleRound: 180, dealHole: 120, action: 60, reveal: 120 },
      maxMediumBots: e.bots.filter((b) => strategyKind(b.strategy) === 'medium').length,
      maxStrongBots: e.bots.filter((b) => strategyKind(b.strategy) === 'strong').length,
    });
    await d.join(H, t, 0, 1000n);
    for (const b of e.bots) await e.join(b, t);
    const [stays, low] = [e.bots[0]!, e.bots[1]!];
    const seated = await d.snapshot(t);
    const [staySeat, lowSeat] = [mySeat(seated.table, stays.owner.address)!, mySeat(seated.table, low.owner.address)!];
    expect([staySeat, lowSeat].every((x) => x > 0)).toBe(true);

    const events = async () => decode(await pub.getLogs({ address: d.core, fromBlock })).filter((x) => x.args.tableId === t);
    const left = (evs: Awaited<ReturnType<typeof events>>) => evs.find((x) => x.name === 'SeatLeft' && (x.args.owner as string).toLowerCase() === low.owner.address.toLowerCase());
    let handNo = 0n;
    const bet = humanPolicy(() => handNo);
    /** The person plays until `done` holds for the table's events. */
    const playUntil = async (done: (evs: Awaited<ReturnType<typeof events>>) => boolean, what: string) => {
      const tEnd = Date.now() + 20 * 60_000;
      while (!done(await events())) {
        if (Date.now() > tEnd) throw new Error(`${what}: ${d.lastWaiting.join(' | ')}`);
        const s = await d.snapshot(t);
        if (s.hand.state !== HandState.Idle) handNo = s.hand.handId;
        if (await d.protocolStep(t, [H])) continue;
        const turn = d.playerToAct(s, [H]);
        if (turn) {
          const dec = bet(s, turn.p, turn.me);
          if (dec) await d.act(H, s, dec);
          continue;
        }
        await sleep(250);
      }
    };
    const handsEnded = (evs: Awaited<ReturnType<typeof events>>) => evs.filter((x) => x.name === 'HandEnded').length;
    await playUntil((evs) => handsEnded(evs) >= 1, 'first hand');

    // As a bot runs dry: the owner down to its reserve (no refill left), the session key just
    // under its refill level, so owner + session is just under the minimum; enough to finish the
    // hand and send leaveTable. The next gas check (at most a minute) marks the bot.
    const g = await e.gasBudgets();
    const setBalance = (a: Address, v: bigint) => pub.request({ method: 'anvil_setBalance', params: [a, toHex(v)] } as never);
    await setBalance(low.owner.address, g.ownerReserve);
    await setBalance(low.session.address, g.sessionMin - 1n);
    await playUntil((evs) => !!left(evs), 'the bot low on gas did not leave');
    const leftAt = left(await events())!.block;
    expect(low.lowGas).toBe(true);
    // Play goes on with the person and the other bot: a hand started after the bot left ends.
    await playUntil((evs) => {
      const started = new Set(evs.filter((x) => x.name === 'HandStarted' && x.block > leftAt).map((x) => x.args.handId as bigint));
      return evs.some((x) => x.name === 'HandEnded' && started.has(x.args.handId as bigint));
    }, 'no hand after the bot left');

    let s = await d.snapshot(t);
    expect(mySeat(s.table, stays.owner.address)).toBe(staySeat);
    const evs = await events();
    const after = evs.filter((x) => x.name === 'HandStarted' && x.block > leftAt);
    expect(after.length).toBeGreaterThan(0);
    for (const h of after) expect((h.args.roster as number[]).map(Number).sort((a, b) => a - b)).toEqual([0, staySeat]);
    expect(evs.filter((x) => x.name === 'HandEnded').every((x) => Number(x.args.outcome) === HandOutcome.Settled)).toBe(true);
    expect(evs.filter((x) => x.name === 'OffenderPenalized')).toEqual([]);
    expect(evs.filter((x) => x.name === 'ActionTaken' && x.args.timedOut === true)).toEqual([]);

    // The person leaves; the other bot leaves after its idle time.
    for (let i = 0; i < 600; i++) {
      s = await d.snapshot(t);
      if (s.table.seats[0]!.status === SeatStatus.Empty) break;
      if (!s.table.seats[0]!.leaveRequested) await d.send(H, 'leaveTable', [t], d.core, 'owner');
      if (await d.protocolStep(t, [H])) continue;
      const turn = d.playerToAct(s, [H]);
      if (turn) await d.act(H, s, legalize({ kind: 'checkFold' }, betStateOf(s.hand, s.table, turn.me)));
      await sleep(250);
    }
    await e.idle();
    s = await d.snapshot(t);
    expect(s.table.seats.every((x) => x.status === SeatStatus.Empty)).toBe(true);
  });
});
