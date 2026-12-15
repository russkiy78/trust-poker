// SPDX-License-Identifier: MIT OR Apache-2.0
// Session flow (docs/CLIENT.md §3.2) with the anvil dev key as the owner wallet. The grant id is
// checked against the core's grantId() in the session e2e scenario.
import { hashTypedData, recoverTypedDataAddress, type EIP1193Provider, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { operatorConsentTypedData, sessionGrantTypedData } from '../chain/eip712';
import { deriveInviteKey, deriveSessionKey, masterKeyTypedData } from '../protocol/keys';
import {
  defaultGrant,
  eip1193Owner,
  findSessionKey,
  gasFundingProposal,
  localOwner,
  masterSecretFrom,
  recoverSession,
  rotateSession,
  sessionKey,
  signGrant,
} from './session';

const account = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const owner = localOwner(account);
const core = '0x5FbDB2315678afecb367f032d93F642f64180aa3' as const;
const scope = { chainId: 31337n, core, owner: account.address };

describe('session flow (CLIENT §3.2)', () => {
  it('master secret and session keys match the §11 golden vectors', async () => {
    const S = await masterSecretFrom(owner, 31337n, core);
    expect(Buffer.from(S).toString('hex')).toBe('4244236a4c818e12f4653dc70ff6a9e91d9323feafbd996e4066562cce8ae37b');
    expect(sessionKey(S, scope).privateKey).toBe('0x5936ac47bee2f7172f50c1598c36d98e1a2207802d43eeabd9d0ee3d396d5adb');
    expect(sessionKey(S, scope, 1n).privateKey).toBe('0xf0b8905007db91437e9deef613abf001a7aae9e0fc66476aac2c5627bac9f1c1');
  });

  it('default grant: any table, budget max(5 × largest buy-in, 10 000), 24 h, random salt', () => {
    const session = '0x00000000000000000000000000000000000000aa' as const;
    const g = defaultGrant({ owner: account.address, session, now: 1_000n, largestBuyIn: 1000n });
    expect([g.tableId, g.maxLock, g.expiry]).toEqual([0n, 10_000n, 1_000n + 86_400n]);
    expect(defaultGrant({ owner: account.address, session, now: 0n, largestBuyIn: 4000n }).maxLock).toBe(20_000n);
    expect(defaultGrant({ owner: account.address, session, now: 0n, maxLock: 1234n, tableId: 7n })).toMatchObject({ maxLock: 1234n, tableId: 7n });
    expect(defaultGrant({ owner: account.address, session, now: 0n }).salt).not.toBe(g.salt);
  });

  it('invite keys: per table and rotation number, deterministic from S', async () => {
    const S = await masterSecretFrom(owner, 31337n, core);
    const p = { chainId: 31337n, core, tableId: 3n, host: account.address };
    const a = deriveInviteKey(S, p);
    expect(deriveInviteKey(S, p).privateKey).toBe(a.privateKey);
    expect(deriveInviteKey(S, p, 1n).address).not.toBe(a.address);
    expect(deriveInviteKey(S, { ...p, tableId: 4n }).address).not.toBe(a.address);
    expect(privateKeyToAccount(a.privateKey).address).toBe(a.address);
  });

  it('signGrant: recovers to the owner; grantId = EIP-712 hash in the core domain', async () => {
    const S = await masterSecretFrom(owner, 31337n, core);
    const session = sessionKey(S, scope);
    const grant = defaultGrant({ owner: account.address, session: session.address, now: 0n });
    const signed = await signGrant(owner, 31337n, core, grant);
    const typed = sessionGrantTypedData(31337n, core, grant);
    expect(await recoverTypedDataAddress({ ...typed, signature: signed.signature })).toBe(account.address);
    expect(signed.grantId).toBe(hashTypedData(typed));
    await expect(signGrant(owner, 31337n, core, { ...grant, owner: '0x0000000000000000000000000000000000000001' })).rejects.toThrow(/not the signing wallet/);
  });

  it('gas funding proposal: tops up to the budget target below its minimum, none above it', () => {
    const base = { owner: account.address, session: '0x00000000000000000000000000000000000000aa' as const };
    const budget = { min: 200n, target: 500n };
    expect(gasFundingProposal({ ...base, sessionBalance: 0n, budget })?.value).toBe(500n);
    expect(gasFundingProposal({ ...base, sessionBalance: 150n, budget })?.value).toBe(350n);
    expect(gasFundingProposal({ ...base, sessionBalance: 200n, budget })).toBeNull();
    expect(gasFundingProposal({ ...base, sessionBalance: 900n, budget })).toBeNull();
  });

  it('recovery on a new device finds the active session key number by the seat operator', async () => {
    const S = await masterSecretFrom(owner, 31337n, core);
    const k2 = deriveSessionKey(S, scope, 2n);
    expect(findSessionKey(S, scope, ['0x00000000000000000000000000000000000000bb', k2.address])?.k).toBe(2n);
    expect(findSessionKey(S, scope, ['0x00000000000000000000000000000000000000bb'], 4)).toBeNull();
    const r = await recoverSession(owner, { chainId: 31337n, core }, [k2.address.toLowerCase() as `0x${string}`]);
    expect(r.session?.privateKey).toBe(k2.privateKey);
  });

  it('rotation: session key k + 1 signs OperatorConsent(tableId, owner, operator)', async () => {
    const S = await masterSecretFrom(owner, 31337n, core);
    const { next, consent } = await rotateSession(S, scope, 9n, 0n);
    expect(next.k).toBe(1n);
    const typed = operatorConsentTypedData(31337n, core, 9n, account.address, next.address);
    expect(await recoverTypedDataAddress({ ...typed, signature: consent })).toBe(next.address);
  });

  it('EIP-1193 owner: eth_signTypedData_v4 with the owner address and the typed data JSON', async () => {
    const seen: { method: string; params: unknown[] }[] = [];
    const sig = (`0x${'11'.repeat(64)}1b`) as Hex;
    const provider = { request: async ({ method, params }: { method: string; params: unknown[] }) => (seen.push({ method, params }), sig) } as unknown as EIP1193Provider;
    const w = eip1193Owner(provider, account.address);
    expect(await w.signTypedData(masterKeyTypedData(31337n, core) as never)).toBe(sig);
    expect(seen[0]!.method).toBe('eth_signTypedData_v4');
    expect(String(seen[0]!.params[0]).toLowerCase()).toBe(account.address.toLowerCase());
    expect(JSON.parse(String(seen[0]!.params[1])).primaryType).toBe('MasterKey');
  });
});
