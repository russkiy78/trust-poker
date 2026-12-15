// SPDX-License-Identifier: MIT OR Apache-2.0
// Developer panel (TEST_UI.md §6): time travel, raw state, own secrets (escrow shares included),
// prover job timings, a shuffle benchmark, private-state reload.
import { useEffect, useState } from 'react';
import { bytesToHex, type Address } from 'viem';
import { ZERO_ADDRESS, advanceTime } from '@trust-poker/core';
import type { Snapshot } from '@trust-poker/core';
import { checkShuffle, deckToChain, getCrypto, initialDeck, proofContext, randomScalar, toChainPoint } from '@trust-poker/core';
import type { ProofTimings, Prover, WorkerProver } from '@trust-poker/core';
import { useEnv } from './env';
import { duration, pointText, toJson } from './format';
import type { PrivateState } from './hooks';
import { log } from './log';

/**
 * Received escrow shares of a resilient hand (TEST_UI §6 "My secrets"): per escrowing seat the
 * share opened with the seat key, the recipient check s·G = P_ij (§6.13), and the escrow's hash
 * against the core's `escrowHash` in the hand view; escrows that fail the check (this seat
 * complains about them).
 */
function EscrowShares({ snap, priv }: { snap: Snapshot; priv: PrivateState }) {
  const shares = [...priv.escrow.shares.values()];
  if (!snap.hand.resilient) return <li>escrow shares: strict hand (none)</li>;
  return (
    <li>
      escrow shares received: {shares.length === 0 && priv.escrow.bad.length === 0 ? 'none yet' : ''}
      <ul>
        {shares.map((s) => {
          const onChain = snap.hand.players[s.fromRosterIndex]?.escrowHash;
          return (
            <li key={s.fromSeat}>
              from seat {s.fromSeat}: s = {s.share.toString().slice(0, 10)}… · s·G = P_ij ok · hash{' '}
              {onChain === undefined ? '…' : onChain === s.hash ? 'matches escrowHash' : 'DIFFERS from escrowHash'}
            </li>
          );
        })}
        {priv.escrow.bad.map((b) => (
          <li key={`bad-${b.handId}-${b.dealerSeat}`} className="bad">
            from seat {b.dealerSeat}
            {b.prepared ? ` (prepared hand ${b.handId})` : ''}: share fails the recipient check (s·G ≠ P_ij):{' '}
            {b.prepared ? 'complaint once the hand adopts it (this tab does not prepare hands, §6.10)' : 'complaint (§6.13)'}
          </li>
        ))}
      </ul>
    </li>
  );
}

/**
 * One shuffle round of deck_0 under a random J (PROTOCOL §2.4, CLIENT §5a): the `shufflePrep`
 * job (the deck-independent part, made ahead of the turn in play), then the `shuffle` job (the
 * turn: output deck and Bayer–Groth proof), both in the prover; the proof is then checked on the
 * main thread. The context is a shuffle-domain one of a hand that does not exist (never sent).
 */
async function runShuffleBenchmark(
  prover: Prover,
  ctxOf: { chainId: bigint; core: Address; owner: Address },
): Promise<{ prep: ProofTimings; shuffle: ProofTimings; verifyMs: number }> {
  const c = await getCrypto();
  const Jp = c.mulG(randomScalar());
  const J = toChainPoint(Jp);
  const deckIn = deckToChain(initialDeck(c));
  const ctx = proofContext({ domain: 'shuffle', ...ctxOf, tableId: 0n, handId: 0n, seat: 0 });
  const prep = await prover.run({ kind: 'shufflePrep', J });
  const round = await prover.run({ kind: 'shuffle', ctx, deckIn, prep: prep.result });
  const t0 = performance.now();
  const ok = checkShuffle(ctx, Jp, deckIn, round.result.deck, round.result.proof);
  const verifyMs = performance.now() - t0;
  if (!ok) throw new Error('shuffle: the proof does not verify');
  log.add({
    kind: 'info',
    text:
      `benchmark shuffle round: shufflePrep ${duration(prep.timings.totalMs)} (ahead of the turn); ` +
      `in the turn: shuffle ${duration(round.timings.totalMs)}; proof checked on the main thread in ${duration(verifyMs)}`,
    provingMs: round.timings.totalMs,
  });
  return { prep: prep.timings, shuffle: round.timings, verifyMs };
}

