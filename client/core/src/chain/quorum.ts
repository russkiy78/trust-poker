// SPDX-License-Identifier: MIT OR Apache-2.0
// Quorum check of the chain data behind a secret-dependent computation (docs/THREAT_MODEL.md
// section 4.5, residual risk 13).
//
// Before the client multiplies a secret with points read from the chain — decryption shares, recovery
// shares, a fold release, an escrow of its hand key, an escrow complaint, the hole re-encryption of a
// new deck, the openings of the exclusion (PROTOCOL §6.13, §8.11, §9) — the data that computation
// uses (hand state, the obligation, the c1 of every card, the recipients' seat keys, the dealer's
// escrow, the pairs' S1) must be confirmed by `quorum` distinct endpoints, each read at one block.
// The snapshot came
// from some endpoint; a lying endpoint can agree with itself, but with a quorum of two at least
// one other endpoint must confirm. Disagreement is not an error by itself (an endpoint may lag a
// few blocks): it simply does not count, and the computation waits for the next attempt.
import type { Address, Chain, Hex, PublicClient, Transport } from 'viem';
import { iTrustPokerAbi } from './abi/ITrustPoker';
import { normalizeHandView, normalizeObligations, normalizeRedealView, normalizeTableView } from './normalize';
import { ObligationKind, samePoint, type ChainPoint, type HandView } from './types';
import { toChainPoint } from '../protocol/crypto';
import type { Point } from '../protocol/constants';
import { escrowHash, type ChainKeyEscrow } from '../protocol/escrow';

/** The data a secret-dependent computation uses, as the snapshot showed it. */
export interface CriticalInputs {
  tableId: bigint;
  /** Hand view of the snapshot the computation was planned from. */
  hand: HandView;
  /**
   * The obligation answered; absent for the release carried by a fold (a `Bet` turn) and for a
   * prepared key. `candidates`: the exclusion candidates a `Blind` / `Open` submission covers.
   */
  obligation?: { seat: number; kind: ObligationKind; candidates?: readonly number[] };
  /** Every card the computation multiplies a secret with, and the c1 it uses. */
  cards: readonly { index: number; c1: Point }[];
  /**
   * Compare only the hand id and roster of `hand` (a prepared key, PROTOCOL §6.10: it does
   * not depend on the turn, which may move meanwhile).
   */
  rosterOnly?: boolean;
  /**
   * The openings of the exclusion (§9.3 step 2): the `S1` of every pair the key multiplies, by
   * its entry in `redealView().pairS1`.
   */
  pairs?: readonly { entry: number; S1: Point }[];
  /** Escrow recipients (a key of a resilient hand or preparation, §6.13): seat, owner and seat key. */
  recipients?: readonly { seat: number; owner: Address; encPk: Point }[];
  /**
   * Recovery shares and complaints in the current hand: the dealer's escrow hash as the client will
   * re-supply the escrow (`handView().players[rosterIndex].escrowHash`).
   */
  escrow?: { rosterIndex: number; hash: Hex };
  /**
   * A complaint about a prepared escrow (§6.10): its `KeySubmitted` event, emitted by the core in
   * block `block` for `seat` and hand `handId`, with this hash. The core accepted that key with its
   * key proof, so the complaint's base is the dealer's own key.
   */
  preparedEscrow?: { handId: bigint; seat: number; block: bigint; hash: Hex };
  /**
   * Resilient `DealHole` shares (they end the seat's complaint window, §6.13): every escrow the
   * client judged, as it read them, must be the core's.
   */
  escrows?: readonly { rosterIndex: number; hash: Hex }[];
}

export type ConfirmInputs = (inputs: CriticalInputs) => Promise<void>;

/** The inputs could not be confirmed now; the action waits and is retried. */
export class QuorumError extends Error {
  constructor(
    message: string,
    readonly agreed: number,
    readonly needed: number,
  ) {
    super(message);
  }
}

type AnyClient = PublicClient<Transport, Chain>;

