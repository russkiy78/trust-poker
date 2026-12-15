// SPDX-License-Identifier: MIT OR Apache-2.0
// Session flow of the beta client (docs/CLIENT.md §3.2, PROTOCOL §4.5, §11), in the order of the
// tester guide (§3): master key → session grant → gas transfer → play chips.
//   1. Master secret S: MasterKey signed twice and compared (masterSecretOrRandom); kept on this
//      device encrypted with a non-extractable key (wallet/deviceSecrets.ts). Built-in wallets sign
//      silently. A wallet that signs non-deterministically gets a random S instead, which must be
//      saved as an encrypted backup file before any deposit and is restored from it elsewhere.
//   2. Session key k (device index): the key that operates the owner's seats if any (recovery),
//      else the stored k, else 0.
//   3. One SessionGrant per device per day: tableId = 0 (any table), maxLock = the owner's budget
//      (default max(5 × largest buy-in, 10 000)), expiry 24 h.
//   4. Gas: owner → session transfer of the gas token, topping up to the network profile's session
//      budget at the current fee (core sessionGasBudget: target); prompt below its minimum.
//   5. Rotation: setOperator(tableId, session(k+1), consent) per seated table; revokeGrant.
import { type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  decryptMasterBackup,
  defaultGrant,
  encryptMasterBackup,
  findSessionKey,
  gasFundingProposal,
  networkFor,
  policyFees,
  sessionGasBudget,
  iTrustPokerAbi,
  masterSecretOrRandom,
  rotateSession,
  sendContractTx,
  sessionKey,
  signGrant,
  walletFor,
  type Clients,
  type MasterBackup,
  type SessionKey,
  type SignedGrant,
} from '@trust-poker/core';
import { kvDelete, kvGet, kvSet } from '../storage/kv';
import { forgetMaster, loadMaster, masterScope, saveMaster } from '../wallet/deviceSecrets';
import type { AppWallet } from '../wallet/wallets';
import { sendNative } from '../wallet/wallets';

/**
 * Session gas: the network profile's budget (gasBudget.sessionMin / sessionTarget, in the gas
 * token), raised at high fees so that the key can always send the largest transaction: a node
 * accepts a transaction only if the sender holds gas limit × maxFeePerGas: a session key short of
 * that up front cannot send its largest step, and the seat is penalised (chain/network.ts
 * sessionGasBudget).
 */
/** A grant closer than this to its expiry is renewed before a join. */
const GRANT_RENEW_MARGIN = 10n * 60n;

interface Stored {
  k: number;
  largestBuyIn: string;
  grant?: { grant: Record<string, string>; signature: Hex; grantId: Hex };
  /** S is random (the wallet's MasterKey signatures differ, §11): it cannot be re-derived. */
  masterRandom?: boolean;
  /** The random S was saved as an encrypted backup file (or restored from one). */
  masterBackedUp?: boolean;
}

/** Whether S needs a backup file: null when it re-derives from the wallet. */
export type MasterBackupState = 'needed' | 'done' | null;

export interface GrantStatus {
  signed: SignedGrant;
  spent: bigint;
  revoked: boolean;
}

export class SessionManager {
  master: Uint8Array | null = null;
  key: SessionKey | null = null;
  grant: GrantStatus | null = null;
  gas = 0n;
  /** Session gas threshold and top-up target at the latest fees (refreshed with the balance). */
  budget: { min: bigint; target: bigint };
  private stored: Stored = { k: 0, largestBuyIn: '0' };

  constructor(
    private readonly clients: Clients,
    private readonly chainId: bigint,
    private readonly core: Address,
    readonly wallet: AppWallet,
  ) {
    const p = networkFor(Number(chainId));
    this.budget = p ? { min: p.gasBudget.sessionMin, target: p.gasBudget.sessionTarget } : { min: 0n, target: 0n };}

  private get scope() {
    return { chainId: this.chainId, core: this.core, owner: this.wallet.address };
  }

