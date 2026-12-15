// SPDX-License-Identifier: MIT OR Apache-2.0
// @trust-poker/core/node — Node-only additions (headless table driver). The in-thread prover,
// `LocalProver`, is in the main entry.
export * from './index';
export { Driver, passive, type BetDecision, type BetPolicy, type DecodedEvent, type DriverPlayer } from './e2e/driver';
