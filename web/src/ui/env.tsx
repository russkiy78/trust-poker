// SPDX-License-Identifier: MIT OR Apache-2.0
// Application environment: deployment, viem clients, snapshot source (chain or mock),
// prover worker, tab identity (sessionStorage) and transaction sending.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Address } from 'viem';
import { iTrustPokerAbi } from '@trust-poker/core';
import { tokenBankAbi, testDollarAbi, depositChips, parseNetwork, registerNetwork } from '@trust-poker/core';
import { chipsToUnits, dollarsInput } from '@trust-poker/core';
import { identityFor, PLAYER_COUNT, type Identity } from '@trust-poker/core';
import { isLocalChain } from '@trust-poker/core';
import { makeClients, walletFor, type Clients } from '@trust-poker/core';
import { ANVIL_CHAIN_ID, DEFAULT_RPC, loadDeployment, type DeploymentStatus } from '@trust-poker/core';
import { MockSource } from '@trust-poker/core';
import { ChainSource, type SnapshotSource } from '@trust-poker/core';
import { sendContractTx, TxRevertedError, type TxResult } from '@trust-poker/core';
import { HandState, ZERO_ADDRESS } from '@trust-poker/core';
import { deriveMasterSecret } from '@trust-poker/core';
import { WorkerProver } from '@trust-poker/core';
import { log } from './log';

const IDENTITY_KEY = 'trust-poker.identity';

function readIdentityIndex(): number {
  try {
    const v = Number(sessionStorage.getItem(IDENTITY_KEY));
    return Number.isInteger(v) && v >= 1 && v <= PLAYER_COUNT ? v : 1;
  } catch {
    return 1;
  }
}

export interface Env {
  deployment: DeploymentStatus | null;
  reloadDeployment(): void;
  clients: Clients;
  chainId: number;
  rpcUrl: string;
  /** null while checking; false if the RPC does not answer. */
  rpcOk: boolean | null;
  /** Core address, or null in mock mode. */
  core: Address | null;
  source: SnapshotSource;
  mock: boolean;
  mockState: HandState;
  setMockState(s: HandState): void;
  /** Σ-protocol and shuffle proofs in a Web Worker (PROTOCOL §2); nothing is downloaded. */
  prover: WorkerProver;
  identity: Identity;
  setIdentityIndex(i: number): void;
  /** Master secret of the identity for (chainId, core) (§11); mock mode uses core = 0x0. */
  master: Uint8Array | null;
  /**
   * Sends a core transaction signed by the identity's signer; logs it. Reverts named in
   * `harmless` (e.g. WrongState of a settle race between tabs, TEST_UI §5) are logged as harmless.
   */
  sendCore(functionName: string, args: readonly unknown[], label?: string, harmless?: readonly string[]): Promise<TxResult>;
  /**
   * TokenBank deposit signed by the identity's owner (permit + depositWithPermit; the local TestDollar it lacks is minted first):
   * buys `chips` chips for chips × 0.01 TestDollar (PROTOCOL §3.1). Local anvil only, like sendCore.
   */
  deposit(chips: bigint): Promise<TxResult>;
  /** TokenBank.withdraw(to, chips) signed by the identity's owner: free chips → TestDollars at `to`. Local anvil only. */
  withdraw(to: Address, chips: bigint): Promise<TxResult>;
}

const EnvContext = createContext<Env | null>(null);

export function useEnv(): Env {
  const env = useContext(EnvContext);
  if (!env) throw new Error('useEnv outside EnvProvider');
  return env;
}

const prover = new WorkerProver();

