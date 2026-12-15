#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// Test-only oracle for src/lib/HandRank.sol. Deals random Hold'em situations (a shared
// five-card board and two private pairs), ranks the two hands with pokersolver, an
// independent third-party evaluator, and writes test/fixtures/handrank/pokersolver.json.
// test/lib/HandRank.t.sol requires HandRank to order every situation the same way.
//
//   npm ci && node gen.cjs [count=10000]
//
// One third of the deals are uniform, one third use only four adjacent ranks (pairs,
// trips, quads, full houses, wheels), one third are mostly one suit (flushes, straight
// flushes). Card id c: suit c / 13 (clubs, diamonds, hearts, spades), rank c % 13 + 2.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Hand } = require('pokersolver');

const N = Number(process.argv[2] || 10000);
const OUT = path.resolve(__dirname, '../../test/fixtures/handrank/pokersolver.json');
const R = '23456789TJQKA';
const S = 'cdhs';
const name = (id) => R[id % 13] + S[Math.floor(id / 13)];
const rnd = (n) => crypto.randomInt(n);
function pick(pool, k) {
  const p = pool.slice();
  for (let i = 0; i < k; i++) {
    const j = i + rnd(p.length - i);
    [p[i], p[j]] = [p[j], p[i]];
  }
  return p.slice(0, k);
}

const all = [...Array(52).keys()];
const cards = [];
const winner = [];
for (let i = 0; i < N; i++) {
  let pool = all;
  if (i % 3 === 1) {
    const st = rnd(10);
    pool = all.filter((c) => (c % 13 >= st && c % 13 < st + 4) || (st === 0 && c % 13 === 12));
  } else if (i % 3 === 2) {
    const s = rnd(4);
    const suited = all.filter((c) => Math.floor(c / 13) === s);
    pool = suited.concat(pick(all.filter((c) => Math.floor(c / 13) !== s), 6));
  }
  const d = pick(pool, 9);
  const a = Hand.solve([...d.slice(0, 5), d[5], d[6]].map(name));
  const b = Hand.solve([...d.slice(0, 5), d[7], d[8]].map(name));
  const w = Hand.winners([a, b]);
  winner.push(w.length === 2 ? 0 : w[0] === a ? 1 : -1);
  cards.push(...d);
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ source: 'pokersolver 2.1.4 via script/handrank-oracle/gen.cjs', cards, winner }) + '\n');
const tally = { a: 0, tie: 0, b: 0 };
winner.forEach((v) => tally[v === 1 ? 'a' : v === 0 ? 'tie' : 'b']++);
console.log(`${N} situations -> ${path.relative(process.cwd(), OUT)}; a/tie/b = ${tally.a}/${tally.tie}/${tally.b}`);
