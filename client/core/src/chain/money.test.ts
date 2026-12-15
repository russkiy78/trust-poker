// SPDX-License-Identifier: MIT OR Apache-2.0
import { describe, expect, it } from 'vitest';
import { chipUnit, chipsToUnits, dollarsInput, parseDollars, unitsToChips } from './money';

describe('money (PROTOCOL §3.1: one chip = 0.01 of the dollar token)', () => {
  it('converts chips and token units for 6- and 18-decimal tokens', () => {
    expect(chipUnit(6)).toBe(10n ** 4n); // USDC, USDT0
    expect(chipsToUnits(1250n, 6)).toBe(12_500_000n); // $12.50
    expect(unitsToChips(1_000_000n, 6)).toBe(100n);
    expect(unitsToChips(9_999n, 6)).toBe(0n);
    expect(chipUnit(18)).toBe(10n ** 16n);
    expect(chipsToUnits(1250n, 18)).toBe(125n * 10n ** 17n);
    expect(() => chipUnit(1)).toThrow(/cent/);
  });

  it('parses typed dollar amounts', () => {
    expect(parseDollars('12')).toBe(1200n);
    expect(parseDollars('12.5')).toBe(1250n);
    expect(parseDollars('12,50')).toBe(1250n);
    expect(parseDollars('$1 000.05')).toBe(100005n);
    expect(parseDollars('1,250')).toBe(125000n);
    expect(parseDollars('1,250.5')).toBe(125050n);
    expect(parseDollars('1,25')).toBe(125n);
    expect(parseDollars('.5')).toBe(50n);
    expect(parseDollars('0')).toBe(0n);
    for (const bad of ['', '.', '1.234', '-1', 'abc', '1.2.3']) expect(parseDollars(bad)).toBeNull();
  });

  it('formats amounts for inputs', () => {
    expect(dollarsInput(1250n)).toBe('12.50');
    expect(dollarsInput(1200n)).toBe('12');
    expect(dollarsInput(5n)).toBe('0.05');
    expect(parseDollars(dollarsInput(123456n))).toBe(123456n);
  });
});
