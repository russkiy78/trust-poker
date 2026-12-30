// SPDX-License-Identifier: MIT OR Apache-2.0
// Unit tests of the adapter's pure parts (node --test adapter/index.test.ts; Node strips the types).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EXTERNAL_LINKS, SAVE_FILE_NAME, allowedExternalUrl } from './index.ts';

test('allowed external links', () => {
  for (const url of [
    'https://faucet.circle.com',
    'https://faucet.circle.com/',
    'https://faucet.circle.com/?network=plasma',
    'https://testnet.plasmascan.to/tx/0xabc',
    'https://TESTNET.plasmascan.to/address/0x1#tokens',
    'https://openfaucet.org/',
    'https://plasmascan.to/address/0x1',
    'https://stargate.finance/bridge?srcChain=ethereum&dstChain=plasma',
    'https://www.coingecko.com/en/coins/plasma',
    'https://github.com/russkiy78/trust-poker-beta',
    'https://github.com/russkiy78/trust-poker-beta/releases/latest',
  ]) {
    assert.ok(allowedExternalUrl(url), url);
  }
});

test('refused external links', () => {
  for (const url of [
    'http://faucet.circle.com/',
    'https://faucet.circle.com.evil.org/',
    'https://faucet.circle.com@evil.org/',
    'https://user@faucet.circle.com/',
    'https://faucet.circle.com:8443/',
    'https://evil.org/https://faucet.circle.com',
    'https://github.com/russkiy78/trust-poker-beta-fake',
    'https://github.com/russkiy78/trust-poker-beta/../../evil/repo',
    'https://github.com/russkiy78',
    'https://docs.plasma.org/',
    'https://evil.plasmascan.to/',
    'https://www.coingecko.com/en/coins/bitcoin',
    'https://www.coingecko.com/en/coins/plasma-fake',
    'https://faucet.quicknode.com/plasma',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'not a url',
  ]) {
    assert.equal(allowedExternalUrl(url), null, url);
  }
});

test('the list matches the opener scope of the capability', () => {
  const cap = JSON.parse(fs.readFileSync(new URL('../src-tauri/capabilities/main.json', import.meta.url), 'utf8'));
  const opener = cap.permissions.find((p: unknown) => typeof p === 'object' && (p as { identifier: string }).identifier === 'opener:allow-open-url');
  const urls = (opener.allow as { url: string }[]).map((a) => a.url).sort();
  assert.deepEqual(urls, EXTERNAL_LINKS.flatMap((u) => [u, `${u}/*`]).sort());
});

test('every network profile can open its explorer and the pages where to get its tokens', () => {
  const dir = new URL('../../networks/', import.meta.url);
  const profiles = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'index.json');
  assert.ok(profiles.length > 0, 'no profiles in networks/');
  for (const f of profiles) {
    const p = JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8'));
    const urls = [p.explorerUrl, ...p.faucets.map((x: { url: string }) => x.url)].filter((u: string) => u.startsWith('https://'));
    for (const u of urls) assert.ok(allowedExternalUrl(u), `networks/${f}: ${u} is not in EXTERNAL_LINKS (and the opener capability)`);
  }
});

test('file names saveFile may suggest (the same rule as src-tauri/src/save.rs)', () => {
  for (const name of ['trust-poker-wallet-backup.json', 'trust-poker-master-key-backup.json', 'a.json', `${'x'.repeat(59)}.json`]) {
    assert.ok(SAVE_FILE_NAME.test(name), name);
  }
  for (const name of ['', '.json', '.hidden.json', '-flag.json', 'backup.txt', 'backup.json.exe', '../backup.json', 'dir/backup.json', 'back up.json', 'резерв.json', `${'x'.repeat(60)}.json`]) {
    assert.ok(!SAVE_FILE_NAME.test(name), name);
  }
});
