// SPDX-License-Identifier: MIT OR Apache-2.0
// Nicknames in the UI (docs/CLIENT.md §4.2): every place that showed an address shows the owner's
// nickname, with the short address in a tooltip; without a name, the short address.
import { createContext, useContext, type ReactNode } from 'react';
import { shortAddr } from './kit/kit';

const NamesCtx = createContext<Readonly<Record<string, string>>>({});

/** Provides AppState.names (lower-case address → nickname) below it. */
export function NamesProvider({ names, children }: { names: Readonly<Record<string, string>>; children: ReactNode }) {
  return <NamesCtx.Provider value={names}>{children}</NamesCtx.Provider>;
}

const isZero = (a: string) => /^0x0{40}$/i.test(a);

/** The nickname of `address`, or null. */
export function useNameOf(): (address: string | null | undefined) => string | null {
  const names = useContext(NamesCtx);
  return (address) => (address && !isZero(address) ? (names[address.toLowerCase()] ?? null) : null);
}

/** The label of a player: nickname, else the short address. */
export function useLabel(): (address: string) => string {
  const nameOf = useNameOf();
  return (address) => nameOf(address) ?? shortAddr(address);
}

/** A player's nickname (short address in the tooltip), or the short address. */
export function PlayerName({ address, className }: { address: string; className?: string }) {
  const nameOf = useNameOf();
  const name = nameOf(address);
  return (
    <span className={`pname${name ? '' : ' pname--addr mono'}${className ? ` ${className}` : ''}`} title={shortAddr(address)} data-address={address.toLowerCase()} data-testid="player-name">
      {name ?? shortAddr(address)}
    </span>
  );
}
