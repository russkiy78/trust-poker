#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// config.json of the published beta for the desktop bundle (docs/CLIENT.md §1, §8). The desktop
// app ships its own copy of the web build, so it needs the same config.json that
// scripts/publish-beta.sh writes next to the published site; both build it with
// scripts/lib/networks.mjs (`betaConfig`), so they cannot drift apart.
//
//   node scripts/beta-config.mjs [--network <id>] [--commit <id>]
//
// Defaults: the beta network of networks/index.json, `git rev-parse --short=12 HEAD`.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { CONFIG_VERSION, ROOT, betaConfig, betaNetworkId } from '../../scripts/lib/networks.mjs';

export { betaConfig, betaNetworkId };

/**
 * Checks what the desktop shell needs from a config.json: the format the bundled app reads
 * (`version` = CONFIG_VERSION of scripts/lib/networks.mjs; an older file, e.g. a leftover
 * app/dist/config.json, would stop the app at start-up), a network and a deployment. Returns a list
 * of problems (empty = fine).
 */
export function desktopConfigProblems(cfg) {
  const problems = [];
  if (cfg?.version !== CONFIG_VERSION) problems.push(`version must be ${CONFIG_VERSION} (is ${cfg?.version})`);
  if (!Number.isInteger(cfg?.network?.chainId)) problems.push('network.chainId missing');
  if (!cfg?.deployment?.core) problems.push('deployment.core missing');
  return problems;
}

function main() {
  const args = process.argv.slice(2);
  const val = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
  const commit = val('--commit') ?? execFileSync('git', ['-C', ROOT, 'rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8' }).trim();
  process.stdout.write(JSON.stringify(betaConfig({ id: val('--network') ?? betaNetworkId(), commit }), null, 2) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
