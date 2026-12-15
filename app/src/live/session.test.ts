// SPDX-License-Identifier: MIT OR Apache-2.0
// Master secret on this device (PROTOCOL §11): a wallet that signs
// MasterKey non-deterministically gets a random S, which needs its encrypted backup before any
// deposit, is never replaced by signing again, never deleted without a backup, and restores on
// another device from the backup file. (kv falls back to memory in tests.)
import { describe, expect, it } from 'vitest';
import { bytesToHex, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { kvDelete } from '../storage/kv';
import { masterScope } from '../wallet/deviceSecrets';
import type { AppWallet } from '../wallet/wallets';
import { SessionManager } from './session';

const CORE = '0x9A9f2CCfdE556A7E9Ff0848998Aa4a0CFD8863AE' as Address;
const CHAIN = 5042002n;

/** A browser wallet whose MasterKey signatures differ every time (some contract wallets). */
function randomSigner(): AppWallet {
  const address = privateKeyToAccount(generatePrivateKey()).address;
  const sig = (): Hex => `${bytesToHex(crypto.getRandomValues(new Uint8Array(64)))}1b` as Hex;
  return { kind: 'browser', name: 'test', address, owner: { address, signTypedData: async () => sig() }, client: {} as never } as unknown as AppWallet;
}

function deterministicSigner(): AppWallet {
  const account = privateKeyToAccount(generatePrivateKey());
  return { kind: 'browser', name: 'test', address: account.address, owner: account, client: {} as never } as unknown as AppWallet;
}

const manager = (w: AppWallet) => new SessionManager({} as never, CHAIN, CORE, w);

describe('SessionManager master secret', () => {
  it('a deterministic wallet needs no master backup', async () => {
    const s = manager(deterministicSigner());
    await s.unlockMaster([]);
    expect(s.master).not.toBeNull();
    expect(s.masterBackup).toBeNull();
  });

  it('a non-deterministic wallet gets a random S that needs a backup, then restores elsewhere', async () => {
    const w = randomSigner();
    const s = manager(w);
    await s.unlockMaster([]);
    const S = s.master!;
    expect(s.masterBackup).toBe('needed');
    // Signing again must not replace the only copy.
    await s.unlockMaster([]);
    expect(bytesToHex(s.master!)).toBe(bytesToHex(S));
    // No sign-out without the backup.
    await expect(s.forgetDevice()).rejects.toThrow(/no backup/);
    const file = await s.backupMaster('correct horse battery');
    await s.confirmMasterBackup();
    expect(s.masterBackup).toBe('done');
    const session = s.key!.address;

    // The same state survives a reload on this device.
    const reload = manager(w);
    expect(await reload.restore()).toBe(true);
    expect(reload.masterBackup).toBe('done');

    // Another device: nothing stored; the backup file brings S (and the session key) back.
    await s.forgetDevice();
    await kvDelete('secrets', masterScope(CHAIN, CORE, w.address));
    const other = manager(w);
    expect(await other.restore()).toBe(false);
    await expect(other.restoreMaster(file, 'wrong password!', [])).rejects.toThrow(/wrong password/);
    await other.restoreMaster(file, 'correct horse battery', []);
    expect(bytesToHex(other.master!)).toBe(bytesToHex(S));
    expect(other.key!.address).toBe(session);
    expect(other.masterBackup).toBe('done');
  });

  it('a backup opens only for its owner', async () => {
    const s = manager(randomSigner());
    await s.unlockMaster([]);
    const file = await s.backupMaster('correct horse battery');
    const stranger = manager(randomSigner());
    await expect(stranger.restoreMaster(file, 'correct horse battery', [])).rejects.toThrow(/another deployment or owner/);
  });
});