export function EnvProvider({ children }: { children: ReactNode }) {
  const [deployment, setDeployment] = useState<DeploymentStatus | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [identityIndex, setIdentityIndexState] = useState(readIdentityIndex);
  const [mockState, setMockState] = useState<HandState>(HandState.Idle);
  const [rpcOk, setRpcOk] = useState<boolean | null>(null);
  const [master, setMaster] = useState<Uint8Array | null>(null);

  useEffect(() => {
    let live = true;
    void loadDeployment().then((d) => live && setDeployment(d));
    return () => {
      live = false;
    };
  }, [reloadTick]);

  const file = deployment && deployment.kind !== 'missing' ? deployment.file : null;
  const chainId = file?.chainId ?? ANVIL_CHAIN_ID;
  const rpcUrl = file?.rpcUrl ?? DEFAULT_RPC;
  const clients = useMemo(() => makeClients(chainId, rpcUrl), [chainId, rpcUrl]);
  const core = deployment?.kind === 'deployed' ? deployment.file.core : null;
  const identity = useMemo(() => identityFor(identityIndex), [identityIndex]);

  // The mock source reads the developer-selected state through a ref.
  const mockStateRef = useRef(mockState);
  mockStateRef.current = mockState;
  const source = useMemo<SnapshotSource>(() => {
    if (deployment?.kind === 'deployed') {
      return new ChainSource(clients.publicClient, deployment.file.core, BigInt(deployment.file.deployBlock ?? 0));
    }
    const owners = [identityFor(1).owner.address, identityFor(2).owner.address] as const;
    return new MockSource(owners, () => mockStateRef.current);
  }, [deployment, clients]);

  useEffect(() => {
    if (deployment === null) return; // wait for deployment.json to pick the RPC
    let live = true;
    setRpcOk(null);
    const check = () =>
      clients.publicClient.getChainId().then(
        (id) => live && setRpcOk(id === chainId),
        () => live && setRpcOk(false),
      );
    void check();
    const t = setInterval(check, 5000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [clients, chainId, deployment]);

  // The prover worker starts and derives the shuffle commitment key before the first round.
  useEffect(() => {
    void prover.warmup().catch((e: Error) => log.add({ kind: 'error', text: `prover warmup: ${e.message}` }));
  }, []);

  // Master secret (§11): EIP-712 MasterKey signature of the owner, twice, compared.
  useEffect(() => {
    let live = true;
    setMaster(null);
    void deriveMasterSecret(identity.owner, BigInt(chainId), core ?? ZERO_ADDRESS).then(
      (s) => live && setMaster(s),
      (e: Error) => log.add({ kind: 'error', text: `master secret: ${e.message}` }),
    );
    return () => {
      live = false;
    };
  }, [identity, chainId, core]);

  const setIdentityIndex = useCallback((i: number) => {
    try {
      sessionStorage.setItem(IDENTITY_KEY, String(i));
    } catch {
      // sessionStorage unavailable: identity lasts until reload
    }
    setIdentityIndexState(i);
  }, []);

  const send = useCallback(
    async (
      to: Address,
      abi: typeof iTrustPokerAbi | typeof tokenBankAbi,
      functionName: string,
      args: readonly unknown[],
      label: string,
      harmless: readonly string[] = [],
      /** Sign with the owner, not the signer. */
      byOwner = false,
    ) => {
      const id = log.add({ kind: 'tx', text: `${label} …`, status: 'pending' });
      try {
        const wallet = walletFor(clients, byOwner ? identity.owner : identity.signer);
        const r = await sendContractTx(clients.publicClient, wallet, { address: to, abi, functionName, args } as never);
        log.update(id, { text: `${label} ${r.hash.slice(0, 10)}`, status: r.status, gasUsed: r.gasUsed });
        return r;
      } catch (e) {
        if (e instanceof TxRevertedError && harmless.includes(e.errorName)) {
          log.update(id, { text: `${label}: ${e.errorName} (another tab was first)`, status: 'harmless' });
          throw e;
        }
        const msg = e instanceof TxRevertedError ? `reverted: ${e.message}` : (e as Error).message.split('\n')[0];
        log.update(id, { text: `${label}: ${msg}`, status: 'failed' });
        throw e;
      }
    },
    [clients, identity],
  );

  const sendCore = useCallback(
    (functionName: string, args: readonly unknown[], label?: string, harmless?: readonly string[]) => {
      if (!core) return Promise.reject(new Error('no deployed core (mock mode)'));
      if (!isLocalChain(chainId)) return Promise.reject(new Error(`chain ${chainId} is not the local anvil: the test UI sends transactions on the local anvil only`));
      return send(core, iTrustPokerAbi, functionName, args, label ?? functionName, harmless);
    },
    [core, send, chainId],
  );

  const deposit = useCallback(
    async (chips: bigint): Promise<TxResult> => {
      if (chips <= 0n) throw new Error('deposit: the amount must be positive');
      if (deployment?.kind !== 'deployed') throw new Error('no deployed bank (mock mode)');
      if (!isLocalChain(chainId)) throw new Error(`chain ${chainId} is not the local anvil: the test UI sends transactions on the local anvil only`);
      // The local network profile (deployment.json): the TestDollar and its permit domain.
      const net = registerNetwork(parseNetwork(deployment.file.network, 'deployment.json network'));
      const pc = clients.publicClient;
      const owner = identity.owner.address;
      const wallet = walletFor(clients, identity.owner);
      const id = log.add({ kind: 'tx', text: `TokenBank deposit $${dollarsInput(chips)} …`, status: 'pending' });
      try {
        // The local TestDollar: anyone may mint what the owner lacks.
        const need = chipsToUnits(chips, net.money.decimals);
        const have = (await pc.readContract({ address: net.money.token, abi: testDollarAbi, functionName: 'balanceOf', args: [owner] })) as bigint;
        if (have < need) await sendContractTx(pc, wallet, { address: net.money.token, abi: testDollarAbi, functionName: 'mint', args: [owner, need - have] });
        const r = await depositChips({ publicClient: pc, wallet, bank: deployment.file.bank, money: net.money, chips });
        log.update(id, { text: `TokenBank ${r.usedPermit ? 'depositWithPermit' : 'deposit'} $${dollarsInput(chips)} ${r.deposit.hash.slice(0, 10)}`, status: r.deposit.status, gasUsed: r.deposit.gasUsed });
        return r.deposit;
      } catch (e) {
        log.update(id, { text: `deposit: ${(e as Error).message.split('\n')[0]}`, status: 'failed' });
        throw e;
      }
    },
    [deployment, chainId, clients, identity],
  );

  const withdraw = useCallback(
    (to: Address, chips: bigint) => {
      if (deployment?.kind !== 'deployed') return Promise.reject(new Error('no deployed bank (mock mode)'));
      if (!isLocalChain(chainId)) return Promise.reject(new Error(`chain ${chainId} is not the local anvil: the test UI sends transactions on the local anvil only`));
      return send(deployment.file.bank, tokenBankAbi, 'withdraw', [to, chips], `TokenBank.withdraw $${dollarsInput(chips)} → ${to.slice(0, 6)}…${to.slice(-4)}`, [], true);
    },
    [deployment, send, chainId],
  );

  const env: Env = {
    deployment,
    reloadDeployment: () => setReloadTick((t) => t + 1),
    clients,
    chainId,
    rpcUrl,
    rpcOk,
    core,
    source,
    mock: source.kind === 'mock',
    mockState,
    setMockState,
    prover,
    identity,
    setIdentityIndex,
    master,
    sendCore,
    deposit,
    withdraw,
  };
  return <EnvContext.Provider value={env}>{children}</EnvContext.Provider>;
}
