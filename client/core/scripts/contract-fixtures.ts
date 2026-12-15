// SPDX-License-Identifier: MIT OR Apache-2.0
// Writes contracts/test/fixtures/sigma/*.json from the client library (deterministic), so the
// Solidity verifiers are tested against proofs made by the independent TypeScript implementation:
//   shuffle.json  commitment key, J, ctx, a chain of three rounds from deck_0, cheating provers
//   sigma.json    a key proof, an escrow complaint proof, an escrow pad and an escrow hash
// The share, re-encryption and blinding vectors (v3 transcript tags) are in sigma/v3/, written by
// src/protocol/bls/fixtures.ts.
// Usage: node --import ./scripts/ts-resolve.mjs scripts/contract-fixtures.ts   (Node ≥ 26 strips the types)
import { mkdirSync, writeFileSync } from 'node:fs';
import { G, R, encode, mul, mulG, readBig } from '../src/protocol/bls/group.ts';
import { keccak } from '../src/protocol/bls/transcript.ts';
import { escrowPad, proveComplaint, proveKey } from '../src/protocol/bls/sigma.ts';
import { commitmentsHash, escrowHash } from '../src/protocol/escrow.ts';
import { toChainPoint } from '../src/protocol/crypto.ts';
import {
  type Ct,
  commitmentKey,
  encodeDeck,
  initialDeck,
  shuffleOffline,
  shuffleProve,
} from '../src/protocol/bls/bgshuffle.ts';

const out = new URL('../../../contracts/test/fixtures/sigma/', import.meta.url);
mkdirSync(out, { recursive: true });
const te = new TextEncoder();
const hex = (b: Uint8Array) => '0x' + Buffer.from(b).toString('hex');
// Points as their 128-byte EIP-2537 encoding (= the ABI encoding of `Point`); decks as the
// 13,312 bytes of `Point[104]`, so Solidity reads them with abi.decode.
const pt = (p: any) => hex(encode(p));
const deck = (d: Ct[]) => hex(encodeDeck(d));
const pts = (ps: any[]) => hex(new Uint8Array(ps.flatMap((p) => [...encode(p)])));

/** keccak counter mode, 64 bytes mod r, never 0. Fixtures only. */
function seeded(seed: string) {
  let ctr = 0;
  return () => {
    for (;;) {
      const c = new Uint8Array(8);
      new DataView(c.buffer).setBigUint64(0, BigInt(ctr++));
      const v = readBig(keccak(te.encode(seed), c, Uint8Array.of(0)), 0, 32) * (1n << 256n) + readBig(keccak(te.encode(seed), c, Uint8Array.of(1)), 0, 32);
      const s = v % R;
      if (s !== 0n) return s;
    }
  };
}

// ------------------------------------------------------------------ shuffle
{
  const rnd = seeded('fixtures/shuffle');
  const sk = rnd();
  const J = mulG(sk);
  const ctx = keccak(te.encode('ctx/shuffle'));
  const decks: Ct[][] = [initialDeck()];
  const proofs: Uint8Array[] = [];
  for (let i = 0; i < 3; i++) {
    const r = shuffleProve(ctx, decks[i]!, shuffleOffline(J, rnd), rnd);
    decks.push(r.deckOut);
    proofs.push(r.proof);
  }
  const din = decks[1]!;
  const unsafe = true;
  const cheat = (f: () => { deckOut: Ct[]; proof: Uint8Array }) => {
    const r = f();
    return { deckOut: deck(r.deckOut), proof: hex(r.proof) };
  };
  const cheats = {
    nonPermutation: cheat(() => {
      const off = shuffleOffline(J, rnd);
      const perm = off.perm.slice();
      perm[1] = perm[0]!;
      return shuffleProve(ctx, din, shuffleOffline(J, rnd, perm, off.rho), rnd, { unsafe });
    }),
    substituted: cheat(() =>
      shuffleProve(ctx, din, shuffleOffline(J, rnd), rnd, { unsafe, tamperOut: (d) => [{ c1: mulG(7n), c2: G.add(mul(J, 7n)) }, ...d.slice(1)] }),
    ),
    rerandC2: cheat(() => shuffleProve(ctx, din, shuffleOffline(J, rnd), rnd, { unsafe, tamperOut: (d) => [{ c1: d[0]!.c1, c2: d[0]!.c2.add(G) }, ...d.slice(1)] })),
    rerandC1: cheat(() => shuffleProve(ctx, din, shuffleOffline(J, rnd), rnd, { unsafe, tamperOut: (d) => [{ c1: d[0]!.c1.add(G), c2: d[0]!.c2 }, ...d.slice(1)] })),
    maskOtherKey: cheat(() => shuffleProve(ctx, din, shuffleOffline(mul(J, 3n), rnd), rnd, { unsafe })),
  };
  const fx = {
    ck: pts(commitmentKey()),
    sk: sk.toString(),
    J: pt(J),
    ctx: hex(ctx),
    decks: decks.map(deck),
    proofs: proofs.map(hex),
    cheats,
  };
  writeFileSync(new URL('shuffle.json', out), JSON.stringify(fx));
  console.log('wrote shuffle.json');
}

// ------------------------------------------------------------------ Σ-proofs
{
  const rnd = seeded('fixtures/sigma');
  const ctx = keccak(te.encode('ctx/key'));
  const sk = rnd();
  const kp = proveKey(ctx, sk, rnd);
  // Escrow complaint (§2.9): the complainer's seat key E = sk_enc·G, the dealer's key B, K = sk_enc·B.
  const skEnc = rnd();
  const B = mulG(rnd());
  const cp = proveComplaint(skEnc, B, rnd);
  const dleq = (p: { T0: any; T1: any; z: bigint }) => ({ T0: pt(p.T0), T1: pt(p.T1), z: p.z.toString() });
  // Escrow pad and hash (§6.13), n = 3: one commitment, two ciphertexts.
  const ctxDealer = keccak(te.encode('ctx/escrow'));
  const a1 = mulG(rnd());
  const A = [toChainPoint(a1)];
  const aHash = commitmentsHash(A);
  const pad = escrowPad(ctxDealer, 2, B, cp.K, aHash);
  const ct = [rnd(), rnd()];
  const fx = {
    key: { ctx: hex(ctx), pk: pt(mulG(sk)), proof: { R: pt(kp.R), z: kp.z.toString() } },
    complaint: { E: pt(mulG(skEnc)), B: pt(B), K: pt(cp.K), proof: dleq(cp.proof) },
    escrow: {
      ctx: hex(ctxDealer),
      x: 2,
      pk: pt(B),
      K: pt(cp.K),
      A: [pt(a1)],
      aHash: hex(aHash),
      pad: pad.toString(),
      ct: ct.map(String),
      hash: escrowHash(toChainPoint(B), { A, ct }),
    },
    encodedG: hex(encode(G)),
  };
  writeFileSync(new URL('sigma.json', out), JSON.stringify(fx));
  console.log('wrote sigma.json');
}
