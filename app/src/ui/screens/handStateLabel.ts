// SPDX-License-Identifier: MIT OR Apache-2.0
// Short label of a table's hand state for lobby lists (the table list and "Finishing hands").
import type { MsgKey } from '../../i18n/en';
import type { LobbyTable } from '../../model/snapshot';
import { HandState } from '../../model/types';

export function stateLabel(t: (k: MsgKey, v?: Record<string, string | number>) => string, x: Pick<LobbyTable, 'handState' | 'street'>): { text: string; live: boolean } {
  switch (x.handState) {
    case HandState.Idle:
      return { text: t('lobby.state.idle'), live: false };
    case HandState.KeyGen:
    case HandState.Shuffle:
    case HandState.DealHole:
      return { text: t('lobby.state.setup'), live: true };
    case HandState.Showdown:
    case HandState.Runout:
    case HandState.Settle:
      return { text: t('lobby.state.showdown'), live: true };
    default:
      return { text: t('lobby.state.street', { street: t(`street.${x.street}` as MsgKey) }), live: true };
  }
}
