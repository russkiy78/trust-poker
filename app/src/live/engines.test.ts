// SPDX-License-Identifier: MIT OR Apache-2.0
// Which tables keep an engine (docs/CLIENT.md §4: obligations never pause because the player looks
// at another screen).
import { describe, expect, it } from 'vitest';
import { ME, mkAddr, params, table } from '../mock/build';
import { lobbyTableFromView } from '../model/lobby';
import type { LobbyTable } from '../model/snapshot';
import { HandState, Street } from '../model/types';
import { seatOperators, wantedEngines } from './livePort';

const lobbyRow = (tableId: bigint, owners: string[]): LobbyTable =>
  lobbyTableFromView(tableId, table(params({ maxSeats: 2 }), owners.map((o) => ({ owner: o as `0x${string}`, established: true })), { hasHistory: true }), { state: HandState.Idle, street: Street.Preflop });

describe('wantedEngines', () => {
  it('runs the open table and the tables where the owner is seated per the lobby', () => {
    const w = wantedEngines({ openId: 9n, owner: ME, lobby: [lobbyRow(3n, [ME]), lobbyRow(4n, [mkAddr('x')])], engines: [] });
    expect([...w].sort()).toEqual(['3', '9']);
  });

  // Regression: open a table, go to the lobby, come back — the lobby scan did not list
  // the fresh seat yet, so closing the table view stopped the engine in the middle of a proof and a
  // second engine started the same proof on return.
  it('keeps an engine seated per its own snapshot, or busy with an obligation, when the view closes', () => {
    const engines = [
      { id: '5', seated: true, busy: false },
      { id: '6', seated: false, busy: true },
      { id: '7', seated: false, busy: false },
    ];
    const w = wantedEngines({ openId: null, owner: ME, lobby: [], engines });
    expect([...w].sort()).toEqual(['5', '6']);
  });
});

describe('seatOperators (session-key recovery, CLIENT §3.2 step 6)', () => {
  // The lobby's records (PROTOCOL §4.6) carry no operators: right after a wallet connects no
  // engine runs yet, so the operators must come from the tables' full views.
  it("reads the full view of every table where the lobby lists the owner, nothing else", async () => {
    const op = mkAddr('session:3');
    const full = table(params({ maxSeats: 2 }), [{ owner: mkAddr('x') }, { owner: ME, operator: op }]);
    const asked: bigint[] = [];
    const ops = await seatOperators([lobbyRow(3n, [mkAddr('x'), ME]), lobbyRow(4n, [mkAddr('y')])], ME, async (id) => {
      asked.push(id);
      return id === 3n ? full : null;
    });
    expect(ops).toEqual([op]);
    expect(asked).toEqual([3n]);
  });
});
