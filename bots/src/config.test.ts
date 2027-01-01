// SPDX-License-Identifier: MIT OR Apache-2.0
// Deployment records: the bots play only a record of the core they are written for. The operator's
// own addresses come from the env files' *_ADDRESS lines only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CORE_LIBRARY, REPO_ROOT, appNetworkIds, betaNetworkId, checkDeploymentRecord, ownAddresses, readableNetwork, testnetNetwork, type DeploymentRecord } from './config';
import { Engine, type EngineOptions } from './engine';

const recordFile = path.join(REPO_ROOT, 'contracts/deployments', `${betaNetworkId()}.json`);
const current = (): DeploymentRecord => JSON.parse(fs.readFileSync(recordFile, 'utf8')) as DeploymentRecord;

describe('deployment record of the current core', () => {
  it('accepts the committed record of the beta network', () => {
    expect(() => checkDeploymentRecord(current(), recordFile)).not.toThrow();
    expect(testnetNetwork(betaNetworkId()).deployment.core).toBe(current().core);
  });

  it('refuses a record of an older core (its libraries lack RedealLib)', () => {
    const older = current();
    const libraries = { ...older.libraries };
    delete libraries[CORE_LIBRARY];
    libraries.RecoveryLib = '0x0000000000000000000000000000000000000001';
    expect(() => checkDeploymentRecord({ ...older, libraries }, 'older.json')).toThrow(/no RedealLib .*older core/);
    expect(() => checkDeploymentRecord({ ...older, libraries: undefined }, 'older.json')).toThrow(/no RedealLib/);
  });

  it('refuses a record without the dollar token or the verifiers', () => {
    expect(() => checkDeploymentRecord({ ...current(), token: undefined }, 'x.json')).toThrow(/no dollar token/);
    expect(() => checkDeploymentRecord({ ...current(), verifiers: { sigma: current().verifiers!.sigma } }, 'x.json')).toThrow(/verifiers/);
  });
});

describe('real money', () => {
  const { real } = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'networks/index.json'), 'utf8')) as { real: string };

  it('the bots refuse the network with real money, deployed or not', () => {
    expect(() => testnetNetwork(real)).toThrow(`${real} is not a test network: the bots play on test networks only`);
    expect(() => testnetNetwork(real, ['https://rpc.example.org'])).toThrow(/test networks only/);
  });

  it('a network read for the activity report is no network to play on: the engine refuses it', async () => {
    const network = readableNetwork(real);
    expect(network).toMatchObject({ id: real, local: false, profile: { testnet: false } });
    await expect(Engine.create({ network, roster: [] } as unknown as EngineOptions, null as never, null as never)).rejects.toThrow(`${real} is not a test network`);
  });

  it("the app's networks: test money first, then real money", () => {
    expect(appNetworkIds()).toEqual([betaNetworkId(), real]);
  });
});

describe('own addresses', () => {
  it('reads every *_ADDRESS of the env files, nothing else', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-env-'));
    try {
      fs.writeFileSync(path.join(dir, 'net.env'), `DEPLOYER_ADDRESS=0x00000000000000000000000000000000000000Aa\nDEPLOYER_PRIVATE_KEY=0x${'1'.repeat(64)}\nRPC_URL=https://x\n`);
      fs.writeFileSync(path.join(dir, 'net-lobby.env'), 'export PLAYER1_ADDRESS="0x00000000000000000000000000000000000000bB" # bot\nPLAYER2_ADDRESS=not-an-address\n');
      fs.writeFileSync(path.join(dir, 'notes.txt'), 'X_ADDRESS=0x00000000000000000000000000000000000000cc\n');
      expect(ownAddresses(dir).sort()).toEqual(['0x00000000000000000000000000000000000000aa', '0x00000000000000000000000000000000000000bb']);
      expect(ownAddresses(path.join(dir, 'missing'))).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
