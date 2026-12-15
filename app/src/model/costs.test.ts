// SPDX-License-Identifier: MIT OR Apache-2.0
// Gas amounts for people (costs.ts): in dollars at the gas token's price once it is known.
import { describe, expect, it } from 'vitest';
import type { NetworkInfo } from '../port/port';
import { ACTION_GAS, feeOf, formatGas, formatUsd, networkVars } from './costs';

const plasma = (gasUsd: number | null): NetworkInfo =>
  ({
    name: 'Plasma Testnet',
    gas: { symbol: 'XPL', decimals: 18 },
    money: { symbol: 'USDC', decimals: 6, token: '0x', sharesNativeBalance: false },
    gasPrice: 10_000_007n,
    gasUsd,
  }) as unknown as NetworkInfo;
/** A synthetic chain whose gas token is its dollar token (money.sharesNativeBalance). */
const dollarGas = { ...plasma(null), gas: { symbol: 'USDC', decimals: 18 }, money: { symbol: 'USDC', decimals: 6, token: '0x', sharesNativeBalance: true } } as NetworkInfo;
const xpl = (s: string) => BigInt(Math.round(Number(s) * 1e9)) * 10n ** 9n;

describe('gas amounts in dollars', () => {
  it('dollars: cents from a cent up, two significant digits below', () => {
    expect(formatUsd(0, 'en-US')).toBe('$0.00');
    expect(formatUsd(1.234, 'en-US')).toBe('$1.23');
    expect(formatUsd(0.0469, 'en-US')).toBe('$0.05');
    expect(formatUsd(0.00089, 'en-US')).toBe('$0.00089');
    expect(formatUsd(0.0000011234, 'en-US')).toBe('$0.0000011');
    expect(formatUsd(1e-12, 'en-US')).toBe('< $0.000000001');
    expect(formatUsd(0.00089, 'ru-RU')).toMatch(/^0,00089\s\$$/);
  });

  it('with the price known: costs in dollars, balances with the token, wallet prompts token first', () => {
    const n = plasma(0.047);
    expect(formatGas(xpl('0.019'), n, 'en-US')).toBe('$0.00089');
    expect(formatGas(xpl('0.019'), n, 'en-US', 'both')).toBe('$0.00089 (0.019 XPL)');
    expect(formatGas(xpl('0.003'), n, 'en-US', 'token')).toBe('0.003 XPL (≈ $0.00014)');
    expect(formatGas(0n, n, 'en-US', 'token')).toBe('0 XPL');
    // A hand to showdown for one player at the testnet's fees: 6.5M gas × ~1e7 wei.
    expect(feeOf(ACTION_GAS.handMax, n, 'en-US')).toBe('$0.0000031');
    expect(networkVars(plasma(0.04693), 0n, 'en-US').gasUsd).toBe('$0.0469');
    expect(networkVars(n, xpl('0.003'), 'en-US')).toMatchObject({ gasUsd: '$0.047', sessionGas: '0.003 XPL (≈ $0.00014)', costHandPreflop: '$0.0000011' });
  });

  it('without a price: the token; where the gas token is the dollar: dollars', () => {
    expect(formatGas(xpl('0.019'), plasma(null), 'en-US', 'both')).toBe('0.019 XPL');
    expect(networkVars(plasma(null), 0n, 'en-US').gasUsd).toBe('…');
    expect(formatGas(xpl('0.5'), dollarGas, 'en-US', 'both')).toBe('$0.50');
    expect(formatGas(xpl('0.0004'), dollarGas, 'en-US')).toBe('< $0.001');
  });
});