  private get storeKey(): string {
    return `session:${this.chainId}:${this.core.toLowerCase()}:${this.wallet.address.toLowerCase()}`;
  }

  /** Loads S and the session state stored on this device (no wallet prompt). */
  async restore(): Promise<boolean> {
    this.stored = (await kvGet<Stored>('state', this.storeKey)) ?? this.stored;
    this.master = await loadMaster(masterScope(this.chainId, this.core, this.wallet.address));
    if (!this.master) return false;
    this.key = sessionKey(this.master, this.scope, BigInt(this.stored.k));
    if (this.stored.grant) {
      const g = this.stored.grant.grant;
      this.grant = {
        signed: {
          grant: { owner: g.owner as Address, session: g.session as Address, tableId: BigInt(g.tableId!), maxLock: BigInt(g.maxLock!), expiry: BigInt(g.expiry!), salt: BigInt(g.salt!) },
          signature: this.stored.grant.signature,
          grantId: this.stored.grant.grantId,
        },
        spent: 0n,
        revoked: false,
      };
    }
    return true;
  }

  private async persist(): Promise<void> {
    await kvSet('state', this.storeKey, this.stored);
  }

  /**
   * Step 1: signs MasterKey twice (the wallet shows MASTER_KEY_PURPOSE), keeps S on this device,
   * then picks the session key: the one operating `operators` (recovery), else the stored k. If
   * the two signatures differ, S is random (`masterBackup` becomes 'needed'). A random S already
   * on this device is never replaced by signing again.
   */
  async unlockMaster(operators: readonly Address[]): Promise<void> {
    if (this.master && this.stored.masterRandom) {
      this.recoverKey(operators);
      return;
    }
    const { master, random } = await masterSecretOrRandom(this.wallet.owner, this.chainId, this.core);
    this.master = master;
    if (random) {
      this.stored.masterRandom = true;
      this.stored.masterBackedUp = false;
    } else {
      delete this.stored.masterRandom;
      delete this.stored.masterBackedUp;
    }
    await saveMaster(masterScope(this.chainId, this.core, this.wallet.address), this.master);
    this.recoverKey(operators);
    await this.persist();
  }

  get masterBackup(): MasterBackupState {
    if (!this.master || !this.stored.masterRandom) return null;
    return this.stored.masterBackedUp ? 'done' : 'needed';
  }

  /** The encrypted backup file of a random S (JSON, core masterBackup.ts). */
  async backupMaster(password: string): Promise<string> {
    if (!this.master) throw new Error('master key not unlocked');
    const backup = await encryptMasterBackup(this.master, password, { chainId: this.chainId, core: this.core, owner: this.wallet.address });
    return JSON.stringify(backup, null, 2);
  }

  /** The player saved the backup file (the download link was used). */
  async confirmMasterBackup(): Promise<void> {
    if (!this.stored.masterRandom) return;
    this.stored.masterBackedUp = true;
    await this.persist();
  }

  /** Another device: S from a backup file of this owner and deployment (replaces none but a fresh, unbacked random S). */
  async restoreMaster(json: string, password: string, operators: readonly Address[]): Promise<void> {
    if (this.master && this.masterBackup !== 'needed') throw new Error('this device already has the master key');
    let backup: MasterBackup;
    try {
      backup = JSON.parse(json) as MasterBackup;
    } catch {
      throw new Error('not a Trust Poker master-secret backup');
    }
    const master = await decryptMasterBackup(backup, password, { chainId: this.chainId, core: this.core, owner: this.wallet.address });
    this.master = master;
    this.stored.masterRandom = true;
    this.stored.masterBackedUp = true;
    await saveMaster(masterScope(this.chainId, this.core, this.wallet.address), master);
    this.key = null;
    this.recoverKey(operators);
    await this.persist();
  }

