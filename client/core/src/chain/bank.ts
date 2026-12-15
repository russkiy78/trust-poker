// SPDX-License-Identifier: MIT OR Apache-2.0
// Buying chips (docs/PROTOCOL.md §3.1, docs/CLIENT.md §3.3): the owner moves the network's dollar
// token into TokenBank. With an EIP-2612 token whose domain matches the profile, one signature
// and one transaction (`depositWithPermit`); otherwise `approve` (if the allowance is short) and
// `deposit`. Used by the app, the bots, the e2e and live tests alike.
import {
  erc20Abi,
  hashDomain,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type TypedDataDomain,
  type WalletClient,
} from 'viem';
import { parseSignature } from 'viem';
import { tokenBankAbi } from './abi/TokenBank';
import { chipsToUnits } from './money';
import type { DollarToken } from './network';
import { sendContractTx, type SendOptions, type TxResult } from './tx';

/** EIP-2612 parts of a dollar token (USDC, USDT0, TestDollar). */
export const permitAbi = [
  { type: 'function', name: 'nonces', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'DOMAIN_SEPARATOR', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
] as const;

/** The EIP-712 domain of `token`'s permit, if the profile names one and it matches DOMAIN_SEPARATOR. */
export async function permitDomain(publicClient: PublicClient<Transport, Chain>, money: DollarToken): Promise<TypedDataDomain | null> {
  if (!money.permit) return null;
  const domain: TypedDataDomain = { name: money.permit.name, version: money.permit.version, chainId: publicClient.chain.id, verifyingContract: money.token };
  try {
    const onChain = await publicClient.readContract({ address: money.token, abi: permitAbi, functionName: 'DOMAIN_SEPARATOR' });
    const expected = hashDomain({
      domain: { name: money.permit.name, version: money.permit.version, chainId: BigInt(publicClient.chain.id), verifyingContract: money.token },
      types: { EIP712Domain: eip712DomainFields },
    });
    return onChain.toLowerCase() === expected.toLowerCase() ? domain : null;
  } catch {
    return null;
  }
}

const eip712DomainFields = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
] as const;

/** EIP-2612 Permit typed data: `owner` lets `spender` pull `value` until `deadline`. */
export function permitTypedData(domain: TypedDataDomain, owner: Address, spender: Address, value: bigint, nonce: bigint, deadline: bigint) {
  return {
    domain,
    types: {
      Permit: [
        { name: 'owner', type: 'address' },
        { name: 'spender', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'Permit' as const,
    message: { owner, spender, value, nonce, deadline },
  };
}

export interface DepositArgs {
  publicClient: PublicClient<Transport, Chain>;
  wallet: WalletClient<Transport, Chain, Account>;
  bank: Address;
  money: DollarToken;
  chips: bigint;
  /** Use permit when available (default true). */
  permit?: boolean;
  /** Permit validity (default 1 hour). */
  deadlineSeconds?: bigint;
  opts?: SendOptions;
  /** Called before each wallet interaction (UI: "confirm in your wallet"). */
  onStep?: (step: 'permit' | 'approve' | 'deposit') => void;
}

/**
 * Deposits `chips` for the wallet's account. Returns the deposit's result (and the approval's, if
 * one was needed). A permit signature costs no gas; the fallback costs one extra transaction.
 */
export async function depositChips(a: DepositArgs): Promise<{ deposit: TxResult; approve?: TxResult; usedPermit: boolean }> {
  const owner = a.wallet.account.address;
  const value = chipsToUnits(a.chips, a.money.decimals);
  const domain = a.permit === false ? null : await permitDomain(a.publicClient, a.money);
  if (domain) {
    const nonce = await a.publicClient.readContract({ address: a.money.token, abi: permitAbi, functionName: 'nonces', args: [owner] });
    const now = (await a.publicClient.getBlock({ blockTag: 'latest' })).timestamp;
    const deadline = now + (a.deadlineSeconds ?? 3600n);
    a.onStep?.('permit');
    const sig: Hex = await a.wallet.signTypedData({ account: a.wallet.account, ...permitTypedData(domain, owner, a.bank, value, nonce, deadline) } as never);
    const { r, s, v, yParity } = parseSignature(sig);
    a.onStep?.('deposit');
    const deposit = await sendContractTx(
      a.publicClient,
      a.wallet,
      { address: a.bank, abi: tokenBankAbi, functionName: 'depositWithPermit', args: [a.chips, deadline, Number(v ?? BigInt(27 + (yParity ?? 0))), r, s] },
      a.opts,
    );
    return { deposit, usedPermit: true };
  }
  let approve: TxResult | undefined;
  const allowance = await a.publicClient.readContract({ address: a.money.token, abi: erc20Abi, functionName: 'allowance', args: [owner, a.bank] });
  if (allowance < value) {
    a.onStep?.('approve');
    approve = await sendContractTx(a.publicClient, a.wallet, { address: a.money.token, abi: erc20Abi, functionName: 'approve', args: [a.bank, value] }, a.opts);
  }
  a.onStep?.('deposit');
  const deposit = await sendContractTx(a.publicClient, a.wallet, { address: a.bank, abi: tokenBankAbi, functionName: 'deposit', args: [a.chips] }, a.opts);
  return { deposit, approve, usedPermit: false };
}
