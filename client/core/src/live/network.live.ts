// SPDX-License-Identifier: MIT OR Apache-2.0
// Live heads-up hands on a network of networks/ (LIVE_NETWORK, default the beta network of
// networks/index.json) against its committed deployment (contracts/deployments/<id>.json), with real
// proofs computed in this process (LocalProver).
//   0. checks: chain id, core code, bank binding and token, key ↔ address
//   1. funding: each owner needs gas (the profile's owner reserve + one session budget, in the gas
//      token; DEPLOYER tops it up, LIVE_FUND_GAS overrides the amount, 0 skips) and the dollars for
//      the chips it lacks for the run (DEPLOYER transfers them; LIVE_FUND_MONEY=0 skips; on a local
//      rehearsal with a TestDollar, LIVE_MINT=1, the owners mint them); join() deposits exactly the
//      missing chips (permit when the token supports it)
//   2. hand A: a new heads-up table; owners sign every transaction; check/call to showdown;
//      then hand A2 (PROTOCOL §6.10): both prepare the next hand's keys and shuffle, startHand
//      adopts the preparation and the hand starts with the deal
//   3. hand B: CLIENT §3.2 session keys (MasterKey → session key k = 0 → SessionGrant tableId = 0 →
//      gas transfer by the profile's session budget → join through the session key); the first
//      actor folds preflop (the fold carries release shares for the five community cards)
//   4. both leave (chips return to the owners); session gas is swept back to the owners
// Writes a JSON log (LIVE_LOG). Keys come from the process environment only (scripts/live.sh
// sources ~/.config/trust-poker/<id>.env) and are never logged.
// Chips stay in the owners' bank balances and are reused by the next run. On a network with real money
// (LIVE_REAL_MONEY=1) the dollars are real: both players are ours, so the run costs only the fees.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { erc20Abi, formatUnits, getAddress, parseUnits, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { iTrustPokerAbi } from '../chain/abi/ITrustPoker';
import { tokenBankAbi } from '../chain/abi/TokenBank';
import { testDollarAbi } from '../chain/abi/TestDollar';
import { chipsToUnits } from '../chain/money';
import { ownerGasReserve, policyFees, registerNetwork, sessionGasBudget } from '../chain/network';
import { sendContractTx } from '../chain/tx';
import { walletFor } from '../chain/clients';
import type { Snapshot } from '../chain/source';
import { Action, HandOutcome, HandState, SeatStatus, Street } from '../chain/types';
import { passive, type BetPolicy, type DecodedEvent } from '../e2e/driver';
import { cardText, communityIndices } from '../protocol/cards';
import { getCrypto } from '../protocol/crypto';
import { LocalProver } from '../prover/local';
import { REPO_ROOT } from '../test/fixtures';
import { repoNetwork } from '../test/networks';
import { defaultGrant, gasFundingProposal, localOwner, masterSecretFrom, sessionKey, signGrant } from '../wallet/session';
import { LiveDriver, type TxRecord } from './live-driver';
import { RpcMeter } from './rpc-meter';

const LIVE = process.env.LIVE_RUN === '1';
const NETWORK_ID = process.env.LIVE_NETWORK ?? JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'networks/index.json'), 'utf8')).beta;

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} missing (scripts/live.sh loads it from ~/.config/trust-poker/${NETWORK_ID}.env)`);
  return v;
}
/** A private key from the environment; the value is never printed. */
function envKey(name: string): Hex {
  const v = env(name);
  const h = v.startsWith('0x') ? v : `0x${v}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(h)) throw new Error(`${name} is malformed`);
  return h as Hex;
}