  /** Recovery (§3.2 step 6): the session key that operates one of the owner's seats, if any. */
  recoverKey(operators: readonly Address[]): void {
    if (!this.master) return;
    const found = operators.length ? findSessionKey(this.master, this.scope, operators) : null;
    if (found) this.stored.k = Number(found.k);
    this.key = found ?? sessionKey(this.master, this.scope, BigInt(this.stored.k));
    if (this.grant && this.grant.signed.grant.session.toLowerCase() !== this.key.address.toLowerCase()) this.grant = null;
  }

  /** All session addresses up to the current k (the table host may be an older key). */
  sessionAddresses(): Address[] {
    if (!this.master) return [];
    return Array.from({ length: this.stored.k + 1 }, (_, k) => sessionKey(this.master!, this.scope, BigInt(k)).address);
  }

  /** Wallet of session key number k (default: the current key). */
  sessionWallet(k?: number) {
    if (!this.master || !this.key) throw new Error('session key not derived yet (sign the master key first)');
    const key = k === undefined ? this.key : sessionKey(this.master, this.scope, BigInt(k));
    return walletFor(this.clients, privateKeyToAccount(key.privateKey));
  }

  /** k of a session address (0..current), or null. */
  keyNumberOf(address: Address): number | null {
    const i = this.sessionAddresses().findIndex((a) => a.toLowerCase() === address.toLowerCase());
    return i < 0 ? null : i;
  }

  get keyNumber(): number {
    return this.stored.k;
  }

  get largestBuyIn(): bigint {
    return BigInt(this.stored.largestBuyIn);
  }

  /** Reads gas balance and the grant's spent / revoked state from the chain. */
  async refresh(): Promise<void> {
    const pc = this.clients.publicClient;
    if (this.key) this.gas = await pc.getBalance({ address: this.key.address });
    const p = networkFor(pc.chain.id);
    const fees = p ? policyFees(pc.chain.id, (await pc.getBlock({ blockTag: 'latest' })).baseFeePerGas) : undefined;
    if (p && fees) this.budget = sessionGasBudget(p, fees.maxFeePerGas);
    if (this.grant) {
      const [spent, revoked] = await Promise.all([
        pc.readContract({ address: this.core, abi: iTrustPokerAbi, functionName: 'grantSpent', args: [this.grant.signed.grantId] }) as Promise<bigint>,
        pc.readContract({ address: this.core, abi: iTrustPokerAbi, functionName: 'grantRevoked', args: [this.wallet.address, this.grant.signed.grantId] }) as Promise<boolean>,
      ]);
      this.grant = { ...this.grant, spent, revoked };
    }
  }

  /** The grant covers a lock of `amount` now (not expired, not revoked, budget left). */
  async grantCovers(amount: bigint): Promise<boolean> {
    if (!this.grant || !this.key) return false;
    await this.refresh();
    const g = this.grant;
    const now = (await this.clients.publicClient.getBlock()).timestamp;
    return !g.revoked && g.signed.grant.session.toLowerCase() === this.key.address.toLowerCase() && g.signed.grant.expiry > now + GRANT_RENEW_MARGIN && g.spent + amount <= g.signed.grant.maxLock;
  }

  /** Step 3: signs a new grant (one owner signature). `budget` overrides the default maxLock. */
  async signNewGrant(opts: { budget?: bigint; lock?: bigint } = {}): Promise<SignedGrant> {
    if (!this.key) throw new Error('session key not derived yet');
    if (opts.lock && opts.lock > this.largestBuyIn) this.stored.largestBuyIn = opts.lock.toString();
    const now = (await this.clients.publicClient.getBlock()).timestamp;
    const grant = defaultGrant({
      owner: this.wallet.address,
      session: this.key.address,
      now,
      largestBuyIn: this.largestBuyIn,
      ...(opts.budget !== undefined ? { maxLock: opts.budget } : {}),
    });
    const signed = await signGrant(this.wallet.owner, this.chainId, this.core, grant);
    this.grant = { signed, spent: 0n, revoked: false };
    const g = signed.grant;
    this.stored.grant = {
      grant: { owner: g.owner, session: g.session, tableId: String(g.tableId), maxLock: String(g.maxLock), expiry: String(g.expiry), salt: String(g.salt) },
      signature: signed.signature,
      grantId: signed.grantId,
    };
    await this.persist();
    return signed;
  }