/** Hand fields the local guards rely on (guards.ts) and that identify the turn and the deck. */
function handMismatch(a: HandView, b: HandView): string | null {
  if (a.handId !== b.handId) return `handId ${b.handId} != ${a.handId}`;
  if (a.state !== b.state) return `state ${b.state} != ${a.state}`;
  if (a.street !== b.street) return 'street differs';
  if (a.n !== b.n || a.players.length !== b.players.length) return 'roster size differs';
  if ((a.runoutStep ?? 0) !== (b.runoutStep ?? 0)) return 'runout step differs';
  if (a.toAct !== b.toAct) return 'player to act differs';
  if (a.deckGen !== b.deckGen) return 'deck generation differs';
  if (a.resilient !== b.resilient) return 'hand mode differs';
  if (a.recoveredSeat !== b.recoveredSeat) return 'recovered seat differs';
  if (!samePoint(a.J, b.J)) return 'deck key J differs';
  if (a.designating !== b.designating || a.designatedSeat !== b.designatedSeat) return 'designated contender differs';
  if (a.redealStep !== b.redealStep || a.redealRound !== b.redealRound) return 'redeal step differs';
  if (a.passStart !== b.passStart || a.passEnd !== b.passEnd) return 'exclusion pass differs';
  for (let k = 0; k < 5; k++) if ((a.board[k] ?? 0) !== (b.board[k] ?? 0)) return 'board differs';
  for (let i = 0; i < a.players.length; i++) {
    const p = a.players[i]!;
    const q = b.players[i]!;
    if (p.seat !== q.seat) return 'roster differs';
    if (p.folded !== q.folded || p.allIn !== q.allIn || p.holder !== q.holder) return `status of seat ${p.seat} differs`;
    if (!samePoint(p.pk, q.pk)) return `key of seat ${p.seat} differs`;
  }
  return null;
}

/** Hand id and roster seats (`CriticalInputs.rosterOnly`). */
function rosterMismatch(a: HandView, b: HandView): string | null {
  if (a.handId !== b.handId) return `handId ${b.handId} != ${a.handId}`;
  if (a.n !== b.n || a.players.length !== b.players.length) return 'roster size differs';
  for (let i = 0; i < a.players.length; i++) if (a.players[i]!.seat !== b.players[i]!.seat) return 'roster differs';
  return null;
}

const bits = (xs: readonly number[]): bigint => xs.reduce((m, x) => m | (1n << BigInt(x)), 0n);

/** The candidate-mask obligations of the exclusion (§9.3). */
const candidateKind = (k: ObligationKind): boolean => k === ObligationKind.Blind || k === ObligationKind.Open;

/**
 * Obligations whose `cardMask` is 0 (§9.2): the hole re-encryption (its cards are the seat's
 * own hole cards, not shares owed) and a shuffle round. Every other kind owes deck indices.
 */
const masklessKind = (k: ObligationKind): boolean => k === ObligationKind.Reencrypt || k === ObligationKind.RedealShuffle;