const sum = (xs: readonly TxRecord[], f: (x: TxRecord) => bigint) => xs.reduce((a, x) => a + f(x), 0n);
const tally = (keys: readonly string[]) => keys.reduce<Record<string, number>>((o, k) => ((o[k] = (o[k] ?? 0) + 1), o), {});
describe.skipIf(!LIVE)(`live: heads-up hands on ${NETWORK_ID}`, () => {
  const profile = repoNetwork(NETWORK_ID);
  if (!profile.testnet && process.env.LIVE_REAL_MONEY !== '1') throw new Error(`${NETWORK_ID} is a network with real money: set LIVE_REAL_MONEY=1 to play there`);
  const CHAIN_ID = profile.chainId;
  const gasDecimals = profile.nativeCurrency.decimals;
  const gasUnits = (wei: bigint) => formatUnits(wei, gasDecimals);
  const feeWei = (x: TxRecord) => parseUnits(x.fee, gasDecimals);
  const meterEndpoints = new Map<string, string>();
  const rpcUrls: string[] = [];
  // LIVE_RPC_URLS (comma-separated) replaces the list (a local rehearsal); otherwise RPC_URL from the
  // env file first, then the profile's public endpoints (failover in this order).
  const only = process.env.LIVE_RPC_URLS?.split(',').filter(Boolean);
  for (const [i, u] of (only ?? [process.env.RPC_URL, ...profile.rpcUrls]).entries()) {
    if (!u || rpcUrls.includes(u)) continue;
    rpcUrls.push(u);
    // An env URL may carry an API key: only the public list is reported by host.
    meterEndpoints.set(u, profile.rpcUrls.includes(u) ? new URL(u).host : only ? `LIVE_RPC_URLS[${i}]` : 'RPC_URL (env)');
  }
  const meter = new RpcMeter(meterEndpoints);
  afterAll(async () => {
    meter.uninstall();
  });

  it('funding, hand A direct to showdown, hand B with session keys and a preflop fold, leave', async () => {
    const started = new Date();
    const deploymentPath = process.env.LIVE_DEPLOYMENT ?? path.join(REPO_ROOT, `contracts/deployments/${NETWORK_ID}.json`);
    const dep = JSON.parse(fs.readFileSync(deploymentPath, 'utf8')) as {
      chainId: number;
      rpcUrl: string;
      explorer: string;
      core: Address;
      bank: Address;
      token: Address;
      startBlock: number;
    };
    if (dep.chainId !== CHAIN_ID) throw new Error(`${deploymentPath}: chain ${dep.chainId}, expected ${CHAIN_ID}`);
    // The deployment's token is authoritative (the bank is bound to it).
    const network = registerNetwork({ ...profile, rpcUrls, money: { ...profile.money, token: getAddress(dep.token) } });
    const money = network.money;
    const dollars = (units: bigint) => `${formatUnits(units, money.decimals)} ${money.symbol}`;
    const explorer = dep.explorer.replace(/\/$/, '');
    const link = (h: string) => `${explorer}/tx/${h}`;

    // Σ proofs and Bayer–Groth rounds in this process (nothing to download).
    const prover = new LocalProver();
    const tLoad = performance.now();
    await prover.run({ kind: 'warmup' });
    const preloadMs = Math.round(performance.now() - tLoad);

    meter.install();
    const crypto = await getCrypto();
    const d = new LiveDriver(
      { status: 'deployed', chainId: dep.chainId, rpcUrl: dep.rpcUrl, core: dep.core, bank: dep.bank, token: dep.token, network: { ...network, fees: { minMaxFeePerGas: String(network.fees.minMaxFeePerGas), priorityFee: String(network.fees.priorityFee) }, gasBudget: { sessionTarget: gasUnits(network.gasBudget.sessionTarget), sessionMin: gasUnits(network.gasBudget.sessionMin), ownerReserve: gasUnits(network.gasBudget.ownerReserve) } }, deployBlock: dep.startBlock },
      rpcUrls,
      crypto,
      prover,
      meter,
    );
    const pub = d.clients.publicClient;
    if (process.env.LIVE_MINT === '1') d.mintDollars = true;
    const out = process.env.LIVE_LOG ?? path.join(os.tmpdir(), `trust-poker-live-${NETWORK_ID}-${started.toISOString().replace(/[:.]/g, '-')}.json`);
    const write = (report: unknown) => {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, `${JSON.stringify(report, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
      console.info(`[live] report: ${out}`);
    };
    // Leaves every seat of PLAYER1/PLAYER2 at table `t` (owner tx; at hand end if a hand runs) and
    // sweeps their session keys (k = 0) back to the owners. Used after a failure and by
    // LIVE_CLEANUP_TABLE, so no chips or gas stay behind.
    const cleanup = async (t: bigint) => {
      d.section = 'cleanup';
      const snap = await d.snapshot(t);
      for (const name of ['PLAYER1', 'PLAYER2'] as const) {
        const key = envKey(`${name}_PRIVATE_KEY`);
        const owner = privateKeyToAccount(key);
        const P = await d.livePlayer(name, key);
        if (snap.table.seats.some((x) => x.status !== SeatStatus.Empty && x.owner.toLowerCase() === owner.address.toLowerCase())) {
          await d.send(P, 'leaveTable', [t], d.core, 'owner');
        }
        const S = await masterSecretFrom(localOwner(owner), d.chainId, d.core);
        const sk = sessionKey(S, { chainId: d.chainId, core: d.core, owner: owner.address });
        await d.sweep(`${name} (session)`, privateKeyToAccount(sk.privateKey), owner.address);
      }
    };
    let tableId: bigint | null = null;
    if (process.env.LIVE_CLEANUP_TABLE) {
      expect(await pub.getChainId()).toBe(CHAIN_ID);
      await cleanup(BigInt(process.env.LIVE_CLEANUP_TABLE));
      write({ kind: 'trust-poker live cleanup', tableId: process.env.LIVE_CLEANUP_TABLE, txs: d.txs.map((x) => ({ ...x, explorer: link(x.hash) })), failedAttempts: d.failed });
      return;
    }
    try {
      // 0. Checks before any transaction.
      expect(await pub.getChainId()).toBe(CHAIN_ID);
      expect((await pub.getCode({ address: dep.core }))?.length ?? 0).toBeGreaterThan(2);
      expect(getAddress((await pub.readContract({ address: dep.bank, abi: tokenBankAbi, functionName: 'core' })) as Address)).toBe(getAddress(dep.core));
      expect(getAddress((await pub.readContract({ address: dep.bank, abi: tokenBankAbi, functionName: 'token' })) as Address)).toBe(money.token);
      const deployer = privateKeyToAccount(envKey('DEPLOYER_PRIVATE_KEY'));
      const owner1 = privateKeyToAccount(envKey('PLAYER1_PRIVATE_KEY'));
      const owner2 = privateKeyToAccount(envKey('PLAYER2_PRIVATE_KEY'));
      expect(deployer.address).toBe(getAddress(env('DEPLOYER_ADDRESS')));
      expect(owner1.address).toBe(getAddress(env('PLAYER1_ADDRESS')));
      expect(owner2.address).toBe(getAddress(env('PLAYER2_ADDRESS')));

      const native = (a: Address) => pub.getBalance({ address: a });
      const tokens = (a: Address) => pub.readContract({ address: money.token, abi: erc20Abi, functionName: 'balanceOf', args: [a] });
      const chips = (a: Address) => pub.readContract({ address: dep.bank, abi: tokenBankAbi, functionName: 'balanceOf', args: [a] }) as Promise<bigint>;
      const balances = async (extra: Record<string, Address> = {}) => {
        const who: Record<string, Address> = { deployer: deployer.address, player1: owner1.address, player2: owner2.address, ...extra };
        const out: Record<string, { address: Address; gas: string; money: string; chips: string }> = {};
        for (const [k, a] of Object.entries(who)) out[k] = { address: a, gas: gasUnits(await native(a)), money: formatUnits(await tokens(a), money.decimals), chips: (await chips(a)).toString() };
        return out;
      };
      const balancesBefore = await balances();
      console.info(`[live] start: block ${await pub.getBlockNumber()}, prover warmed up in ${preloadMs} ms`);

      // 1. Funding. Each owner locks BUY_IN + BOND for hand A, and again for hand B with the chips
      //    hand A returned on leaving; check/call play loses at most the big blind in hand A. join()
      //    deposits what is missing, so an owner needs the dollars for RUN_CHIPS less its free chips,
      //    and gas: the profile's owner reserve plus one session budget (hand B's session key).
      d.section = 'funding';
      const BUY_IN = 1000n;
      const BIG_BLIND = 10n;
      const BOND = 10n * BIG_BLIND; // the table passes bond 0, which selects the default 10·BB (PROTOCOL §4.1)
      const RUN_CHIPS = BUY_IN + BOND + BIG_BLIND;
      const moneyNeed = async (a: Address) => {
        const have = await chips(a);
        return have >= RUN_CHIPS ? 0n : chipsToUnits(RUN_CHIPS - have, money.decimals);
      };
      const fees = policyFees(CHAIN_ID, (await pub.getBlock()).baseFeePerGas)!;
      const budget = sessionGasBudget(network, fees.maxFeePerGas);
      const gasNeed = ownerGasReserve(network, fees.maxFeePerGas) + budget.target;
      const gasFund = process.env.LIVE_FUND_GAS !== undefined ? parseUnits(process.env.LIVE_FUND_GAS, gasDecimals) : gasNeed;
      const owners = [
        ['PLAYER1', owner1],
        ['PLAYER2', owner2],
      ] as const;
      for (const [name, o] of owners) {
        const gas = await native(o.address);
        if (gasFund > 0n && gas < gasFund) await d.transfer('DEPLOYER', deployer, o.address, gasFund - gas, `fund ${name} gas`);
        const lack = (await moneyNeed(o.address)) - (await tokens(o.address));
        if (lack > 0n && process.env.LIVE_MINT === '1') {
          await sendContractTx(pub, walletFor(d.clients, o), { address: money.token, abi: testDollarAbi, functionName: 'mint', args: [o.address, lack] });
        } else if (lack > 0n && process.env.LIVE_FUND_MONEY !== '0') {
          await d.sendDollars('DEPLOYER', deployer, o.address, lack);
        }
      }
      // Each owner must cover its deposits (dollars) and its own and the session key's gas.
      for (const [name, o] of owners) {
        const needMoney = await moneyNeed(o.address);
        const hasMoney = await tokens(o.address);
        if (hasMoney < needMoney) throw new Error(`${name} ${o.address} holds ${dollars(hasMoney)}, needs ${dollars(needMoney)} for its chips; fund it (LIVE_FUND_MONEY)`);
        const hasGas = await native(o.address);
        if (hasGas < budget.target) throw new Error(`${name} ${o.address} holds ${gasUnits(hasGas)} ${network.nativeCurrency.symbol} of gas, needs at least ${gasUnits(gasNeed)}; fund it (LIVE_FUND_GAS)`);
      }
      const balancesFunded = await balances();

      // 2. Hand A: owners sign (direct mode), check/call down to showdown.
      const P1 = await d.livePlayer('PLAYER1', envKey('PLAYER1_PRIVATE_KEY'));
      const P2 = await d.livePlayer('PLAYER2', envKey('PLAYER2_PRIVATE_KEY'));
      d.section = 'hand A: table + join';
      const t = await d.createTable(P1, {
        maxSeats: 2,
        smallBlind: BIG_BLIND / 2n,
        bigBlind: BIG_BLIND,
        minBuyIn: 100n,
        maxBuyIn: 2000n,
        // Generous, within PROTOCOL §4.4: a clean run never waits for them.
        timeouts: { keyGen: 180, shuffleRound: 300, dealHole: 180, action: 120, reveal: 180 },
      });
      tableId = t;
      console.info(`[live] table ${t}`);
      expect((await d.snapshot(t)).table.params.bond).toBe(BOND); // the funding above assumed it
      await d.join(P1, t, 0, BUY_IN);
      await d.join(P2, t, 1, BUY_IN);
      const chipsOnTable = (s: Snapshot) => s.table.seats.reduce((a, x) => a + x.stack + x.bond, 0n);

      const playHand = async (label: string, players: typeof P1[], bet: BetPolicy) => {
        d.section = `${label}: hand`;
        const before = await d.snapshot(t);
        const t0 = performance.now();
        await d.send(players[0]!, 'startHand', [t]);
        const begun = await d.snapshot(t);
        const handId = begun.hand.handId;
        let s = await d.runLive(t, players, { bet, until: (x) => x.hand.handId === handId && (x.hand.state === HandState.Settle || x.hand.state === HandState.Idle) });
        if (s.hand.state === HandState.Settle) {
          await d.send(players[1]!, 'settle', [t]);
          s = await d.snapshot(t);
        }
        const wallMs = Math.round(performance.now() - t0);
        const evs: DecodedEvent[] = (await d.events(t, begun.hand.startBlock)).filter((e) => e.args.handId === handId);
        const ended = evs.find((e) => e.name === 'HandEnded');
        const cards = evs.filter((e) => e.name === 'CardRevealed').map((e) => ({ deckIndex: Number(e.args.deckIndex), card: cardText(Number(e.args.cardId)) }));
        const pots = evs.filter((e) => e.name === 'PotAwarded').map((e) => ({ level: Number(e.args.level), amount: String(e.args.amount), winners: (e.args.winners as number[]).map(Number) }));
        const actions = evs.filter((e) => e.name === 'ActionTaken').map((e) => ({ seat: Number(e.args.seat), action: Number(e.args.action), timedOut: e.args.timedOut }));
        const states = evs.filter((e) => e.name === 'StateChanged').map((e) => Number(e.args.state));
        console.info(`[live] ${label}: hand ${handId} ended (${ended ? Number(ended.args.outcome) : '?'}) in ${(wallMs / 1000).toFixed(1)} s; pots ${JSON.stringify(pots)}`);
        return { handId, s, before, wallMs, evs, ended, cards, pots, actions, states, startBlock: begun.hand.startBlock };
      };

      const A = await playHand('hand A', [P1, P2], passive);
      expect(A.ended?.args.outcome).toBe(HandOutcome.Settled);
      expect(A.states).toContain(HandState.Showdown); // reached showdown
      expect(A.cards.length).toBe(9); // 5 board + 2 × 2 hole cards revealed at showdown
      expect(chipsOnTable(A.s)).toBe(chipsOnTable(A.before)); // no penalty, nothing burned

      // 2b. Hand A2: the same players prepare the next hand (keys, both shuffle rounds) while the
      //     table is idle; startHand adopts it, so the hand starts with the deal.
      d.section = 'hand A2: preparation';
      const tPrep = performance.now();
      let prepSteps = 0;
      while (await d.prepareStep(t, [P1, P2])) if (++prepSteps > 8) throw new Error('preparation: step limit');
      const prepMs = Math.round(performance.now() - tPrep);
      const prepared = await d.snapshot(t);
      expect(prepared.next?.ready).toBe(true);
      expect(prepSteps).toBe(4); // two keys, two rounds
      console.info(`[live] hand A2 prepared in ${(prepMs / 1000).toFixed(1)} s (${prepSteps} transactions)`);
      const A2 = await playHand('hand A2', [P1, P2], passive);
      expect(A2.ended?.args.outcome).toBe(HandOutcome.Settled);
      expect(A2.states[0]).toBe(HandState.DealHole); // no KeyGen, no Shuffle in the hand
      expect(A2.startBlock).toBe(prepared.next!.startBlock);
      expect(A2.cards.length).toBe(9);
      expect(chipsOnTable(A2.s)).toBe(chipsOnTable(A.s));
      d.section = 'hand A: leave';
      await d.send(P1, 'leaveTable', [t], dep.core, 'owner');
      await d.send(P2, 'leaveTable', [t], dep.core, 'owner');

      // 3. Hand B: session keys per CLIENT §3.2.
      d.section = 'hand B: session setup';
      const sessions: { label: string; owner: typeof owner1; key: Hex; address: Address; grantId: Hex; player?: typeof P1; ownerNonce?: number }[] = [];
      for (const [label, ownerAcct, keyName] of [
        ['PLAYER1', owner1, 'PLAYER1_PRIVATE_KEY'],
        ['PLAYER2', owner2, 'PLAYER2_PRIVATE_KEY'],
      ] as const) {
        const wallet = localOwner(ownerAcct);
        const scope = { chainId: d.chainId, core: d.core, owner: ownerAcct.address };
        const S = await masterSecretFrom(wallet, d.chainId, d.core); // MasterKey signed twice, compared
        const sk = sessionKey(S, scope); // k = 0 (first device)
        const now = (await pub.getBlock()).timestamp;
        const grant = defaultGrant({ owner: ownerAcct.address, session: sk.address, now, largestBuyIn: BUY_IN }); // tableId 0, 24 h
        const signed = await signGrant(wallet, d.chainId, d.core, grant);
        expect(await pub.readContract({ address: d.core, abi: iTrustPokerAbi, functionName: 'grantId', args: [grant] })).toBe(signed.grantId);
        const proposal = gasFundingProposal({ owner: ownerAcct.address, session: sk.address, sessionBalance: await native(sk.address), budget });
        if (proposal) await d.transfer(label, ownerAcct, proposal.to, proposal.value, 'gas transfer to the session key');
        const player = await d.livePlayer(label, envKey(keyName), {}, sk.privateKey);
        d.section = 'hand B: join (session)';
        await d.join(player, t, label === 'PLAYER1' ? 0 : 1, BUY_IN, signed);
        d.section = 'hand B: session setup';
        sessions.push({ label, owner: ownerAcct, key: sk.privateKey, address: sk.address, grantId: signed.grantId, player });
      }
      let sb = await d.snapshot(t);
      for (const [i, x] of sessions.entries()) {
        const seat = sb.table.seats[i]!;
        expect([seat.owner, seat.operator, seat.grantId]).toEqual([x.owner.address, x.address, x.grantId]);
        x.ownerNonce = await pub.getTransactionCount({ address: x.owner.address });
      }
      const S1 = sessions[0]!.player!;
      const S2 = sessions[1]!.player!;
      const foldFirst: BetPolicy = (snap, p, me) => (snap.hand.street === Street.Preflop ? { action: Action.Fold } : passive(snap, p, me));
      const B = await playHand('hand B', [S1, S2], foldFirst);
      expect(B.ended?.args.outcome).toBe(HandOutcome.Settled);
      const folds = B.actions.filter((a) => a.action === Action.Fold);
      expect(folds.length).toBe(1);
      // The folder's shares for community cards (its DealHole shares are for the opponent's hole cards).
      const community = new Set(communityIndices(2));
      const released = B.evs
        .filter((e) => e.name === 'SharesSubmitted' && Number(e.args.seat) === folds[0]!.seat)
        .map((e) => (e.args.cards as number[]).map(Number))
        .filter((cards) => cards.every((c) => community.has(c)))
        .flat();
      expect(released.sort((a, b) => a - b)).toEqual(communityIndices(2)); // the fold released all five community cards
      expect(B.cards.length).toBe(0); // no card was revealed
      for (const x of sessions) expect(await pub.getTransactionCount({ address: x.owner.address })).toBe(x.ownerNonce); // no owner tx in the hand

      // 4. Leave through the session keys; chips return to the owners. Sweep the session gas back.
      d.section = 'hand B: leave (session)';
      sb = await d.snapshot(t);
      const chipsBeforeLeave = { p1: await chips(owner1.address), p2: await chips(owner2.address) };
      await d.send(S1, 'leaveTable', [t]);
      await d.send(S2, 'leaveTable', [t]);
      expect(await chips(owner1.address)).toBe(chipsBeforeLeave.p1 + sb.table.seats[0]!.stack + sb.table.seats[0]!.bond);
      expect(await chips(owner2.address)).toBe(chipsBeforeLeave.p2 + sb.table.seats[1]!.stack + sb.table.seats[1]!.bond);
      for (const x of sessions) expect(await chips(x.address)).toBe(0n);
      const end = await d.snapshot(t);
      expect(end.table.seats.every((x) => x.status === SeatStatus.Empty)).toBe(true);
      d.section = 'cleanup';
      for (const x of sessions) await d.sweep(`${x.label} (session)`, privateKeyToAccount(x.key), x.owner.address);
      const balancesAfter = await balances({ session1: sessions[0]!.address, session2: sessions[1]!.address });

      // Report.
      const bySection = (prefix: string) => d.txs.filter((x) => x.section.startsWith(prefix));
      const perPlayer = (txs: readonly TxRecord[]) => {
        const out: Record<string, { txs: number; gas: string; fee: string }> = {};
        for (const x of txs) {
          const k = x.player.replace(' (session)', '') + (x.player.includes('(session)') ? ' via session' : '');
          const o = (out[k] ??= { txs: 0, gas: '0', fee: '0' });
          o.txs++;
          o.gas = (BigInt(o.gas) + BigInt(x.gasUsed)).toString();
          o.fee = gasUnits(parseUnits(o.fee, gasDecimals) + feeWei(x));
        }
        return out;
      };
      const steps = (txs: readonly TxRecord[]) => {
        const out: Record<string, { txs: number; gas: string; provingMs: number; sendMs: number; inclusionMs: number[] }> = {};
        for (const x of txs) {
          const o = (out[x.step] ??= { txs: 0, gas: '0', provingMs: 0, sendMs: 0, inclusionMs: [] });
          o.txs++;
          o.gas = (BigInt(o.gas) + BigInt(x.gasUsed)).toString();
          o.provingMs += x.provingMs;
          o.sendMs += x.sendMs;
          if (x.inclusionMs !== null) o.inclusionMs.push(x.inclusionMs);
        }
        return out;
      };
      const handSummary = (label: string, h: typeof A) => {
        const all = bySection(label);
        const inHand = bySection(`${label}: hand`);
        return {
          tableId: t.toString(),
          handId: h.handId.toString(),
          outcome: h.ended ? Number(h.ended.args.outcome) : null,
          wallClockMs: h.wallMs,
          cardsRevealed: h.cards,
          pots: h.pots,
          actions: h.actions,
          inHand: { txs: inHand.length, gas: sum(inHand, (x) => BigInt(x.gasUsed)).toString(), fee: gasUnits(sum(inHand, feeWei)), perPlayer: perPlayer(inHand), steps: steps(inHand) },
          withSetupAndLeave: { txs: all.length, gas: sum(all, (x) => BigInt(x.gasUsed)).toString(), fee: gasUnits(sum(all, feeWei)), perPlayer: perPlayer(all) },
        };
      };
      const report = {
        kind: 'trust-poker live run',
        network: only ? `${network.name} (local rehearsal)` : network.name,
        networkId: NETWORK_ID,
        feeToken: network.nativeCurrency.symbol,
        chainId: dep.chainId,
        started: started.toISOString(),
        finished: new Date().toISOString(),
        deployment: { file: path.relative(REPO_ROOT, deploymentPath), core: dep.core, bank: dep.bank, startBlock: dep.startBlock },
        explorer,
        rpc: {
        endpoints: [...meterEndpoints.values()],
        summary: {
          rpcErrors: tally(meter.stats.rpcErrors.map((e) => `${e.code} ${e.method} @ ${e.endpoint}`)),
          httpErrors: tally(meter.stats.httpErrors.map((e) => `${e.code} ${e.method} @ ${e.endpoint}`)),
          networkErrors: tally(meter.stats.networkErrors.map((e) => `${e.method} @ ${e.endpoint}`)),
        },
        ...meter.stats,
        retried32014: meter.count(-32014),
        simulationRetries: d.simulationRetries,
        staleEventReads: d.staleEventReads,
        lag: d.lag,
      },
        prover: {
          kind: '@noble/curves BLS12-381 in Node (LocalProver)',
          warmupMs: preloadMs,
          machine: { cpus: os.cpus().length, model: os.cpus()[0]?.model ?? '?', memGB: Math.round(os.totalmem() / 2 ** 30) },
          proofs: prover.history.map((r) => ({ job: r.job, ms: Math.round(r.totalMs) })),
        },
        tableId: t.toString(),
        hands: { A: handSummary('hand A', A), A2: handSummary('hand A2', A2), B: handSummary('hand B', B) },
        preparation: { transactions: prepSteps, ms: prepMs },
        deadlineWaits: d.deadlineWaits,
        balances: { before: balancesBefore, afterFunding: balancesFunded, after: balancesAfter },
        totals: { txs: d.txs.length, gas: sum(d.txs, (x) => BigInt(x.gasUsed)).toString(), fee: gasUnits(sum(d.txs, feeWei)), perPlayer: perPlayer(d.txs) },
        keyTransactions: Object.fromEntries(
          [
            ['createTable', d.txs.find((x) => x.fn === 'createTable')],
            ['hand A shuffle (last)', d.txs.find((x) => x.section === 'hand A: hand' && x.fn === 'submitShuffleLast')],
            ['hand A showdown reveal', d.txs.find((x) => x.section === 'hand A: hand' && x.step.startsWith('showdown'))],
            ['hand A settle', d.txs.find((x) => x.section === 'hand A: hand' && x.fn === 'settle')],
            ['hand B join via session (grant)', d.txs.find((x) => x.section === 'hand B: join (session)' && x.fn === 'join')],
            ['hand B fold + release', d.txs.find((x) => x.section === 'hand B: hand' && x.step.includes('Fold'))],
            ['hand B leave via session', d.txs.find((x) => x.section === 'hand B: leave (session)')],
          ]
            .filter((e): e is [string, TxRecord] => !!e[1])
            .map(([k, x]) => [k, link(x.hash)]),
        ),
        txs: d.txs.map((x) => ({ ...x, explorer: link(x.hash) })),
        failedAttempts: d.failed,
      };
      write(report);
      console.info(`[live] totals: ${report.totals.txs} txs, ${report.totals.gas} gas, ${report.totals.fee} ${network.nativeCurrency.symbol}`);
    } catch (e) {
      // Partial log: what was sent before the failure, with explorer links.
      write({
        kind: 'trust-poker live run (FAILED)',
        error: (e as Error).message,
        section: d.section,
        lastWaiting: d.lastWaiting,
        rpc: { ...meter.stats, retried32014: meter.count(-32014), simulationRetries: d.simulationRetries, lag: d.lag, staleEventReads: d.staleEventReads },
        txs: d.txs.map((x) => ({ ...x, explorer: link(x.hash) })),
        failedAttempts: d.failed,
      });
      if (tableId !== null) {
        try {
          await cleanup(tableId);
          console.info(`[live] cleanup of table ${tableId} done (see the txs in the log above)`);
        } catch (c) {
          console.info(`[live] cleanup failed: ${(c as Error).message.split('\n')[0]}; rerun with LIVE_CLEANUP_TABLE=${tableId}`);
        }
      }
      throw e;
    }
  });
});
