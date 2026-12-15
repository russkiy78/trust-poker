// SPDX-License-Identifier: MIT OR Apache-2.0
// Session keys end to end (docs/CLIENT.md §3.2, PROTOCOL §4.5, TEST_UI §10 row 15a) with the
// wallet module: master key → session key → SessionGrant (grantId checked against the core) →
// gas-funding proposal → join through the session key → a full hand signed only by the session
// key → recovery of the session key on a "new device" → leave; chips return to the owner.
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { iTrustPokerAbi } from '../chain/abi/ITrustPoker';
import { identityFor } from '../chain/accounts';
import { walletFor } from '../chain/clients';
import { parseDeployment } from '../chain/deployment';
import { HandOutcome, HandState, SeatStatus } from '../chain/types';
import { getCrypto } from '../protocol/crypto';
import { LocalProver } from '../prover/local';
import { buildSetOperatorCall } from '../automation/executor';
import { policyFees, sessionGasBudget } from '../chain/network';
import { defaultGrant, gasFundingProposal, localOwner, masterSecretFrom, recoverSession, rotateSession, sessionKey, signGrant } from '../wallet/session';
import { Driver, passive } from './driver';

const DEPLOYMENT = process.env.E2E_DEPLOYMENT;

describe.skipIf(!DEPLOYMENT)('session keys (CLIENT §3.2), real proofs', () => {
  let d: Driver;

  beforeAll(async () => {
    const parsed = parseDeployment(JSON.parse(fs.readFileSync(DEPLOYMENT!, 'utf8')));
    if (parsed.kind !== 'deployed') throw new Error(`${DEPLOYMENT}: not a deployed core`);
    const crypto = await getCrypto();
    d = new Driver(parsed.file, crypto, new LocalProver());
  });
  afterAll(async () => {
  });

  it('15a/15b: join through a session key, play a hand without owner signatures, rotate the key, leave; chips return to the owner', async () => {
    const pub = d.clients.publicClient;
    const ownerAccount = identityFor(7).owner;
    const owner = localOwner(ownerAccount);
    const scope = { chainId: d.chainId, core: d.core, owner: owner.address };

    // 1–2: master secret and session key.
    const S = await masterSecretFrom(owner, d.chainId, d.core);
    const session = sessionKey(S, scope);

    // Opponent in direct mode creates the table.
    const other = await d.player(8);
    const t = await d.createTable(other);

    // 3: the grant; its id equals the core's grantId().
    const now = (await pub.getBlock()).timestamp;
    const grant = defaultGrant({ owner: owner.address, session: session.address, now, largestBuyIn: 1000n }); // any table, 10 000 budget
    const signed = await signGrant(owner, d.chainId, d.core, grant);
    expect(await pub.readContract({ address: d.core, abi: iTrustPokerAbi, functionName: 'grantId', args: [grant] })).toBe(signed.grantId);

    // 4: gas funding proposal, sent by the owner wallet.
    const fees = policyFees(d.network.chainId, (await pub.getBlock()).baseFeePerGas)!;
    const budget = sessionGasBudget(d.network, fees.maxFeePerGas);
    const proposal = gasFundingProposal({ owner: owner.address, session: session.address, sessionBalance: await pub.getBalance({ address: session.address }), budget });
    expect(proposal).not.toBeNull();
    const fund = await walletFor(d.clients, ownerAccount).sendTransaction({ to: proposal!.to, value: proposal!.value });
    await pub.waitForTransactionReceipt({ hash: fund });
    expect(await pub.getBalance({ address: session.address })).toBe(proposal!.value);

    // 5: the session key joins with the grant; funds are locked from the owner.
    const P = await d.player(7, {}, session.privateKey);
    await d.join(P, t, 0, 1000n, signed);
    await d.join(other, t, 1, 1000n);
    let s = await d.snapshot(t);
    const seat = s.table.seats[0]!;
    expect([seat.owner, seat.operator, seat.grantId]).toEqual([owner.address, session.address, signed.grantId]);
    expect(await pub.readContract({ address: d.core, abi: iTrustPokerAbi, functionName: 'grantSpent', args: [signed.grantId] })).toBe(1100n);

    // 6: a "new device" re-signs MasterKey and finds the same session key from the seat operator.
    const recovered = await recoverSession(localOwner(identityFor(7).owner), { chainId: d.chainId, core: d.core }, [seat.operator]);
    expect(recovered.session?.privateKey).toBe(session.privateKey);

    // A full hand; every game transaction of seat 0 is signed by the session key.
    const ownerNonce = await pub.getTransactionCount({ address: owner.address });
    await d.send(P, 'startHand', [t]);
    s = await d.run(t, [P, other], { bet: passive, until: (x) => x.hand.state === HandState.Settle });
    expect([s.hand.state, s.obligations]).toEqual([HandState.Settle, []]);
    await d.send(other, 'settle', [t]);
    s = await d.snapshot(t);
    expect(s.hand.state).toBe(HandState.Idle);
    const ended = (await d.events(t, s.hand.startBlock)).filter((e) => e.name === 'HandEnded' && e.args.handId === s.hand.handId);
    expect(ended[0]?.args.outcome).toBe(HandOutcome.Settled);
    expect(await pub.getTransactionCount({ address: owner.address })).toBe(ownerNonce); // no owner transaction

    // 7: rotation (setOperator with the new key's OperatorConsent, PROTOCOL §4.5).
    const { next, consent } = await rotateSession(S, scope, t, session.k);
    const badConsent = await rotateSession(S, scope, t + 1n, session.k); // signed for another table
    await expect(d.send(P, 'setOperator', [t, next.address, badConsent.consent], d.core, 'owner')).rejects.toThrow(/InvalidConsent/);
    const call = buildSetOperatorCall(t, next.address, consent);
    await d.send(P, call.functionName, call.args, d.core, 'owner');
    expect((await d.snapshot(t)).table.seats[0]!.operator).toBe(next.address);
    const fund2 = await walletFor(d.clients, ownerAccount).sendTransaction({ to: next.address, value: budget.target });
    await pub.waitForTransactionReceipt({ hash: fund2 });
    const P2 = await d.player(7, {}, next.privateKey);
    await expect(d.send(P, 'sitOut', [t])).rejects.toThrow(/NotSeated/); // the old session key is tied to no seat any more

    // Leave through the new session key: stack + bond go to the owner's free balance, none to the sessions.
    const bal = (a: `0x${string}`) => d.chips(a);
    const before = await bal(owner.address);
    const seat0 = s.table.seats[0]!;
    await d.send(P2, 'leaveTable', [t]);
    expect(await bal(owner.address)).toBe(before + seat0.stack + seat0.bond);
    expect(await bal(session.address)).toBe(0n);
    expect((await d.snapshot(t)).table.seats[0]!.status).toBe(SeatStatus.Empty);
  });
});
