#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// Collects the built installers into one folder with versioned names and a SHA256SUMS file
// (CI: one platform per job; locally: the input of scripts/publish-release.sh --dir <dir>).
//
//   node scripts/collect-release.mjs [--out <dir>] [--allow-missing] [--only <id>[,<id>...]]
//
// Without --only, the Linux and Windows files are required and the macOS ones optional; with
// --only, exactly the listed platforms (linux, windows, macos-arm64, macos-x64) are collected and
// all of them are required.
//
// Default output: desktop/dist-release/ (gitignored), emptied first. Inputs (tauri build output):
//   src-tauri/target/release/bundle/appimage/*.AppImage                 -> trust-poker-<v>-linux-x86_64.AppImage
//   src-tauri/target/release/bundle/deb/*.deb                           -> trust-poker-<v>-linux-amd64.deb
//   src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/*.exe   -> trust-poker-<v>-windows-x64-setup.exe
//   src-tauri/target/<mac triple>/release/bundle/dmg/*.dmg (if built)  -> trust-poker-<v>-macos-<arch>.dmg
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = path.join(DESKTOP, 'src-tauri', 'target');
const args = process.argv.slice(2);
const OUT = path.resolve(args.includes('--out') ? args[args.indexOf('--out') + 1] : path.join(DESKTOP, 'dist-release'));
const version = JSON.parse(fs.readFileSync(path.join(DESKTOP, 'src-tauri', 'tauri.conf.json'), 'utf8')).version;

const ALL = [
  { id: 'linux', dir: 'release/bundle/appimage', ext: '.AppImage', name: `trust-poker-${version}-linux-x86_64.AppImage`, required: true },
  { id: 'linux', dir: 'release/bundle/deb', ext: '.deb', name: `trust-poker-${version}-linux-amd64.deb`, required: true },
  { id: 'windows', dir: 'x86_64-pc-windows-msvc/release/bundle/nsis', ext: '-setup.exe', name: `trust-poker-${version}-windows-x64-setup.exe`, required: true },
  { id: 'macos-arm64', dir: 'aarch64-apple-darwin/release/bundle/dmg', ext: '.dmg', name: `trust-poker-${version}-macos-arm64.dmg`, required: false },
  { id: 'macos-x64', dir: 'x86_64-apple-darwin/release/bundle/dmg', ext: '.dmg', name: `trust-poker-${version}-macos-x64.dmg`, required: false },
];
const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;
for (const id of only ?? []) {
  if (!ALL.some((i) => i.id === id)) {
    console.error(`collect-release: unknown platform "${id}" (known: ${[...new Set(ALL.map((i) => i.id))].join(', ')})`);
    process.exit(1);
  }
}
const inputs = only ? ALL.filter((i) => only.includes(i.id)).map((i) => ({ ...i, required: true })) : ALL;

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const sums = [];
for (const i of inputs) {
  const dir = path.join(TARGET, i.dir);
  const found = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(i.ext) && f.includes(`_${version}_`)) : [];
  if (found.length !== 1) {
    if (i.required && !args.includes('--allow-missing')) {
      console.error(`collect-release: expected one *${i.ext} of version ${version} in ${path.relative(DESKTOP, dir)}, found ${found.length}`);
      process.exit(1);
    }
    continue;
  }
  const src = path.join(dir, found[0]);
  const dest = path.join(OUT, i.name);
  fs.copyFileSync(src, dest);
  fs.chmodSync(dest, i.ext === '.AppImage' ? 0o755 : 0o644);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
  sums.push(`${hash}  ${i.name}`);
  console.log(`collect-release: ${i.name}  ${(fs.statSync(dest).size / 2 ** 20).toFixed(2)} MiB  ${hash}  (${path.relative(DESKTOP, src)}, built ${fs.statSync(src).mtime.toISOString()})`);
}
fs.writeFileSync(path.join(OUT, 'SHA256SUMS'), sums.join('\n') + '\n');
console.log(`collect-release: ${sums.length} files and SHA256SUMS in ${OUT}`);
