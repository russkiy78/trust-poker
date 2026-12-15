// SPDX-License-Identifier: MIT OR Apache-2.0
// PROTOCOL §11 fallback: a wallet with a non-deterministic MasterKey
// signature gets a random S; the encrypted backup opens only with its password and scope.
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { decryptMasterBackup, encryptMasterBackup, masterSecretOrRandom, randomMasterSecret } from './masterBackup';

const scope = { chainId: 31337n, core: '0x541c26aa728414fAF0Cc4b962AD884832Fc4e248' as const, owner: '0x00000000000000000000000000000000000000a1' as const };

describe('master-secret backup', () => {
  it('round-trips with the password and the same scope only', async () => {
    const S = randomMasterSecret();
    const b = await encryptMasterBackup(S, 'correct horse', scope);
    expect(JSON.parse(JSON.stringify(b))).toEqual(b);
    expect(await decryptMasterBackup(b, 'correct horse', scope)).toEqual(S);
    await expect(decryptMasterBackup(b, 'wrong horse!', scope)).rejects.toThrow(/wrong password/);
    await expect(decryptMasterBackup(b, 'correct horse', { ...scope, owner: '0x00000000000000000000000000000000000000b2' })).rejects.toThrow(/another/);
    await expect(decryptMasterBackup({ ...b, owner: '0x00000000000000000000000000000000000000b2' }, 'correct horse', { ...scope, owner: '0x00000000000000000000000000000000000000b2' })).rejects.toThrow(/wrong password/);
    await expect(encryptMasterBackup(S, 'short', scope)).rejects.toThrow(/8 characters/);
  }, 30_000);

  it('a deterministic wallet keeps S from its signature; a non-deterministic one gets a random S', async () => {
    const sig = `0x${'11'.repeat(32)}${'22'.repeat(32)}1b` as Hex;
    const det = await masterSecretOrRandom({ signTypedData: async () => sig }, scope.chainId, scope.core);
    expect(det.random).toBe(false);
    let n = 0;
    const flaky = { signTypedData: async () => (n++ === 0 ? sig : (`0x12${sig.slice(4)}` as Hex)) };
    const r = await masterSecretOrRandom(flaky, scope.chainId, scope.core);
    expect(r.random).toBe(true);
    expect(r.master).toHaveLength(32);
  });
});
