// SPDX-License-Identifier: UNLICENSED
// Deployment records: the bots play only a record of the core they are written for.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CORE_LIBRARY, REPO_ROOT, betaNetworkId, checkDeploymentRecord, testnetNetwork, type DeploymentRecord } from './config';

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
