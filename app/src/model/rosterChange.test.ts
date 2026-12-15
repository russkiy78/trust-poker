// SPDX-License-Identifier: MIT OR Apache-2.0
import { describe, expect, it } from 'vitest';
import { rosterChange, rosterChangeKind } from './rosterChange';

const A = '0x' + 'a'.repeat(40);
const B = '0x' + 'b'.repeat(40);
const C = '0x' + 'c'.repeat(40);
const EMPTY = '0x' + '0'.repeat(40);

describe('who changed between two hands (CLIENT §5b)', () => {
  it('the same participants: nothing to explain', () => {
    expect(rosterChange({ 0: A, 3: B }, { 0: A, 3: B.toUpperCase().replace('0X', '0x') }, [A, EMPTY, EMPTY, B])).toBeNull();
  });

  it('a player joined', () => {
    const c = rosterChange({ 0: A, 3: B }, { 0: A, 3: B, 5: C }, [A, EMPTY, EMPTY, B, EMPTY, C])!;
    expect(c).toEqual({ joined: 1, left: 0, satOut: 0 });
    expect(rosterChangeKind(c)).toBe('joined');
  });

  it('a player left the table: the seat is empty now', () => {
    const c = rosterChange({ 0: A, 3: B, 5: C }, { 0: A, 3: B }, [A, EMPTY, EMPTY, B, EMPTY, EMPTY])!;
    expect(c).toEqual({ joined: 0, left: 1, satOut: 0 });
    expect(rosterChangeKind(c)).toBe('left');
  });

  it('a player sits this hand out: still seated, not in the hand', () => {
    const c = rosterChange({ 0: A, 3: B, 5: C }, { 0: A, 3: B }, [A, EMPTY, EMPTY, B, EMPTY, C])!;
    expect(c).toEqual({ joined: 0, left: 0, satOut: 1 });
    expect(rosterChangeKind(c)).toBe('satOut');
  });

  it('a seat taken over by someone else, or several changes: "players changed"', () => {
    const swap = rosterChange({ 0: A, 3: B }, { 0: A, 3: C }, [A, EMPTY, EMPTY, C])!;
    expect(swap).toEqual({ joined: 1, left: 1, satOut: 0 });
    expect(rosterChangeKind(swap)).toBe('changed');
    const two = rosterChange({ 0: A }, { 0: A, 3: B, 5: C }, [A, EMPTY, EMPTY, B, EMPTY, C])!;
    expect(rosterChangeKind(two)).toBe('changed');
  });
});
