#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// The desktop app version: one number for the installer names, the release tag v<version> in the
// public build repository and the Rust crate (docs/CLIENT.md §8). It is written in five places that
// must agree: src-tauri/tauri.conf.json, src-tauri/Cargo.toml, src-tauri/Cargo.lock (the
// trust-poker-desktop entry), package.json and package-lock.json.
//
//   node scripts/version.mjs                 prints the version; fails if the files disagree
//   node scripts/version.mjs --check <tag>   also fails unless <tag> is v<version>
//   node scripts/version.mjs --set <x.y.z>   writes the version into all five files
//   node scripts/version.mjs --set <x.y>     the same with the patch number of the next commit
//   node scripts/version.mjs --set auto      keeps X.Y, patch number of the next commit
//   node scripts/version.mjs --web           prints X.Y.<commits in HEAD>: the version of a web build
//
// Versions are plain X.Y.Z (no pre-release suffix): every build is a beta build anyway.
// The patch number Z is the number of commits in the build's history (`git rev-list --count`),
// so a later build always has a higher number and the number names a commit (docs/CLIENT.md §8).
// A desktop version is committed before it is tagged, so `--set auto` writes the count of the
// commit that will carry it: HEAD plus one. Commit the five files alone, straight away, and tag
// that commit. Release builds run on shallow clones, which is why the number is committed and not
// computed in CI.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const die = (m) => {
  console.error(`version: ${m}`);
  process.exit(1);
};

/** Each place: how to read the version from the file text and how to replace it. */
const PLACES = [
  { file: 'src-tauri/tauri.conf.json', re: /^( {2}"version": ")([^"]*)(")/m },
  { file: 'src-tauri/Cargo.toml', re: /^(\[package\]\nname = "trust-poker-desktop"\nversion = ")([^"]*)(")/m },
  { file: 'src-tauri/Cargo.lock', re: /^(\[\[package\]\]\nname = "trust-poker-desktop"\nversion = ")([^"]*)(")/m },
  { file: 'package.json', re: /^( {2}"version": ")([^"]*)(")/m },
  { file: 'package-lock.json', re: /^( {2}"version": ")([^"]*)(")/m },
  { file: 'package-lock.json', re: /^( {4}"": \{\n {6}"name": "@trust-poker\/desktop",\n {6}"version": ")([^"]*)(")/m },
];

function read() {
  return PLACES.map((p) => {
    const text = fs.readFileSync(path.join(DESKTOP, p.file), 'utf8');
    const m = p.re.exec(text);
    if (!m) die(`no version found in ${p.file} (pattern ${p.re})`);
    return { ...p, version: m[2] };
  });
}

const args = process.argv.slice(2);
const val = (f) => (args.includes(f) ? (args[args.indexOf(f) + 1] ?? die(`${f} needs a value`)) : undefined);

/** Commits reachable from HEAD. */
function commitCount() {
  try {
    const n = Number(execFileSync('git', ['-C', DESKTOP, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim());
    if (execFileSync('git', ['-C', DESKTOP, 'rev-parse', '--is-shallow-repository'], { encoding: 'utf8' }).trim() === 'true') die('shallow clone: the commit count is not the real one');
    return n;
  } catch (e) {
    return die(`cannot count commits: ${e.message.split('\n')[0]}`);
  }
}
const majorMinor = (v) => v.split('.').slice(0, 2).join('.');

let set = val('--set');
if (set !== undefined) {
  if (set === 'auto') set = `${majorMinor(read()[0].version)}.${commitCount() + 1}`;
  else if (/^(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(set)) set = `${set}.${commitCount() + 1}`;
  if (!SEMVER.test(set)) die(`"${set}" is not X.Y.Z, X.Y or auto`);
  for (const p of PLACES) {
    const file = path.join(DESKTOP, p.file);
    const text = fs.readFileSync(file, 'utf8');
    if (!p.re.test(text)) die(`no version found in ${p.file}`);
    fs.writeFileSync(file, text.replace(p.re, `$1${set}$3`));
  }
}

const found = read();
const versions = [...new Set(found.map((p) => p.version))];
if (versions.length !== 1) die(`the files disagree: ${found.map((p) => `${p.file} ${p.version}`).join(', ')}`);
const version = versions[0];
if (!SEMVER.test(version)) die(`version "${version}" is not X.Y.Z`);

const tag = val('--check');
if (tag !== undefined && tag !== `v${version}`) die(`tag ${tag} does not match the app version ${version} (expected v${version})`);

console.log(args.includes('--web') ? `${majorMinor(version)}.${commitCount()}` : version);
