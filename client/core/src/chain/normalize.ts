// SPDX-License-Identifier: MIT OR Apache-2.0
// Converts viem-decoded view results into the mirror types of ./types.ts.
import type { HandView, NextHandView, Obligation, RedealView, SeatView, TableView } from './types';

type Raw = Record<string, unknown>;

export function normalizeSeat(raw: Raw): SeatView {
  return {
    owner: raw.owner as SeatView['owner'],
    operator: raw.operator as SeatView['operator'],
    grantId: raw.grantId as SeatView['grantId'],
    encPk: raw.encPk as SeatView['encPk'],
    status: raw.status as SeatView['status'],
    stack: raw.stack as bigint,
    bond: raw.bond as bigint,
    established: raw.established as boolean,
    strikes: raw.strikes as number,
    handsSinceStrike: raw.handsSinceStrike as number,
    sitOutSince: raw.sitOutSince as bigint,
    leaveRequested: raw.leaveRequested as boolean,
    sitOutNext: raw.sitOutNext as boolean,
    postToEnter: raw.postToEnter as boolean,
    botKind: raw.botKind as SeatView['botKind'],
  };
}

export function normalizeTableView(raw: Raw): TableView {
  return { ...(raw as unknown as TableView), seats: (raw.seats as Raw[]).map(normalizeSeat) };
}

/** `HandView` (`handView(tableId)`). */
export function normalizeHandView(raw: Raw): HandView {
  const v = raw as unknown as HandView;
  return {
    ...v,
    deckGen: Number(v.deckGen),
    resilient: Boolean(v.resilient),
    recoveredSeat: Number(v.recoveredSeat),
    designatedSeat: Number(v.designatedSeat),
    designationFixed: Boolean(v.designationFixed),
    phaseBlock: BigInt(v.phaseBlock),
    redealStep: Number(v.redealStep) as HandView['redealStep'],
    redealRound: Number(v.redealRound),
    passStart: Number(v.passStart),
    passEnd: Number(v.passEnd),
    cleanMask: Number(v.cleanMask),
  };
}

/** `RedealView` (`redealView(tableId)`, PROTOCOL §9.3). */
export function normalizeRedealView(raw: Raw): RedealView {
  const v = raw as unknown as RedealView;
  return {
    ...v,
    deckGen: Number(v.deckGen),
    step: Number(v.step) as RedealView['step'],
    holders: Number(v.holders),
    targets: Number(v.targets),
    passStart: Number(v.passStart),
    passEnd: Number(v.passEnd),
    cleanMask: Number(v.cleanMask),
  };
}

/** `NextHandView` (`nextHand(tableId)`, PROTOCOL §6.10). */
export function normalizeNextHandView(raw: Raw): NextHandView {
  const v = raw as unknown as NextHandView & { roster: readonly (number | bigint)[]; keyMask: number | bigint; n: number | bigint; round: number | bigint };
  return { ...v, n: Number(v.n), keyMask: Number(v.keyMask), round: Number(v.round), roster: v.roster.map(Number) };
}

export function normalizeObligations(raw: readonly Raw[]): Obligation[] {
  return raw.map((o) => o as unknown as Obligation);
}
