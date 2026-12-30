#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// config.json of the published beta for the desktop bundle (docs/CLIENT.md §1, §8). The desktop
// app ships its own copy of the web build, so it needs the same config.json that
// scripts/publish-beta.sh writes next to the published site; both build it with
// scripts/lib/networks.mjs (`betaConfig`), so they cannot drift apart.
//
//   node scripts/beta-config.mjs [--network <id>] [--commit <id>]
//
// Defaults: the beta network of networks/index.json (with the network with real money once that is
// deployed), `git rev-parse --short=12 HEAD`.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { CONFIG_VERSION, ROOT, betaConfig, betaNetworkId } from '../../scripts/lib/networks.mjs';

export { betaConfig, betaNetworkId };

/**
 * Checks what the desktop shell needs from a config.json: the format the bundled app reads
 * (`version` = CONFIG_VERSION of scripts/lib/networks.mjs; an older file, e.g. a leftover
 * app/dist/config.json, would stop the app at start-up), a network and a deployment, also in the
 * `real` block if there is one. Returns a list of problems (empty = fine).
 */
export function desktopConfigProblems(cfg) {
  const problems = [];
  if (cfg?.version !== CONFIG_VERSION) problems.push(`version must be ${CONFIG_VERSION} (is ${cfg?.version})`);
  // The default network, and the one with real money if the file has it (docs/CLIENT.md §1.1).
  for (const [part, at] of [[cfg, ''], ...(cfg?.real === undefined ? [] : [[cfg.real, 'real.']])]) {
    if (!Number.isInteger(part?.network?.chainId)) problems.push(`${at}network.chainId missing`);
    if (!part?.deployment?.core) problems.push(`${at}deployment.core missing`);
  }
  return problems;
}

function main() {
  const args = process.argv.slice(2);
  const val = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
  const commit = val('--commit') ?? execFileSync('git', ['-C', ROOT, 'rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8' }).trim();
  process.stdout.write(JSON.stringify(betaConfig({ id: val('--network') ?? betaNetworkId(), commit }), null, 2) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