function useProofHistory(prover: WorkerProver): ProofTimings[] {
  const [h, setH] = useState<ProofTimings[]>([...prover.history]);
  useEffect(() => prover.onProof(() => setH([...prover.history])), [prover]);
  return h;
}

export function DevPanel({ snap, priv }: { snap: Snapshot; priv: PrivateState }) {
  const env = useEnv();
  const [open, setOpen] = useState(true);
  const [progress, setProgress] = useState<string>('');
  const history = useProofHistory(env.prover);

  const warp = async (s: number) => {
    try {
      await advanceTime(env.clients, s);
      log.add({ kind: 'info', text: `advanced time by ${s} s` });
    } catch (e) {
      log.add({ kind: 'error', text: `advance time: ${(e as Error).message.split('\n')[0]}` });
    }
  };

  const bench = async () => {
    setProgress('running…');
    try {
      const r = await runShuffleBenchmark(env.prover, { chainId: BigInt(env.chainId), core: env.core ?? ZERO_ADDRESS, owner: env.identity.owner.address });
      setProgress(`done: ${duration(r.prep.totalMs + r.shuffle.totalMs)} in the prover, check ${duration(r.verifyMs)}`);
    } catch (e) {
      setProgress('');
      log.add({ kind: 'error', text: `benchmark: ${(e as Error).message}` });
    }
  };

  const onChain = priv.rosterIndex !== null ? snap.hand.players[priv.rosterIndex]?.pk : undefined;
  return (
    <section className="dev">
      <h3>
        Developer panel <button onClick={() => setOpen((o) => !o)}>{open ? 'collapse' : 'expand'}</button>
      </h3>
      {open && (
        <>
          <h4>Advance time</h4>
          {env.chainId === 31337 ? (
            <p>
              {[30, 60, 120].map((s) => (
                <button key={s} disabled={!env.rpcOk} onClick={() => void warp(s)}>
                  +{s} s
                </button>
              ))}
              {!env.rpcOk && <span className="muted"> anvil not reachable</span>}
            </p>
          ) : (
            <p className="muted">only on chain 31337</p>
          )}

          <h4>My secrets</h4>
          <ul className="mono">
            <li>owner {env.identity.owner.address} · signer {env.identity.signer.address} ({env.identity.mode})</li>
            <li>
              master S: {env.master ? `${bytesToHex(env.master).slice(0, 10)}… (EIP-712 MasterKey, core ${env.core ?? '0x0 (mock)'})` : 'deriving…'}
            </li>
            <li>hand key pk: {priv.handKeys ? pointText(toChainPoint(priv.handKeys.hand.pk)) : '—'}</li>
            <li>board key pk: {priv.handKeys?.board ? pointText(toChainPoint(priv.handKeys.board.pk)) : '—'}</li>
            <li>
              on-chain pk: {onChain ? pointText(onChain) : '—'} · match:{' '}
              {priv.handKeyMatchesChain === null ? 'n/a' : priv.handKeyMatchesChain ? 'yes' : 'NO'}
            </li>
            <li>previous shuffle deck: {priv.previous.status}</li>
            <li>seat key pk: {priv.seatKey ? pointText(toChainPoint(priv.seatKey.pk)) : '—'}</li>
            <EscrowShares snap={snap} priv={priv} />
          </ul>
          <button onClick={priv.reload}>Reload private state</button>

          <h4>Prover jobs</h4>
          <p>
            <button onClick={() => void bench()}>Benchmark: one shuffle round of deck_0 (shufflePrep + shuffle)</button> <span className="muted">{progress}</span>
          </p>
          {history.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th>Job</th>
                  <th>Total</th>
                </tr>
              </thead>
              <tbody>
                {history.map((t, i) => (
                  <tr key={i}>
                    <td>{t.job}</td>
                    <td>{duration(t.totalMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="muted">
            Shuffle rounds, share batches, escrows, hole re-encryptions, blinds and openings run in this tab's prover worker (PROTOCOL §2: Σ-protocols
            and the shuffle argument on BLS12-381; nothing is downloaded); key and complaint proofs are made in place and not listed.
          </p>

          <h4>Raw state</h4>
          <details>
            <summary>table + hand snapshot</summary>
            <pre>{toJson(snap)}</pre>
          </details>
        </>
      )}
    </section>
  );
}
