// SPDX-License-Identifier: MIT OR Apache-2.0
// LIVE smoke on a test network of networks/ (LIVE_NETWORK, default the beta network;
// scripts/live-smoke.sh only: real testnet transactions from the keys of your env files). A
// scripted human (core's LiveDriver: real deadlines, RPC failover, stale-read handling) with
// <id>.env PLAYER2 creates a public heads-up table and sits down; the fill daemon runs as a
// separate process through the real CLI with the bot roster (<id>:PLAYER1 + <id>-lobby:PLAYER1..3 if
// that file exists) and fills that table; 3 hands are played (the bot starts them); the human
// leaves; the bot leaves after its idle time; the daemon is stopped with SIGTERM. Reports gas and
// fees (in the gas token) per bot and hand, proving and send latency, from the daemon's JSON log.
// Keys come from the env files only (config.ts), never from the command line, never logged.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { formatUnits, parseUnits, type Hex } from 'viem';
import { HandOutcome, HandState, LocalProver, SeatStatus, getCrypto, pagedContractEvents, type Snapshot } from '@trust-poker/core';
import type { BetPolicy } from '@trust-poker/core/node';
// Not exported by the core package (only `src/live` uses them); see the bots README.
import { LiveDriver } from '../../../client/core/src/live/live-driver';
import { RpcMeter } from '../../../client/core/src/live/rpc-meter';
import { BOTS_ROOT, betaNetworkId, defaultRoster, loadOwnerKey, rpcLabel, testnetNetwork } from '../config';
import { betStateOf, legalActions, legalize } from '../policy/legal';
import { RateLimiter } from '../rpc';

const LIVE = process.env.LIVE_RUN === '1';
const NETWORK = process.env.LIVE_NETWORK ?? betaNetworkId();
const HANDS = Number(process.env.LIVE_HANDS ?? 3);
// The human plays PLAYER2 of <id>.env, so the bots are everyone else of the default roster.
const BOTS = process.env.LIVE_BOTS ?? defaultRoster(NETWORK).filter((x) => x !== `${NETWORK}:PLAYER2`).join(',');
const HUMAN = `${NETWORK}:PLAYER2`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function humanPolicy(hand: () => number): BetPolicy {
  return (snap: Snapshot, _p, me) => {
    const s = betStateOf(snap.hand, snap.table, me);
    const l = legalActions(s);
    switch (hand() % 3) {
      case 0:
        return legalize({ kind: 'checkCall' }, s);
      case 1:
        return snap.hand.street === 0 ? legalize({ kind: 'raise', to: l.minRaiseTo + snap.table.params.bigBlind, allowAllIn: false }, s) : legalize({ kind: 'checkCall' }, s);
      default:
        return l.canCheck && snap.hand.street > 0 ? legalize({ kind: 'raise', to: snap.hand.pot / 2n, allowAllIn: false }, s) : legalize({ kind: 'checkCall' }, s);
    }
  };
}

