// SPDX-License-Identifier: MIT OR Apache-2.0
// Bookkeeping of the built-in wallet's backup (docs/CLIENT.md §3.1): the client records when the
// encrypted backup file was saved, so it can remind the player while a key exists only on this device.

/**
 * Storage key, per built-in wallet address: its key exists outside this device (backup file,
 * imported key). The desktop app has a key of its own: up to version 0.4.177 its "Download the
 * backup file" saved nothing (the shell refuses `blob:` links) yet recorded the backup, so a record
 * under the web key proves nothing there, and the wizard asks for the file again (now saved
 * through the shell's "Save as" dialog).
 */
export const walletBackupKey = (address: string, desktop: boolean): string => `${desktop ? 'wallet-backup-file' : 'wallet-backup'}:${address.toLowerCase()}`;

/**
 * A backup counts as saved only after the file was: `record` runs once `save` resolved true, never
 * when the player cancelled or saving failed. Returns whether it was recorded.
 */
export async function saveThenRecord(save: () => Promise<boolean>, record: () => Promise<void>): Promise<boolean> {
  if (!(await save())) return false;
  await record();
  return true;
}
