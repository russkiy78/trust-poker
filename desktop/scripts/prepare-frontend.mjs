#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// Copies the built web app (app/dist/) into desktop/build/frontend/, the folder Tauri embeds
// (tauri.conf.json build.frontendDist), and puts a config.json next to it (docs/CLIENT.md
// sections 1 and 7).
//
//   node scripts/prepare-frontend.mjs [--dist <dir>] [--config <config.json>]
//
// config.json, first match: --config; APP_CONFIG (environment); dist/config.json; else the beta
// config of the network in networks/index.json (scripts/beta-config.mjs: profile and deployment
// record). It must be in the format the app reads (scripts/beta-config.mjs desktopConfigProblems).
//
// The app is not built here (it belongs to app/): run `npm ci && npm run build` in app/ first
// (`make desktop` does both).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { betaConfig, betaNetworkId, desktopConfigProblems } from './beta-config.mjs';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const val = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
const DIST = path.resolve(val('--dist') ?? path.join(DESKTOP, '..', 'app', 'dist'));
const OUT = path.join(DESKTOP, 'build', 'frontend');
const die = (m) => {
  console.error(`prepare-frontend: ${m}`);
  process.exit(1);
};

if (!fs.existsSync(path.join(DIST, 'index.html'))) die(`${DIST}/index.html missing; build the app first (cd app && npm ci && npm run build)`);

// config.json
let config;
let source;
const configFile = val('--config') ?? process.env.APP_CONFIG ?? (fs.existsSync(path.join(DIST, 'config.json')) ? path.join(DIST, 'config.json') : null);
if (configFile) {
  config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  source = path.relative(process.cwd(), configFile);
} else {
  const commit = execFileSync('git', ['-C', DESKTOP, 'rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8' }).trim();
  // The version shown in the app is the app version itself (scripts/version.mjs keeps the files equal).
  const version = JSON.parse(fs.readFileSync(path.join(DESKTOP, 'package.json'), 'utf8')).version;
  const network = betaNetworkId();
  try {
    config = betaConfig({ id: network, commit, version });
  } catch (e) {
    die(`${e.message}`);
  }
  source = `${network} beta (scripts/beta-config.mjs)`;
}
const problems = desktopConfigProblems(config);
if (problems.length) die(`config.json from ${source}: ${problems.join('; ')}`);

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
for (const entry of fs.readdirSync(DIST, { withFileTypes: true })) {
  if (entry.name === 'config.json') continue;
  fs.cpSync(path.join(DIST, entry.name), path.join(OUT, entry.name), { recursive: true, dereference: true });
}
fs.writeFileSync(path.join(OUT, 'config.json'), JSON.stringify(config, null, 2) + '\n');

let files = 0;
let bytes = 0;
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else {
      files++;
      bytes += fs.statSync(p).size;
    }
  }
};
walk(OUT);
const built = fs.statSync(path.join(DIST, 'index.html')).mtime.toISOString();
console.log(`prepare-frontend: ${files} files, ${(bytes / 1e6).toFixed(2)} MB from ${path.relative(DESKTOP, DIST)} (index.html built ${built})`);
const real = config.real ? `chain ${config.real.network.chainId}, core ${config.real.deployment.core}` : 'none (test money only)';
console.log(`prepare-frontend: config.json from ${source}: chain ${config.network?.chainId}, core ${config.deployment?.core}; real money: ${real}`);
