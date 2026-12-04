# HandRank oracle (test only)

`gen.cjs` writes `test/fixtures/handrank/pokersolver.json`: random Hold'em situations ranked by
[pokersolver](https://www.npmjs.com/package/pokersolver) 2.1.4 (MIT), an evaluator written
independently of `src/lib/HandRank.sol`. `test/lib/HandRank.t.sol` checks that HandRank orders
every situation the same way. The same test file also fuzzes HandRank against a brute-force
best-of-21 reference.

```bash
cd contracts/script/handrank-oracle
npm ci --ignore-scripts
node gen.cjs 10000
```

pokersolver is a development dependency of this folder only; nothing on-chain or in the client
uses it.
