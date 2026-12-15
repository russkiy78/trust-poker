// SPDX-License-Identifier: MIT OR Apache-2.0
// Errors and retry periods shared by the engine and the table runners.
import type { Hex } from 'viem';

/** The owner lacks the dollars for a bot's chips (fund the address from the faucet). */
export class LowFundsError extends Error {}

/** A transaction that was mined but reverted (its simulation passed: usually a lost race). */
export class OnChainRevertError extends Error {
  constructor(
    readonly functionName: string,
    readonly hash: Hex,
  ) {
    super(`${functionName} reverted on chain (${hash})`);
  }
}

/** A bot whose owner lacks the dollars for its chips tries to join again after this long. */
export const LOW_FUNDS_RETRY_MS = 10 * 60_000;
/** ...and says so at most this often. */
export const LOW_FUNDS_WARN_MS = 30 * 60_000;