  /** Step 4: the proposed top-up (null when the session already holds enough). */
  gasProposal() {
    if (!this.key) return null;
    return gasFundingProposal({ owner: this.wallet.address, session: this.key.address, sessionBalance: this.gas, budget: this.budget });
  }

  get gasLow(): boolean {
    return this.gas < this.budget.min;
  }

  /** Forgets this device's master secret and session state for this owner (sign out). */
  async forgetDevice(): Promise<void> {
    if (this.masterBackup === 'needed') throw new Error('the master key of this device has no backup yet: save it first (setup step 4)');
    await forgetMaster(masterScope(this.chainId, this.core, this.wallet.address));
    await kvDelete('state', this.storeKey);
    this.master = null;
    this.key = null;
    this.grant = null;
  }

  /**
   * Sends the session key's gas back to the owner: everything but the transfer's fee (a little
   * margin stays, as the fee is paid at maxFeePerGas). Null when there is nothing worth sending.
   */
  async sweepToOwner(): Promise<Hex | null> {
    if (!this.key) return null;
    const pc = this.clients.publicClient;
    const balance = await pc.getBalance({ address: this.key.address });
    const chainId = pc.chain.id;
    const fees = policyFees(chainId, (await pc.getBlock({ blockTag: 'latest' })).baseFeePerGas) ?? (await pc.estimateFeesPerGas());
    const fee = 21_000n * fees.maxFeePerGas;
    const value = balance - (fee * 12n) / 10n;
    if (value <= 0n) return null;
    const hash = await sendNative(pc, this.sessionWallet(), this.wallet.address, value);
    await this.refresh();
    return hash;
  }

  /** Sends the top-up from the owner wallet (one prompt for browser wallets). */
  async fund(): Promise<Hex | null> {
    await this.refresh();
    const p = this.gasProposal();
    if (!p) return null;
    const hash = await sendNative(this.clients.publicClient, this.wallet.client, p.to, p.value);
    await this.refresh();
    return hash;
  }

  /**
   * Step 5: moves the owner's seats at `tableIds` to session key k+1 (setOperator with the new
   * key's consent, one owner transaction per table), then makes k+1 the current key.
   */
  async rotate(tableIds: readonly bigint[]): Promise<void> {
    if (!this.master) throw new Error('master key not unlocked');
    const k = BigInt(this.stored.k);
    for (const tableId of tableIds) {
      const { next, consent } = await rotateSession(this.master, this.scope, tableId, k);
      const r = await sendContractTx(this.clients.publicClient, this.wallet.client, {
        address: this.core,
        abi: iTrustPokerAbi,
        functionName: 'setOperator',
        args: [tableId, next.address, consent],
      } as never);
      if (r.status !== 'success') throw new Error(`setOperator on table ${tableId} reverted`);
    }
    this.stored.k = Number(k + 1n);
    this.key = sessionKey(this.master, this.scope, k + 1n);
    this.grant = null;
    delete this.stored.grant;
    await this.persist();
    await this.refresh();
  }

  async revokeGrant(grantId: Hex): Promise<void> {
    const r = await sendContractTx(this.clients.publicClient, this.wallet.client, {
      address: this.core,
      abi: iTrustPokerAbi,
      functionName: 'revokeGrant',
      args: [grantId],
    } as never);
    if (r.status !== 'success') throw new Error('revokeGrant reverted');
    if (this.grant?.signed.grantId === grantId) {
      this.grant = { ...this.grant, revoked: true };
    }
  }
}
