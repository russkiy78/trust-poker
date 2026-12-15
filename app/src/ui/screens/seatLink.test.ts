// SPDX-License-Identifier: MIT OR Apache-2.0
// Regression (live lobby run on Plasma Testnet, 2026-12-02): a table window opened by a free seat
// in the lobby loaded the table before the wallet's balances, saw a zero game balance and sent a
// player with chips to the connection wizard instead of the buy-in dialog.
import { describe, expect, it } from 'vitest';
import { wizardStillOpen } from './SetupWizard';
import { seatParamIntent } from './TableScreen';

describe('seatParamIntent (?seat=n)', () => {
  it('waits for the balances before deciding, sits once they are read', () => {
    expect(seatParamIntent(true, false)).toBe('wait');
    expect(seatParamIntent(true, true)).toBe('sit');
  });
  it('does nothing while the seat is not free or the table not loaded', () => {
    expect(seatParamIntent(false, true)).toBe('none');
    expect(seatParamIntent(false, false)).toBe('none');
  });
  // Regression (live lobby run, 2026-12-02): after the player left, the seat of the link was free
  // again and the buy-in dialog opened a second time, keeping the table window from closing.
  it('asks for the buy-in only once per screen', () => {
    expect(seatParamIntent(true, true, true)).toBe('none');
    expect(seatParamIntent(true, false, true)).toBe('none');
  });
});

// Regression (same run): a wizard step that finished after the player had gone to the lobby
// navigated back to the wizard, and the create-table dialog never opened.
describe('wizardStillOpen', () => {
  it('only the wizard routes count', () => {
    expect(wizardStillOpen('#/setup')).toBe(true);
    expect(wizardStillOpen('#/setup/5')).toBe(true);
    expect(wizardStillOpen('#/setup?ret=%23%2Flobby%2Fcreate')).toBe(true);
    expect(wizardStillOpen('#/lobby/create')).toBe(false);
    expect(wizardStillOpen('#/table/3?seat=1')).toBe(false);
    expect(wizardStillOpen('#/setupx')).toBe(false);
  });
});
