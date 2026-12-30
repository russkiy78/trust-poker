// SPDX-License-Identifier: MIT OR Apache-2.0
// Connection wizard state (docs/CLIENT.md §4.1): seven numbered steps whose completion is read
// from chain and device state, so a reload or a second visit resumes at the first unfinished one.
import type { AccountState } from './snapshot';

export const SETUP_STEPS = ['connect', 'network', 'name', 'master', 'grant', 'gas', 'deposit'] as const;
export type SetupStepId = (typeof SETUP_STEPS)[number];
export const SETUP_STEP_COUNT = SETUP_STEPS.length;

/** What the wizard needs from the app state (a subset of port.AppState). */
export interface SetupInputs {
  setup: {
    wallet: 'none' | 'locked' | 'connected';
    walletChainOk: boolean;
    /** The owner's nickname ('' = none, null = not read yet). */
    nickname: string | null;
    masterReady: boolean;
    /** Built-in wallet backup (null: not a built-in wallet); 'needed' only offers the file in step 1. */
    walletBackup?: 'needed' | 'done' | null;
    /** Backup of a random master secret (null: S re-derives from the wallet); 'needed' keeps step 4 open. */
    masterBackup?: 'needed' | 'done' | null;
    session: string | null;
    sessionGasLow: boolean;
    grant: { expiry: bigint; revoked: boolean } | null;
  };
  account: Pick<AccountState, 'chips' | 'seats' | 'loaded'>;
  /** `names`: the nickname registry ('' = this deployment has none: the step counts as done). */
  network: { names: string };
}

/**
 * Every chain value the wizard's steps depend on was read for the connected wallet: its balances
 * (game balance, session gas) and, where the deployment has a registry, its nickname. A window
 * that opened a moment ago shows zeros and no name until then; a setup gate (taking a seat,
 * creating a table) must wait for this instead of sending a set-up player to the wizard (live
 * lobby runs on Plasma Testnet, 2026-12-02). Without a wallet there is nothing to wait for.
 */
export function setupInputsKnown(s: SetupInputs): boolean {
  if (s.setup.wallet === 'none') return true;
  if (s.account.loaded === false) return false;
  return s.network.names === '' || s.setup.nickname !== null;
}

export interface SetupStep {
  id: SetupStepId;
  /** 1-based step number ("Step n of 7"). */
  n: number;
  done: boolean;
}

export interface SetupProgress {
  steps: readonly SetupStep[];
  /** 1-based number of the first unfinished step, or null when all are done. */
  current: number | null;
  doneCount: number;
  complete: boolean;
}

/** A grant the session key can use now: present, not revoked, not expired. */
export function grantUsable(grant: SetupInputs['setup']['grant'], nowSec: number): boolean {
  return !!grant && !grant.revoked && grant.expiry > BigInt(Math.floor(nowSec));
}

export function setupProgress(s: SetupInputs, nowSec: number): SetupProgress {
  // A built-in wallet stored on this device but locked counts as connected: its session key plays
  // (a table window opened from the lobby need not ask for the password again); owner actions
  // still ask to unlock it.
  const connected = s.setup.wallet !== 'none';
  // The built-in wallet's backup file is optional (CLIENT §3.1): step 1 offers it and is done
  // without it. A random S is set up only once its backup is saved.
  const done: Record<SetupStepId, boolean> = {
    connect: connected,
    network: connected && s.setup.walletChainOk,
    // The name belongs to the owner wallet: done once nameOf(owner) is set (CLIENT §4.2).
    name: s.network.names === '' || (connected && !!s.setup.nickname),
    master: s.setup.masterReady && s.setup.masterBackup !== 'needed',
    grant: grantUsable(s.setup.grant, nowSec),
    gas: s.setup.session !== null && !s.setup.sessionGasLow,
    // Money on the game balance or at a table (a player who sat down with all of it is set up).
    deposit: s.account.chips > 0n || (s.account.seats ?? []).some((x) => x.stack + x.bond > 0n),
  };
  const steps = SETUP_STEPS.map((id, i) => ({ id, n: i + 1, done: done[id] }));
  const first = steps.find((x) => !x.done);
  const doneCount = steps.filter((x) => x.done).length;
  return { steps, current: first ? first.n : null, doneCount, complete: !first };
}

/**
 * The step the wizard opens by itself: the first unfinished one, or step 1 while the built-in wallet
 * is locked — every unfinished step needs it, and step 1 has the form that unlocks it (a device set
 * up for the other kind of money, a reload in the middle of the setup).
 */
export function resumeStep(p: Pick<SetupProgress, 'current'>, wallet: SetupInputs['setup']['wallet']): number | null {
  return p.current !== null && wallet === 'locked' ? 1 : p.current;
}

/**
 * Wallet confirmations the wizard announces up front: a browser wallet asks eight times after
 * connecting (network, nickname, master key twice, session permission, move fees, and two for
 * adding money: the token's permit signature and the deposit — or approve and deposit where the
 * token has no permit); the built-in wallet signs by itself. Without a nickname registry one fewer.
 */
export function expectedConfirmations(kind: 'browser' | 'builtin' | null, namesEnabled = true): number {
  return kind === 'builtin' ? 0 : namesEnabled ? 8 : 7;
}

/**
 * The user turned the request down in the wallet (EIP-1193 4001, or a wallet's own wording),
 * anywhere along a wrapped error's cause chain.
 */
export function isUserRejection(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur && depth < 10; depth++) {
    const x = cur as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    if (x.code === 4001 || x.code === 'ACTION_REJECTED' || x.name === 'UserRejectedRequestError') return true;
    if (typeof x.message === 'string' && /user (rejected|denied|cancel)|rejected by (the )?user|request rejected/i.test(x.message)) return true;
    cur = x.cause;
  }
  return false;
}
