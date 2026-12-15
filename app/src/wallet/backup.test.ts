// SPDX-License-Identifier: MIT OR Apache-2.0
// Backup bookkeeping (backup.ts). Regression (2026-12-02, desktop 0.4.164 on Linux): the wizard
// recorded the built-in wallet's backup although the shell had saved no file.
import { describe, expect, it } from 'vitest';
import { saveThenRecord, walletBackupKey } from './backup';

describe('saveThenRecord', () => {
  it('records the backup once the file is saved', async () => {
    const calls: string[] = [];
    const ok = await saveThenRecord(
      async () => (calls.push('save'), true),
      async () => void calls.push('record'),
    );
    expect(ok).toBe(true);
    expect(calls).toEqual(['save', 'record']);
  });

  it('records nothing when the player cancels the save dialog', async () => {
    let recorded = false;
    expect(await saveThenRecord(async () => false, async () => void (recorded = true))).toBe(false);
    expect(recorded).toBe(false);
  });

  it('records nothing when saving fails', async () => {
    let recorded = false;
    const failing = saveThenRecord(
      () => Promise.reject(new Error('disk full')),
      async () => void (recorded = true),
    );
    await expect(failing).rejects.toThrow('disk full');
    expect(recorded).toBe(false);
  });
});

describe('walletBackupKey', () => {
  const a = '0xA34E7a5cdb69a0E664299E6AFc3d74FC5a77D8c6';

  it('keeps the web key, so web players are not asked again', () => {
    expect(walletBackupKey(a, false)).toBe('wallet-backup:0xa34e7a5cdb69a0e664299e6afc3d74fc5a77d8c6');
  });

  it('ignores what the desktop app recorded under the old key', () => {
    expect(walletBackupKey(a, true)).not.toBe(walletBackupKey(a, false));
    expect(walletBackupKey(a, true)).toBe(walletBackupKey(a.toLowerCase(), true));
  });
});
