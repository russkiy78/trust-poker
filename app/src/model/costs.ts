// SPDX-License-Identifier: MIT OR Apache-2.0
// What things cost, for any network: the gas of each action, measured
// on chain, times the network's current gas price (base fee + the profile's tip, NetworkInfo.gasPrice),
// shown in dollars: directly where the gas token is the dollar token, else at the gas
// token's market price read once per load (NetworkInfo.gasUsd), and in the
// token's own unit (XPL on Plasma) while that price is unknown. The numbers do not depend on the stakes.
import type { NetworkInfo } from '../port/port';

/**
 * Gas per action (docs/ARCHITECTURE.md §10 and live hands; rounded up a little).
 */
export const ACTION_GAS = {
  /** createTable: 329k without a name (gas suite); a short name adds one slot. */
  createTable: 350_000n,
  /** Extra gas of a table's first hand, both players together (fresh storage slots): ≈ 0.95M. */
  firstHand: 1_000_000n,
  /** join with a real key proof (first seat ≈ 459k). */
  join: 470_000n,
  /** One hand, one player: ≈ 2.4M if it ends before the flop, up to ≈ 6M to showdown (last shuffler). */
  handMin: 2_400_000n,
  handMax: 6_500_000n,
  /** topUp, leaveTable: ≈ 90k. */
  topUp: 100_000n,
  leave: 100_000n,
  /** depositWithPermit ≈ 100k (approve + deposit ≈ 150k); withdraw ≈ 60k. */
  money: 120_000n,
  /** NameRegistry.setName ≈ 90k. */
  name: 100_000n,
} as const;

/** Dollar format options: "$" in every language ("12,50 $", not "12,50 US$" or "US$12.50"). */
export const USD = { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol' } as const satisfies Intl.NumberFormatOptions;

/** The gas token is the dollar token: money and gas share one balance (`money.sharesNativeBalance`). */
export const gasIsDollar = (net: NetworkInfo): boolean => net.money.sharesNativeBalance;

/**
 * How a gas-token amount reads once its dollar price is known: 'usd' for what things cost
 * ("$0.0000011"), 'both' for balances and what to get from a faucet ("$0.00089 (0.019 XPL)"),
 * 'token' for what a wallet prompt shows, which is the token ("0.003 XPL (≈ $0.00014)").
 */
export type GasFmt = 'usd' | 'both' | 'token';

/**
 * Dollars for people: two decimals from a cent up ("$0.05"), below that two significant digits
 * ("$0.0000011") down to a billionth of a dollar ("< $0.000000001").
 */
export function formatUsd(value: number, locale: string): string {
  const cur = (o: Intl.NumberFormatOptions) => new Intl.NumberFormat(locale, { ...USD, ...o });
  if (value === 0) return cur({}).format(0);
  if (value < 1e-9) return `< ${cur({ maximumFractionDigits: 9 }).format(1e-9)}`;
  if (value >= 0.01) return cur({ minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
  return cur({ maximumSignificantDigits: 2, maximumFractionDigits: 12 }).format(value);
}

/** The token amount and symbol with up to three significant digits ("0.0000025 XPL"). */
function formatToken(wei: bigint, net: NetworkInfo, locale: string): string {
  const value = Number(wei) / 10 ** net.gas.decimals;
  const sym = net.gas.symbol;
  if (wei === 0n) return `0 ${sym}`;
  if (value < 1e-9) return `< ${new Intl.NumberFormat(locale, { maximumFractionDigits: 9 }).format(1e-9)} ${sym}`;
  const nf = value >= 1 ? new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }) : new Intl.NumberFormat(locale, { maximumSignificantDigits: 3, maximumFractionDigits: 12 });
  return `${nf.format(value)} ${sym}`;
}

/**
 * A gas-token amount for people: dollars where the gas token is the dollar ("$0.005"; below a
 * tenth of a cent "< $0.001"); at the known dollar price of the gas token as `mode` says; else the
 * token amount ("0.0000025 XPL").
 */
export function formatGas(wei: bigint, net: NetworkInfo, locale: string, mode: GasFmt = 'usd'): string {
  const value = Number(wei) / 10 ** net.gas.decimals;
  if (gasIsDollar(net)) {
    if (wei === 0n) return new Intl.NumberFormat(locale, USD).format(0);
    if (value < 0.001) return `< ${new Intl.NumberFormat(locale, { ...USD, maximumFractionDigits: 3 }).format(0.001)}`;
    const digits = value < 0.01 ? 3 : 2;
    return new Intl.NumberFormat(locale, { ...USD, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
  }
  const token = formatToken(wei, net, locale);
  if (net.gasUsd === null || !(net.gasUsd > 0)) return token;
  const usd = formatUsd(value * net.gasUsd, locale);
  if (mode === 'usd') return usd;
  if (wei === 0n) return token;
  return mode === 'both' ? `${usd} (${token})` : `${token} (≈ ${usd})`;
}

/** The fee of `gas` units at the current price ("…" while the price is unknown). */
export function feeOf(gas: bigint, net: NetworkInfo, locale: string): string {
  return net.gasPrice > 0n ? formatGas(gas * net.gasPrice, net, locale) : '…';
}

/**
 * Default variables of every text (i18n `t`): the network, the dollar token and the gas token by
 * name, and the costs of the actions at the current price.
 */
export function networkVars(net: NetworkInfo, sessionGasTarget: bigint, locale: string): Record<string, string> {
  const fee = (g: bigint) => feeOf(g, net, locale);
  return {
    network: net.name,
    money: net.money.symbol,
    gas: net.gas.symbol,
    costCreate: fee(ACTION_GAS.createTable),
    costFirstHand: fee(ACTION_GAS.firstHand),
    costJoin: fee(ACTION_GAS.join),
    costHand: net.gasPrice > 0n ? `${fee(ACTION_GAS.handMin)} – ${fee(ACTION_GAS.handMax)}` : '…',
    costHandPreflop: fee(ACTION_GAS.handMin),
    costTopUp: fee(ACTION_GAS.topUp),
    costLeave: fee(ACTION_GAS.leave),
    costMoney: fee(ACTION_GAS.money),
    costName: fee(ACTION_GAS.name),
    sessionGas: sessionGasTarget > 0n ? formatGas(sessionGasTarget, net, locale, 'token') : '…',
    // The price itself with three significant digits ($0.0469), not rounded to cents.
    gasUsd: net.gasUsd !== null && net.gasUsd > 0 ? new Intl.NumberFormat(locale, { ...USD, maximumSignificantDigits: 3 }).format(net.gasUsd) : '…',
  };
}
