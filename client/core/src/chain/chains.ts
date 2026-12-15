// SPDX-License-Identifier: MIT OR Apache-2.0
// Chain identity. Everything network-specific (fees, RPC limits, the dollar token, gas budgets,
// the viem chain definition) comes from the network profile in config.json (./network.ts); the
// only chain this module names is the local anvil, which the test UI and the e2e tests use.

export const ANVIL_CHAIN_ID = 31337;

/** Chains the test UI may send transactions to without further configuration. */
export function isLocalChain(chainId: number): boolean {
  return chainId === ANVIL_CHAIN_ID;
}
