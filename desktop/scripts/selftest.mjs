#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// Webview self-test of the desktop shell (desktop/README.md, "Tests"). Builds a debug app whose
// frontend is test/selftest/ plus the adapter (adapter/index.ts, types stripped), launches it once,
// and checks what the page reports: every command through the real IPC (raw-byte payloads and
// headers), wallet storage, the opener scope and link clicks (with a stub `xdg-open` that records
// URLs instead of starting a browser), the close guard (a guarded close keeps the app running, an
// unguarded one quits it), the capability ACL and the CSP.
//
//   node scripts/selftest.mjs [--keep]
//
// The window appears on the current display for a few seconds. App data goes to a temporary
// XDG_DATA_HOME, so the real app data directory is untouched.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(DESKTOP, 'build', 'selftest');
const args = process.argv.slice(2);
const log = (m) => console.log(`selftest: ${m}`);
const failures = [];
const check = (cond, what) => {
  if (cond) log(`ok   ${what}`);
  else {
    failures.push(what);
    console.error(`selftest: FAIL ${what}`);
  }
};

// ------------------------------------------------------------------ server: the page's reports
const phases = new Map(); // phase -> { promise, resolve }
const phase = (n) => {
  if (!phases.has(n)) {
    let resolve;
    const promise = new Promise((r) => (resolve = r));
    phases.set(n, { promise, resolve });
  }
  return phases.get(n);
};
const server = http.createServer((req, res) => {
  const cors = { 'access-control-allow-origin': '*' };
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST' && url.pathname === '/report') {
    let body = '';
    req.setEncoding('utf8').on('data', (d) => (body += d));
    req.on('end', () => {
      res.writeHead(204, cors).end();
      phase(Number(url.searchParams.get('phase') ?? 1)).resolve(JSON.parse(body));
    });
    return;
  }
  res.writeHead(404, cors).end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const serverUrl = `http://127.0.0.1:${server.address().port}`;

// ------------------------------------------------------------------ frontend: page + compiled adapter + @tauri-apps/api
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'vendor'), { recursive: true });
for (const f of fs.readdirSync(path.join(DESKTOP, 'test', 'selftest'))) fs.copyFileSync(path.join(DESKTOP, 'test', 'selftest', f), path.join(OUT, f));
const api = path.join(DESKTOP, 'node_modules', '@tauri-apps', 'api');
for (const f of fs.readdirSync(api)) if (f.endsWith('.js')) fs.copyFileSync(path.join(api, f), path.join(OUT, 'vendor', f));
fs.cpSync(path.join(api, 'external'), path.join(OUT, 'vendor', 'external'), { recursive: true });
// The adapter uses erasable TypeScript only (adapter/tsconfig.json): strip the types, point the
// bare import at the copied @tauri-apps/api files.
const adapterJs = stripTypeScriptTypes(fs.readFileSync(path.join(DESKTOP, 'adapter', 'index.ts'), 'utf8'))
  .replaceAll("'@tauri-apps/api/core'", "'./vendor/core.js'");
fs.writeFileSync(path.join(OUT, 'adapter.js'), adapterJs);
fs.writeFileSync(path.join(OUT, 'selftest-config.json'), JSON.stringify({ server: serverUrl }));

// ------------------------------------------------------------------ build (debug, test frontend, test server allowed by CSP)
const exe = path.join(DESKTOP, 'src-tauri', 'target', 'debug', 'trust-poker');
{
  // Always rebuilt: the page (with this run's server port) is embedded in the binary.
  const conf = {
    // No beforeBuildCommand: the frontend is the self-test page, not app/dist (null removes the key).
    build: { frontendDist: '../build/selftest', beforeBuildCommand: null },
    app: {
      security: {
        csp: { 'connect-src': "'self' ipc: http://ipc.localhost https: wss: http://127.0.0.1:*" },
        // Test only: lets the page request a window close like the close button does.
        capabilities: ['main', { identifier: 'selftest-close', windows: ['main'], permissions: ['core:window:allow-close'] }],
      },
    },
  };
  const confFile = path.join(OUT, '..', 'selftest.conf.json');
  fs.writeFileSync(confFile, JSON.stringify(conf));
  log('building the debug app with the self-test frontend');
  const b = spawnSync('npx', ['tauri', 'build', '--debug', '--no-bundle', '--config', confFile], { cwd: DESKTOP, stdio: 'inherit' });
  if (b.status !== 0) throw new Error('tauri build failed');
}