/** Reads what `inputs` claims from one endpoint at one block; returns a mismatch or null. */
async function check(client: AnyClient, core: Address, inputs: CriticalInputs): Promise<string | null> {
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  const read = (functionName: string, args: readonly unknown[]) =>
    client.readContract({ address: core, abi: iTrustPokerAbi, functionName, args, blockNumber } as never) as Promise<unknown>;
  const { tableId } = inputs;
  const prep = inputs.preparedEscrow;
  const [handRaw, obligationsRaw, redealRaw, tableRaw, prepLogs, ...cardsRaw] = await Promise.all([
    read('handView', [tableId]),
    inputs.obligation ? read('obligations', [tableId]) : Promise.resolve(null),
    inputs.pairs?.length ? read('redealView', [tableId]) : Promise.resolve(null),
    inputs.recipients?.length ? read('tableView', [tableId]) : Promise.resolve(null),
    prep && prep.block <= blockNumber
      ? client.getContractEvents({
          address: core,
          abi: iTrustPokerAbi,
          eventName: 'KeySubmitted',
          args: { tableId, handId: prep.handId, seat: prep.seat },
          fromBlock: prep.block,
          toBlock: prep.block,
        } as never)
      : Promise.resolve(null),
    ...inputs.cards.map((c) => read('card', [tableId, c.index])),
  ]);
  const hand = normalizeHandView(handRaw as Record<string, unknown>);
  const bad = inputs.rosterOnly ? rosterMismatch(inputs.hand, hand) : handMismatch(inputs.hand, hand);
  if (bad) return bad;
  if (inputs.obligation) {
    const want = inputs.obligation;
    const mask = candidateKind(want.kind)
      ? bits(want.candidates ?? [])
      : masklessKind(want.kind)
        ? 0n
        : bits(inputs.cards.map((c) => c.index));
    const found = normalizeObligations(obligationsRaw as Record<string, unknown>[]).some(
      (o) => o.seat === want.seat && o.kind === want.kind && !o.fulfilled && (o.cardMask & mask) === mask,
    );
    if (!found) return 'obligation not confirmed';
  }
  for (let k = 0; k < inputs.cards.length; k++) {
    const [c1] = cardsRaw[k] as [ChainPoint];
    if (!samePoint(c1, toChainPoint(inputs.cards[k]!.c1))) return `c1 of card ${inputs.cards[k]!.index} differs`;
  }
  if (inputs.pairs?.length) {
    const r = normalizeRedealView(redealRaw as Record<string, unknown>);
    for (const p of inputs.pairs) {
      const s1 = r.pairS1[p.entry];
      if (!s1 || !samePoint(s1, toChainPoint(p.S1))) return `S1 of pair ${p.entry} differs`;
    }
  }
  if (inputs.recipients?.length) {
    const table = normalizeTableView(tableRaw as Record<string, unknown>);
    for (const r of inputs.recipients) {
      const s = table.seats[r.seat];
      if (!s || s.owner.toLowerCase() !== r.owner.toLowerCase()) return `owner of seat ${r.seat} differs`;
      if (!samePoint(s.encPk, toChainPoint(r.encPk))) return `seat key of seat ${r.seat} differs`;
    }
  }
  const sameHash = (i: number, h: Hex) => (hand.players[i]?.escrowHash ?? '').toLowerCase() === h.toLowerCase();
  if (inputs.escrow && !sameHash(inputs.escrow.rosterIndex, inputs.escrow.hash)) return 'escrow hash differs';
  for (const e of inputs.escrows ?? []) {
    if (!sameHash(e.rosterIndex, e.hash)) return `escrow hash of roster index ${e.rosterIndex} differs`;
  }
  if (prep) {
    const logs = (prepLogs ?? []) as unknown as readonly { args: { pk: ChainPoint; escrow: ChainKeyEscrow } }[];
    if (!logs.some((l) => escrowHash(l.args.pk, l.args.escrow).toLowerCase() === prep.hash.toLowerCase())) {
      return 'prepared escrow not confirmed';
    }
  }
  return null;
}

export interface QuorumOptions {
  /** One client per endpoint (distinct URLs, ideally distinct operators). */
  clients: readonly AnyClient[];
  core: Address;
  /**
   * Endpoints that must confirm (default 2). With fewer clients than this the check fails, unless
   * `allowFewer` is set (a single local node): then every client must confirm.
   */
  quorum?: number;
  allowFewer?: boolean;
  /** Diagnostics: an endpoint disagreed or failed. */
  onDisagree?: (endpoint: number, reason: string) => void;
}

/**
 * A `ConfirmInputs` over `clients`: asks endpoints in a rotating order until `quorum` of them
 * confirm the inputs; throws `QuorumError` if they do not.
 */
export function quorumConfirm(opts: QuorumOptions): ConfirmInputs {
  const clients = opts.clients;
  let start = 0;
  return async (inputs) => {
    const needed = opts.allowFewer ? Math.min(opts.quorum ?? 2, clients.length) : (opts.quorum ?? 2);
    if (clients.length === 0 || needed === 0) throw new QuorumError('no endpoint to confirm the chain data', 0, 1);
    let agreed = 0;
    const reasons: string[] = [];
    const first = start++ % clients.length;
    for (let k = 0; k < clients.length && agreed < needed; k++) {
      const i = (first + k) % clients.length;
      try {
        const bad = await check(clients[i]!, opts.core, inputs);
        if (bad === null) {
          agreed++;
          continue;
        }
        reasons.push(`endpoint ${i}: ${bad}`);
        opts.onDisagree?.(i, bad);
      } catch (e) {
        const msg = e instanceof Error ? e.message.split('\n')[0]! : String(e);
        reasons.push(`endpoint ${i}: ${msg}`);
        opts.onDisagree?.(i, msg);
      }
    }
    if (agreed < needed) {
      throw new QuorumError(`chain data confirmed by ${agreed} of ${needed} endpoints (${reasons.join('; ')})`, agreed, needed);
    }
  };
}
