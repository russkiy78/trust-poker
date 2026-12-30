// SPDX-License-Identifier: MIT OR Apache-2.0
// Connection wizard step state (docs/CLIENT.md §4.1): completion from chain and device state,
// resume at the first unfinished step.
import { describe, expect, it } from 'vitest';
import { UserRejectedRequestError } from 'viem';
import { expectedConfirmations, grantUsable, isUserRejection, resumeStep, setupInputsKnown, setupProgress, type SetupInputs } from './setup';

const NOW = 1_800_000_000;

const fresh = (): SetupInputs => ({
  setup: { wallet: 'none', walletChainOk: false, nickname: null, masterReady: false, session: null, sessionGasLow: true, grant: null },
  account: { chips: 0n },
  network: { names: '0xF5bb3474B682779AaaC77c7A083F45a8286134E4' },
});

const all = (): SetupInputs => ({
  setup: { wallet: 'connected', walletChainOk: true, nickname: 'alice', masterReady: true, session: '0x1', sessionGasLow: false, grant: { expiry: BigInt(NOW + 3600), revoked: false } },
  account: { chips: 1_000_000n },
  network: { names: '0xF5bb3474B682779AaaC77c7A083F45a8286134E4' },
});

describe('setupProgress', () => {
  // The built-in wallet's backup file is optional (CLIENT §3.1): step 1 offers it and moves on.
  it('a built-in wallet without its backup file is past step 1', () => {
    const s = all();
    s.setup.walletBackup = 'needed';
    expect(setupProgress(s, NOW).complete).toBe(true);
    s.setup.wallet = 'locked';
    expect(setupProgress(s, NOW).steps[0]!.done).toBe(true);
    s.setup.wallet = 'none';
    s.setup.walletBackup = null;
    expect(setupProgress(s, NOW).current).toBe(1);
  });

  it('a random master secret keeps step 4 open until its backup is saved', () => {
    const s = all();
    s.setup.masterBackup = 'needed';
    expect(setupProgress(s, NOW).current).toBe(4);
    s.setup.masterBackup = 'done';
    expect(setupProgress(s, NOW).complete).toBe(true);
  });

  it('a first visit starts at step 1 with nothing done', () => {
    const p = setupProgress(fresh(), NOW);
    expect(p.steps.map((s) => s.id)).toEqual(['connect', 'network', 'name', 'master', 'grant', 'gas', 'deposit']);
    expect(p.steps.map((s) => s.n)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(p.current).toBe(1);
    expect(p.doneCount).toBe(0);
    expect(p.complete).toBe(false);
  });

  it('walks the steps in order as state arrives', () => {
    const s = fresh();
    s.setup.wallet = 'connected';
    expect(setupProgress(s, NOW).current).toBe(2);
    s.setup.walletChainOk = true;
    expect(setupProgress(s, NOW).current).toBe(3);
    s.setup.nickname = ''; // read: no name yet
    expect(setupProgress(s, NOW).current).toBe(3);
    s.setup.nickname = 'alice';
    expect(setupProgress(s, NOW).current).toBe(4);
    s.setup.masterReady = true;
    s.setup.session = '0x1';
    expect(setupProgress(s, NOW).current).toBe(5);
    s.setup.grant = { expiry: BigInt(NOW + 86_400), revoked: false };
    expect(setupProgress(s, NOW).current).toBe(6);
    s.setup.sessionGasLow = false;
    expect(setupProgress(s, NOW).current).toBe(7);
    s.account.chips = 1n;
    const p = setupProgress(s, NOW);
    expect(p.current).toBeNull();
    expect(p.complete).toBe(true);
    expect(p.doneCount).toBe(7);
  });

  it('resumes at the first unfinished step even when later ones are done (reload, second device)', () => {
    const s = all();
    s.setup.masterReady = false; // new device: the master key is signed per device
    const p = setupProgress(s, NOW);
    expect(p.current).toBe(4);
    expect(p.doneCount).toBe(6);
    expect(p.steps.map((x) => x.id)).toEqual(['connect', 'network', 'name', 'master', 'grant', 'gas', 'deposit']);
  });

  it('the network step needs a wallet on the configured chain', () => {
    const s = all();
    s.setup.walletChainOk = false;
    expect(setupProgress(s, NOW).current).toBe(2);
  });

  // A table window opened from the lobby starts with the built-in wallet locked: its session key
  // plays, so setup stays complete (owner actions still ask for the password).
  it('a locked built-in wallet stored on the device counts as connected', () => {
    const s = all();
    s.setup.wallet = 'locked';
    expect(setupProgress(s, NOW).complete).toBe(true);
    s.setup.wallet = 'none';
    expect(setupProgress(s, NOW).current).toBe(1);
  });

  // Found by the switch to real money (CLIENT §1.1): the wallet of the device is locked and nothing is
  // set up on the other network; the wizard opened step 2 and described a browser wallet's prompt.
  it('with a locked built-in wallet an unfinished setup resumes at step 1, which unlocks it', () => {
    const s = fresh();
    s.setup.wallet = 'locked';
    expect(setupProgress(s, NOW).current).toBe(2);
    expect(resumeStep(setupProgress(s, NOW), 'locked')).toBe(1);
    expect(resumeStep(setupProgress(s, NOW), 'connected')).toBe(2);
    expect(resumeStep(setupProgress(all(), NOW), 'locked')).toBeNull();
  });

  it('an expired or revoked grant reopens step 4; low session gas reopens step 5; no free chips step 6', () => {
    const s = all();
    s.setup.grant = { expiry: BigInt(NOW - 1), revoked: false };
    expect(setupProgress(s, NOW).current).toBe(5);
    s.setup.grant = { expiry: BigInt(NOW + 10), revoked: true };
    expect(setupProgress(s, NOW).current).toBe(5);
    const g = all();
    g.setup.sessionGasLow = true;
    expect(setupProgress(g, NOW).current).toBe(6);
    const c = all();
    c.account.chips = 0n;
    expect(setupProgress(c, NOW).current).toBe(7);
    // Money at a table counts: a player who sat down with the whole game balance is set up.
    c.account.seats = [{ tableId: 1n, seat: 0, stack: 500n, bond: 100n, inHand: false, leaving: false }];
    expect(setupProgress(c, NOW).current).toBe(null);
  });

  it('the nickname step: done once nameOf(owner) is set; skipped when the deployment has no registry', () => {
    const s = all();
    s.setup.nickname = '';
    expect(setupProgress(s, NOW).current).toBe(3);
    s.setup.nickname = null; // not read yet
    expect(setupProgress(s, NOW).current).toBe(3);
    s.network = { names: '' };
    expect(setupProgress(s, NOW).complete).toBe(true);
  });
});

describe('wizard helpers', () => {
  it('grantUsable', () => {
    expect(grantUsable(null, NOW)).toBe(false);
    expect(grantUsable({ expiry: BigInt(NOW), revoked: false }, NOW)).toBe(false);
    expect(grantUsable({ expiry: BigInt(NOW + 1), revoked: false }, NOW)).toBe(true);
  });


  it('seven confirmations for a browser wallet after connecting, none for the built-in wallet', () => {
    expect(expectedConfirmations('browser')).toBe(8);
    expect(expectedConfirmations(null)).toBe(8);
    expect(expectedConfirmations('browser', false)).toBe(7);
    expect(expectedConfirmations('builtin')).toBe(0);
  });

  it('recognises a declined wallet prompt, wrapped or not', () => {
    expect(isUserRejection(new UserRejectedRequestError(new Error('User rejected the request.')))).toBe(true);
    expect(isUserRejection({ code: 4001, message: 'MetaMask Tx Signature: User denied transaction signature.' })).toBe(true);
    expect(isUserRejection(Object.assign(new Error('signing failed'), { cause: { code: 4001 } }))).toBe(true);
    expect(isUserRejection(new Error('insufficient funds for gas'))).toBe(false);
    expect(isUserRejection(null)).toBe(false);
  });
});

// Regression (live lobby runs on Plasma Testnet, 2026-12-02): a table window opened from the lobby
// read the table before the balances and the nickname and sent a set-up player to the wizard.
describe('setupInputsKnown', () => {
  const base = {
    setup: { wallet: 'locked' as const, walletChainOk: true, nickname: 'bot_bluff', masterReady: true, session: '0x1', sessionGasLow: false, grant: null },
    account: { chips: 1125n, seats: [], loaded: true },
    network: { names: '0x78715489d6beAAFcBDf5A494999aCe1Af45E13e8' },
  };
  it('waits for the balances and, with a registry, the nickname', () => {
    expect(setupInputsKnown(base)).toBe(true);
    expect(setupInputsKnown({ ...base, account: { ...base.account, loaded: false } })).toBe(false);
    expect(setupInputsKnown({ ...base, setup: { ...base.setup, nickname: null } })).toBe(false);
    expect(setupInputsKnown({ ...base, setup: { ...base.setup, nickname: '' } })).toBe(true); // read: no name
    expect(setupInputsKnown({ ...base, setup: { ...base.setup, nickname: null }, network: { names: '' } })).toBe(true);
  });
  it('nothing to wait for without a wallet; absent `loaded` counts as read (mock port)', () => {
    expect(setupInputsKnown({ ...base, setup: { ...base.setup, wallet: 'none', nickname: null }, account: { chips: 0n, seats: [], loaded: false } })).toBe(true);
    expect(setupInputsKnown({ ...base, account: { chips: 0n, seats: [] } })).toBe(true);
  });
});