// ------------------------------------------------------------------ run once
const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-poker-selftest-'));
// Stub opener: the opener plugin runs `xdg-open <url>` first (crate `open`); record instead of browsing.
const stubDir = path.join(dataHome, 'bin');
const opened = path.join(dataHome, 'opened.txt');
fs.mkdirSync(stubDir);
fs.writeFileSync(path.join(stubDir, 'xdg-open'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${opened}'\n`, { mode: 0o755 });
log(`launching ${path.relative(DESKTOP, exe)} (XDG_DATA_HOME=${dataHome}, stub xdg-open)`);
const app = spawn(exe, [], { env: { ...process.env, XDG_DATA_HOME: dataHome, PATH: `${stubDir}:${process.env.PATH}` }, stdio: 'inherit' });
let exitCode = null;
const exited = new Promise((r) => app.on('exit', (code, signal) => r((exitCode = code ?? signal))));
const within = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: nothing within ${ms / 1000} s`)), ms))]);
let r;
let alive2 = false;
let quit = false;
try {
  r = await within(phase(1).promise, 60_000, 'phase 1 report');
  r = await within(phase(2).promise, 30_000, 'phase 2 report');
  alive2 = exitCode === null;
  r = await within(phase(3).promise, 30_000, 'phase 3 report');
  quit = await within(exited, 15_000, 'app exit after the unguarded close').then(() => true, () => false);
} finally {
  if (exitCode === null) app.kill('SIGTERM');
  server.close();
}

// ------------------------------------------------------------------ checks
fs.writeFileSync(path.join(OUT, '..', 'selftest-report.json'), JSON.stringify(r, null, 2));
const ok = (k) => r[k]?.ok === true;
const errKind = (k) => (r[k]?.ok === false ? r[k].error.kind : `(no error: ${JSON.stringify(r[k])})`);
check(r.isDesktop?.value === true, 'isDesktop() is true');
const w = r.wallet?.value;
check(ok('wallet') && w.same && w.removed && w.removedSecond && w.after === null && w.second.join() === '9,9,9', `wallet save/load/remove ${JSON.stringify(w)}`);
check(errKind('walletBadSlot') === 'invalid', 'bad wallet slot rejected');
const walletDir = path.join(dataHome, 'com.trustpoker.desktop', 'wallet');
check(fs.existsSync(walletDir) && (fs.statSync(walletDir).mode & 0o777) === 0o700, 'wallet directory mode 0700');
check(errKind('saveBadNameAdapter') === 'invalid' && errKind('saveBadNameShell') === 'invalid', 'save_file refuses a file name with a path (adapter and shell)');
check(errKind('saveNoName') === 'invalid' && errKind('saveEmpty') === 'invalid', 'save_file refuses a missing name and empty contents');
check(ok('downloadLinkStaysInApp') && /^(tauri:\/\/localhost|http:\/\/tauri\.localhost)\//.test(r.downloadLinkStaysInApp.value), `a blob: download link stays in the app (${r.downloadLinkStaysInApp?.value})`);
check(r.deniedCoreCommand?.ok === false, `ungranted core command denied (${r.deniedCoreCommand?.error?.message})`);
check(r.deniedWindowCommand?.ok === false, `ungranted window command denied (${r.deniedWindowCommand?.error?.message})`);
check(r.deniedWindowDestroy?.ok === false, 'window destroy denied');
check(r.deniedOpenPath?.ok === false && r.deniedRevealItem?.ok === false, `opener path commands denied (${r.deniedOpenPath?.error?.message})`);
check(r.deniedDialog?.ok === false, 'no dialog commands');
check(r.deniedEventListen?.ok === false, `event listening denied (${r.deniedEventListen?.error?.message})`);
check(r.deniedRemovedCommand?.ok === false, `removed prover command unknown (${r.deniedRemovedCommand?.error?.message})`);
const openedUrls = fs.existsSync(opened) ? fs.readFileSync(opened, 'utf8').trim().split('\n') : [];
check(ok('openAllowed') && openedUrls.includes('https://testnet.plasmascan.to/address/0x0000000000000000000000000000000000000001'), `openExternal(explorer) reached the system opener (${openedUrls.join(', ')})`);
check(errKind('openRefusedByAdapter') === 'invalid', 'openExternal refuses a link outside the allow-list');
check(r.openRefusedByShell?.ok === false && r.openRefusedHttp?.ok === false, `opener scope refuses look-alike and http links (${r.openRefusedByShell?.error?.message})`);
check(openedUrls.includes('https://faucet.circle.com/?from=selftest') && ok('linkClick'), 'a target=_blank faucet link opens in the system browser, the window stays');
check(openedUrls.every((u) => /^https:\/\/(faucet\.circle\.com|testnet\.plasmascan\.to)\//.test(u)), 'nothing else was opened');
check(errKind('closeGuardBadText') === 'invalid', 'close guard rejects a blank message');
check(ok('closeGuardSet') && ok('closeWhileGuarded') && alive2, 'guarded close: the app keeps running (confirmation dialog shown)');
check(ok('closeGuardClear') && quit && exitCode === 0, `unguarded close quits the app (exit ${exitCode})`);
check(r.cspBlocksPlainHttp?.ok === false, `CSP blocks plain http (${r.cspBlocksPlainHttp?.error?.message})`);
check(r.cspBlocksEval?.ok === false, `CSP blocks eval (${r.cspBlocksEval?.error?.message})`);
check(ok('cspAllowsHttps'), `CSP allows https: ${r.cspAllowsHttps?.value}`);

if (!args.includes('--keep')) fs.rmSync(dataHome, { recursive: true, force: true });
if (failures.length) {
  console.error(`selftest: ${failures.length} failure(s); report in build/selftest-report.json`);
  process.exit(1);
}
log('all checks passed');
process.exit(0);
