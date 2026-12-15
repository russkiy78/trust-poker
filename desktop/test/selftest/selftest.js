// SPDX-License-Identifier: MIT OR Apache-2.0
// Runs inside the desktop webview (scripts/selftest.mjs builds a debug app with this page as
// its frontend). Exercises every shell command through the real adapter and IPC, the opener scope,
// the close guard, the capability ACL and the CSP, and posts the results to the local test server
// in phases; the last phase closes the window.
import { isDesktop, walletStore, saveFile, setCloseGuard, openExternal } from './adapter.js';
import { invoke } from './vendor/core.js';
import { listen } from './vendor/event.js';

const cfg = await (await fetch('./selftest-config.json')).json();
const results = {};
const logEl = document.getElementById('log');

async function step(name, fn) {
  try {
    results[name] = { ok: true, value: await fn() };
  } catch (e) {
    results[name] = { ok: false, error: { kind: e?.kind ?? null, message: String(e?.message ?? e) } };
  }
  logEl.textContent = Object.entries(results)
    .map(([k, v]) => `${v.ok ? 'ok  ' : 'err '} ${k}`)
    .join('\n');
}

await step('isDesktop', () => isDesktop());
await step('wallet', async () => {
  const blob = crypto.getRandomValues(new Uint8Array(4096));
  await walletStore.save(blob);
  const back = await walletStore.load();
  const same = !!back && back.length === blob.length && back.every((x, i) => x === blob[i]);
  await walletStore.save(new Uint8Array([9, 9, 9]), 'second');
  const second = await walletStore.load('second');
  const removed = await walletStore.remove();
  const removedSecond = await walletStore.remove('second');
  const after = await walletStore.load();
  return { same, second: Array.from(second ?? []), removed, removedSecond, after };
});
await step('walletBadSlot', () => walletStore.save(new Uint8Array([1]), '../x'));
// save_file: only the refusals (a valid call opens the native "Save as" dialog and waits for the user).
await step('saveBadNameAdapter', () => saveFile('../x.json', new Uint8Array([1])));
await step('saveBadNameShell', () => invoke('save_file', new Uint8Array([1]), { headers: { 'x-file-name': '../x.json' } }));
await step('saveNoName', () => invoke('save_file', new Uint8Array([1])));
await step('saveEmpty', () => invoke('save_file', new Uint8Array(0), { headers: { 'x-file-name': 'x.json' } }));
await step('downloadLinkStaysInApp', async () => {
  // A download link to an object URL is a navigation the shell refuses: nothing is downloaded.
  const url = URL.createObjectURL(new Blob(['{}'], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'x.json';
  document.body.append(a);
  a.click();
  a.remove();
  await new Promise((r) => setTimeout(r, 500));
  return location.href;
});

// Security checks: each of these must fail.
await step('deniedCoreCommand', () => invoke('plugin:app|version'));
await step('deniedWindowCommand', () => invoke('plugin:window|set_title', { label: 'main', value: 'x' }));
await step('deniedWindowDestroy', () => invoke('plugin:window|destroy', { label: 'main' }));
await step('deniedOpenPath', () => invoke('plugin:opener|open_path', { path: '/etc/passwd' }));
await step('deniedRevealItem', () => invoke('plugin:opener|reveal_item_in_dir', { paths: ['/etc/passwd'] }));
await step('deniedDialog', () => invoke('plugin:dialog|message', { message: 'x' }));
await step('deniedEventListen', () => listen('trust-poker://selftest', () => {}));
await step('deniedRemovedCommand', () => invoke('prover_info'));

// External links: the system opener is a stub in this test (it records the URL).
await step('openAllowed', () => openExternal('https://testnet.plasmascan.to/address/0x0000000000000000000000000000000000000001'));
await step('openRefusedByAdapter', () => openExternal('https://evil.example/'));
await step('openRefusedByShell', () => invoke('plugin:opener|open_url', { url: 'https://faucet.circle.com.evil.example/' }));
await step('openRefusedHttp', () => invoke('plugin:opener|open_url', { url: 'http://faucet.circle.com/' }));
await step('linkClick', () => {
  // The opener plugin's click handler sends target=_blank links to the system browser.
  const a = document.createElement('a');
  a.href = 'https://faucet.circle.com/?from=selftest';
  a.target = '_blank';
  a.textContent = 'faucet';
  document.body.append(a);
  a.click();
  return location.href;
});
await step('cspBlocksPlainHttp', () => fetch('http://example.org/').then((r) => r.status));
await step('cspBlocksEval', () => {
  // eslint-disable-next-line no-eval
  return (0, eval)('1 + 1');
});
await step('cspAllowsHttps', async () => {
  // A request that CSP allows; network failures are fine, a CSP violation is not.
  try {
    await fetch('https://example.org/');
    return 'reached';
  } catch (e) {
    return `fetch failed: ${e}`;
  }
});

const post = (phase, body) =>
  fetch(`${cfg.server}/report?phase=${phase}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'text/plain' } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Close guard. The self-test build grants core:window:allow-close (the app does not) so that the
// page can request a close the way the window button does (Window::close emits CloseRequested).
await step('closeGuardBadText', () => setCloseGuard(true, { message: '   ' }));
await step('closeGuardSet', () => setCloseGuard(true, { message: 'Self-test: a hand is in progress. Close anyway?', closeLabel: 'Close anyway', stayLabel: 'Stay' }));
await post(1, results);
await step('closeWhileGuarded', async () => {
  await invoke('plugin:window|close', { label: 'main' });
  await sleep(1500);
  return 'window still open';
});
await post(2, results);
await step('closeGuardClear', () => setCloseGuard(false));
await post(3, results);
await sleep(300);
await invoke('plugin:window|close', { label: 'main' }); // must close the window and quit the app
logEl.textContent += '\n\nclose requested';