describe.skipIf(!LIVE)(`LIVE ${NETWORK}: fill daemon + scripted human, heads-up`, () => {
  let daemon: ChildProcess | null = null;
  afterAll(async () => {
    if (daemon && daemon.exitCode === null) {
      daemon.kill('SIGTERM');
      for (let i = 0; i < 600 && daemon.exitCode === null; i++) await sleep(1000);
    }
  });

  it(`${HANDS} hands with a bot, then everyone leaves`, async () => {
    const net = testnetNetwork(NETWORK);
    const gasDecimals = net.profile.nativeCurrency.decimals;
    const runDir = path.join(BOTS_ROOT, '.run');
    fs.mkdirSync(runDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const daemonJson = path.join(runDir, `live-smoke-${stamp}.jsonl`);
    const daemonLog = path.join(runDir, `live-smoke-${stamp}.log`);
    const reportFile = process.env.LIVE_OUT ?? path.join(runDir, `live-smoke-${stamp}.json`);

    // The human's process: its own limiter (the daemon has its own; both share the endpoints' per-IP limit).
    const limiter = new RateLimiter(Number(process.env.LIVE_HUMAN_RPS ?? 2));
    const unlimit = limiter.installGlobal();
    const meter = new RpcMeter(new Map(net.rpcUrls.map((u) => [u, rpcLabel(u)])));
    meter.install();
    const prover = new LocalProver();
    const crypto = await getCrypto();
    const dep = net.deployment;
    const d = new LiveDriver(
      {
        status: 'deployed',
        chainId: dep.chainId,
        rpcUrl: net.rpcUrls[0]!,
        core: dep.core,
        bank: dep.bank,
        token: dep.token,
        network: JSON.parse(fs.readFileSync(path.join(BOTS_ROOT, '..', 'networks', `${NETWORK}.json`), 'utf8')),
        deployBlock: Number(dep.startBlock),
      },
      net.rpcUrls,
      crypto,
      prover,
      meter,
    );
    const pub = d.clients.publicClient;
    expect(await pub.getChainId()).toBe(net.profile.chainId);
    const humanKey = loadOwnerKey(HUMAN, NETWORK).key;
    const H = await d.livePlayer('human (PLAYER2)', humanKey);
    const native0 = await pub.getBalance({ address: H.id.owner.address });

    // 1. The human's public heads-up table.
    d.section = 'table';
    const tableBlock = await pub.getBlockNumber();
    const t = await d.createTable(H, {
      maxSeats: 2,
      smallBlind: 5n,
      bigBlind: 10n,
      minBuyIn: 100n,
      maxBuyIn: 2000n,
      timeouts: { keyGen: 120, shuffleRound: 180, dealHole: 120, action: 90, reveal: 120 },
      maxMediumBots: 1, // PROTOCOL §4.1: bots sit only where the creator allows them
    });
    console.info(`[smoke] table ${t}`);
    await d.join(H, t, 0, 1000n);

    // 2. The fill daemon through the real CLI, limited to this table (other public tables untouched).
    const out = fs.openSync(daemonLog, 'a');
    const args = ['cli.mjs', 'fill', '--network', NETWORK, '--bots', BOTS, '--tables', t.toString(), '--idle-leave', process.env.LIVE_IDLE_LEAVE ?? '30', '--rps', process.env.LIVE_DAEMON_RPS ?? '3', '--json-log', daemonJson];
    daemon = spawn(process.execPath, args, { cwd: BOTS_ROOT, stdio: ['ignore', out, out] });
    const tDaemon = Date.now();
    console.info(`[smoke] daemon pid ${daemon.pid}: node bots/${args.join(' ')}`);

    let s = await d.snapshot(t);
    while (s.table.seats[1]!.status === SeatStatus.Empty) {
      if (daemon.exitCode !== null) throw new Error(`daemon exited (${daemon.exitCode}); see ${daemonLog}`);
      if (Date.now() - tDaemon > 5 * 60_000) throw new Error('no bot joined within 5 minutes');
      await sleep(2000);
      s = await d.snapshot(t);
    }
    const botOwner = s.table.seats[1]!.owner;
    const joinedAfterMs = Date.now() - tDaemon;
    console.info(`[smoke] bot ${botOwner} joined after ${(joinedAfterMs / 1000).toFixed(1)} s`);

    // 3. Play: the human never calls startHand; the bot starts each hand.
    let handNo = 0;
    const bet = humanPolicy(() => handNo);
    const hands: { handId: string; startedBy: string; wallMs: number; outcome: number | null }[] = [];
    const seenStart = new Map<string, number>();
    let leaving = false;
    const t0 = Date.now();
    d.section = 'hands';
    while (true) {
      s = await d.snapshot(t);
      if (leaving && s.table.seats[0]!.status === SeatStatus.Empty) break;
      if (Date.now() - t0 > 40 * 60_000) throw new Error(`stuck in state ${s.hand.state}: ${d.lastWaiting.join(' | ')}`);
      if (s.hand.state !== HandState.Idle && !seenStart.has(s.hand.handId.toString())) {
        seenStart.set(s.hand.handId.toString(), Date.now());
        handNo = seenStart.size - 1;
      }
      if (!leaving && hands.length >= HANDS && s.hand.state === HandState.Idle) {
        d.section = 'leave';
        await d.send(H, 'leaveTable', [t], d.core, 'owner');
        leaving = true;
        continue;
      }
      const step = await d.protocolStep(t, [H]);
      if (step) continue;
      const turn = d.playerToAct(s, [H]);
      if (turn) {
        const dec = bet(s, turn.p, turn.me);
        if (dec) await d.act(H, s, dec);
        continue;
      }
      // Hands that ended since the last pass (HandStarted / HandEnded logs of this table).
      if (s.hand.state === HandState.Idle && seenStart.size > hands.length) {
        const ev = async (eventName: string) =>
          (await pagedContractEvents(pub, { address: d.core, eventName, fromBlock: tableBlock })).map((l) => l as unknown as { args: Record<string, unknown>; transactionHash: Hex; blockNumber: bigint }).filter((l) => l.args.tableId === t);
        const [st, en] = [await ev('HandStarted'), await ev('HandEnded')];
        for (const e of en) {
          const id = String(e.args.handId);
          if (hands.some((h) => h.handId === id)) continue;
          const start = st.find((x) => String(x.args.handId) === id);
          const from = start ? (await pub.getTransaction({ hash: start.transactionHash })).from : '?';
          hands.push({ handId: id, startedBy: from, wallMs: Date.now() - (seenStart.get(id) ?? Date.now()), outcome: Number(e.args.outcome) });
          console.info(`[smoke] hand ${id} ended (outcome ${e.args.outcome}); started by ${from}`);
        }
      }
      await sleep(1500);
    }

    // 4. The bot leaves after its idle time; then the daemon is stopped (SIGTERM).
    const tLeft = Date.now();
    while (true) {
      s = await d.snapshot(t);
      if (s.table.seats.every((x) => x.status === SeatStatus.Empty)) break;
      if (Date.now() - tLeft > 10 * 60_000) throw new Error('the bot did not leave');
      await sleep(3000);
    }
    const botLeftAfterMs = Date.now() - tLeft;
    daemon.kill('SIGTERM');
    for (let i = 0; i < 600 && daemon.exitCode === null; i++) await sleep(1000);
    expect(daemon.exitCode).toBe(0);
    meter.uninstall();
    unlimit();

    // 5. Checks and report.
    const started = (await pagedContractEvents(pub, { address: d.core, eventName: 'HandStarted', fromBlock: tableBlock })).map((l) => l as unknown as { args: Record<string, unknown>; blockNumber: bigint }).filter((l) => l.args.tableId === t);
    const left = (await pagedContractEvents(pub, { address: d.core, eventName: 'SeatLeft', fromBlock: tableBlock })).map((l) => l as unknown as { args: Record<string, unknown>; blockNumber: bigint }).filter((l) => l.args.tableId === t);
    expect(hands.length).toBeGreaterThanOrEqual(HANDS);
    expect(hands.every((h) => h.outcome === HandOutcome.Settled)).toBe(true);
    expect(hands.every((h) => h.startedBy.toLowerCase() !== H.id.owner.address.toLowerCase())).toBe(true);
    const humanLeft = left.find((e) => String(e.args.owner).toLowerCase() === H.id.owner.address.toLowerCase());
    expect(humanLeft).toBeDefined();
    expect(started.filter((e) => e.blockNumber > humanLeft!.blockNumber)).toEqual([]); // no bots-only hand

    const lines = fs.readFileSync(daemonJson, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, string | number | null>);
    const txs = lines.filter((x) => x.kind === 'tx');
    const acc: Record<string, { txs: number; gas: bigint; fee: bigint; provingMs: number; sendMs: number }> = {};
    for (const x of txs) {
      const k = `${x.bot} ${x.hand ? `hand ${x.hand}` : x.table ? 'seat (join/leave/upkeep)' : 'setup (names, gas, chips)'}`;
      const o = (acc[k] ??= { txs: 0, gas: 0n, fee: 0n, provingMs: 0, sendMs: 0 });
      o.txs++;
      o.gas += BigInt(String(x.gasUsed));
      o.fee += BigInt(String(x.feeWei ?? '0'));
      o.provingMs += Number(x.provingMs);
      o.sendMs += Number(x.sendMs);
    }
    const perBotHand = Object.fromEntries(Object.entries(acc).map(([k, v]) => [k, { txs: v.txs, gas: v.gas.toString(), fee: formatUnits(v.fee, gasDecimals), provingMs: v.provingMs, sendMs: v.sendMs }]));
    const handTx = txs.filter((x) => x.hand);
    const sendMs = handTx.map((x) => Number(x.sendMs)).sort((a, b) => a - b);
    const humanHandTx = d.txs.filter((x) => x.section === 'hands');
    // The human's gas-token spend is its fees (its chips came from the dollar token: TokenBank).
    const humanFees = d.txs.reduce((a, x) => a + parseUnits(x.fee, gasDecimals), 0n);
    const humanSpent = native0 - (await pub.getBalance({ address: H.id.owner.address }));
    const report = {
      kind: 'trust-poker bots live smoke',
      network: net.profile.name,
      feeToken: net.profile.nativeCurrency.symbol,
      started: new Date(tDaemon).toISOString(),
      tableId: t.toString(),
      botRoster: BOTS,
      humanIdentity: HUMAN,
      prover: 'LocalProver (in process, human and daemon)',
      botJoinedAfterS: Math.round(joinedAfterMs / 100) / 10,
      botLeftAfterHumanS: Math.round(botLeftAfterMs / 100) / 10,
      hands,
      perBotHand,
      botHandTxLatency: { count: sendMs.length, medianSendMs: sendMs[Math.floor(sendMs.length / 2)] ?? null, maxSendMs: sendMs.at(-1) ?? null },
      human: {
        txs: humanHandTx.length,
        gas: humanHandTx.reduce((a, x) => a + BigInt(x.gasUsed), 0n).toString(),
        fee: formatUnits(humanFees, gasDecimals),
        gasSpentBeyondRecordedFees: formatUnits(humanSpent - humanFees, gasDecimals),
        inclusionMs: humanHandTx.map((x) => x.inclusionMs).filter((x): x is number => x !== null),
      },
      rpc: { humanRequests: meter.stats.requests, humanRateLimited: limiter.stats.rateLimited, rpcErrors: meter.stats.rpcErrors.length, httpErrors: meter.stats.httpErrors.map((e) => `${e.code} ${e.method}`) },
      daemonEvents: lines.filter((x) => x.kind === 'event' || x.kind === 'warn').map((x) => `${x.at} ${x.kind === 'warn' ? 'WARN ' : ''}${x.who ?? ''} ${x.table ? `t#${x.table} ` : ''}${x.hand ? `h#${x.hand} ` : ''}${x.msg}`),
      daemonLog,
      daemonJson,
    };
    fs.writeFileSync(reportFile, `${JSON.stringify(report, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
    console.info(`[smoke] report: ${reportFile}`);
    console.info(JSON.stringify({ hands: report.hands, perBotHand, botHandTxLatency: report.botHandTxLatency, human: { ...report.human, inclusionMs: undefined } }, null, 2));
  });
});

