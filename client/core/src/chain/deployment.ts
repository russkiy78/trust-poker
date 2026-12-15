// SPDX-License-Identifier: MIT OR Apache-2.0
// /deployment.json, written by web/scripts/dev.sh (scripts/write-deployment.mjs)
// after `forge script contracts/script/Deploy.s.sol` on the local anvil.
import type { Address } from 'viem';

export interface DeploymentFile {
  /** 'deployed': contracts are live. 'no-contracts': anvil runs, nothing deployed yet. */
  status: 'deployed' | 'no-contracts';
  chainId: number;
  rpcUrl: string;
  /** Reason shown in the UI when status is 'no-contracts'. */
  message?: string;
  core?: Address;
  bank?: Address;
  /** The dollar token the bank is bound to (TestDollar on anvil). */
  token?: Address;
  /** The network profile block (networks/anvil.json with the token), parsed by chain/network.ts. */
  network?: unknown;
  /** Block of the deployment (lower bound for event queries). */
  deployBlock?: number;
  /** Table created by Deploy.s.sol with CREATE_TABLE=true (public heads-up, SB 5 / BB 10). */
  defaultTableId?: number;
  /** Every contract created by the deploy script, by name. */
  contracts?: Record<string, Address>;
  writtenAt?: string;
}

export type DeploymentStatus =
  | { kind: 'deployed'; file: DeploymentFile & { core: Address; bank: Address } }
  | { kind: 'no-contracts'; file: DeploymentFile }
  | { kind: 'missing'; reason: string };

export function parseDeployment(json: unknown): DeploymentStatus {
  const f = json as Partial<DeploymentFile> | null;
  if (!f || typeof f !== 'object' || typeof f.rpcUrl !== 'string' || typeof f.chainId !== 'number') {
    return { kind: 'missing', reason: 'deployment.json is malformed' };
  }
  const file = f as DeploymentFile;
  if (file.status === 'deployed' && file.core && file.bank) {
    return { kind: 'deployed', file: { ...file, core: file.core, bank: file.bank } };
  }
  return { kind: 'no-contracts', file };
}

export async function loadDeployment(): Promise<DeploymentStatus> {
  try {
    const res = await fetch('/deployment.json', { cache: 'no-store' });
    if (!res.ok) return { kind: 'missing', reason: `/deployment.json: HTTP ${res.status} (start with web/scripts/dev.sh)` };
    return parseDeployment(await res.json());
  } catch (e) {
    return { kind: 'missing', reason: `cannot load /deployment.json: ${(e as Error).message}` };
  }
}

/** Default RPC when no deployment.json exists (anvil default port). */
export const DEFAULT_RPC = 'http://127.0.0.1:8545';
export { ANVIL_CHAIN_ID } from './chains';
