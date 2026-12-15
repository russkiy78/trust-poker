// SPDX-License-Identifier: MIT OR Apache-2.0
import fs from 'node:fs';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { iTrustPokerAbi } from './abi/ITrustPoker';
import { ANVIL_KEYS, identityFor, withSessionSigner } from './accounts';
import { parseDeployment } from './deployment';
import { emptySeat, handPlayer, idleHand, mockTable, ob } from './mock';
import { HandState, ObligationKind, RedealStep } from './types';

const MNEMONIC = 'test test test test test test test test test test test junk';

describe('dev accounts', () => {
  it('are the anvil mnemonic accounts 0..9', () => {
    ANVIL_KEYS.forEach((k, i) => {
      expect(privateKeyToAccount(k.privateKey).address).toBe(k.address);
      expect(mnemonicToAccount(MNEMONIC, { addressIndex: i }).address).toBe(k.address);
    });
    expect(identityFor(1).owner.address).toBe(ANVIL_KEYS[0]!.address);
    expect(() => identityFor(11)).toThrow();
  });

  it('session signer differs from the owner', () => {
    const id = withSessionSigner(identityFor(2), '0xce24787e5eb5f1dd0386dd8a4d327e61a1cb68ac925877d2df018a8d0f76c0e9');
    expect(id.owner.address).toBe(ANVIL_KEYS[1]!.address);
    expect(id.signer.address).toBe('0x24f9f462D5D11aef81ac5E1973F8979c1Dd1fFA8');
    expect(id.mode).toBe('session');
  });
});

describe('deployment file', () => {
  it('parses deployment.json', () => {
    expect(parseDeployment(null).kind).toBe('missing');
    expect(parseDeployment({ status: 'no-contracts', chainId: 31337, rpcUrl: 'http://127.0.0.1:8545' }).kind).toBe('no-contracts');
    const d = parseDeployment({
      status: 'deployed',
      chainId: 31337,
      rpcUrl: 'http://127.0.0.1:8545',
      core: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
      bank: '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512',
    });
    expect(d.kind).toBe('deployed');
  });
});

type AbiParam = { name: string; type: string; components?: AbiParam[] };
const fn = (name: string) =>
  iTrustPokerAbi.find((x) => x.type === 'function' && x.name === name) as unknown as
    | { inputs: AbiParam[]; outputs: AbiParam[] }
    | undefined;

describe('ABI ↔ TypeScript mirror (contracts/src/interfaces)', () => {
  it('has every function the UI calls', () => {
    for (const name of [
      'createTable', 'setInviteSigner', 'join', 'topUp', 'topUpBond', 'sitOut', 'sitIn', 'leaveTable', 'evict',
      'startHand', 'submitKey', 'submitShuffle', 'submitShuffleLast', 'submitShares', 'submitReencrypt', 'submitRedeal', 'submitBlinds',
      'submitOpenings', 'act', 'muck', 'timeout', 'settle', 'tableView', 'handView', 'obligations', 'card',
      'redealView', 'bank', 'nextTableId', 'setOperator', 'revokeGrant', 'grantId', 'grantSpent',
      'grantRevoked', 'nextHand', 'submitNextKey', 'submitNextShuffle', 'submitNextShuffleLast', 'sigmaVerifier', 'shuffleVerifier',
      'submitRecoveryShares', 'complainEscrow', 'designate',
    ]) {
      expect(fn(name), name).toBeDefined();
    }
  });

  it('calls: decks as Point[104], keys with escrows, the seat key, recovery and complaints, a new deck\'s re-encryption, round and exclusion (PROTOCOL §4.2, §6.1, §6.2, §6.13, §8.11, §9)', () => {
    expect(fn('submitShuffle')!.inputs.map((i) => i.type)).toEqual(['uint256', 'tuple[104]', 'tuple[104]', 'bytes']);
    expect(fn('join')!.inputs.map((i) => i.name)).toEqual(['tableId', 'seat', 'buyIn', 'botKind', 'encPk', 'keyProof', 'inviteSig', 'grant', 'grantSig']);
    // PROTOCOL §6.1: the hand key and the board key with their proofs, the board key's escrow.
    expect(fn('submitKey')!.inputs.map((i) => i.name)).toEqual(['tableId', 'keys']);
    const keys = fn('submitKey')!.inputs[1]!.components!;
    expect(keys.map((c) => c.name)).toEqual(['pk', 'pkProof', 'bpk', 'bpkProof', 'escrow']);
    expect(keys[4]!.components!.map((c) => `${c.name}:${c.type}`)).toEqual(['A:tuple[]', 'ct:uint256[]']);
    expect(fn('submitNextKey')!.inputs.map((i) => i.name)).toEqual(['tableId', 'handId', 'participants', 'keys']);
    expect(fn('submitNextKey')!.inputs[3]!.components!.map((c) => c.name)).toEqual(keys.map((c) => c.name));
    expect(fn('designate')!.inputs.map((i) => i.name)).toEqual(['tableId']);
    expect(fn('submitRecoveryShares')!.inputs.map((i) => i.name)).toEqual(['tableId', 'escrow', 'batches']);
    expect(fn('complainEscrow')!.inputs.map((i) => i.name)).toEqual(['tableId', 'handId', 'dealerSeat', 'escrow', 'K', 'proof']);
    expect(fn('submitReencrypt')!.inputs.map((i) => i.name)).toEqual(['tableId', 'holeH1', 'holeH2', 'holeProof']);
    expect(fn('submitReencrypt')!.inputs.map((i) => i.type)).toEqual(['uint256', 'tuple[2]', 'tuple[2]', 'tuple']);
    expect(fn('submitRedeal')!.inputs.map((i) => i.type)).toEqual(['uint256', 'tuple[104]', 'tuple[104]', 'bytes']);
    expect(fn('submitBlinds')!.inputs.map((i) => i.name)).toEqual(['tableId', 'candidates', 'b1', 'b2', 'proof']);
    expect(fn('submitOpenings')!.inputs.map((i) => i.name)).toEqual(['tableId', 'candidates', 'e', 'proof']);
    const reenc = fn('submitReencrypt')!.inputs[3]!.components!.map((c) => c.name);
    expect(reenc).toEqual(['T0', 'T1', 'T2', 'z', 'zr']);
    const blind = fn('submitBlinds')!.inputs[4]!.components!.map((c) => c.name);
    expect(blind).toEqual(['U1', 'U2', 'z']);
    const redeal = fn('redealView')!.outputs[0]!.components!.map((c) => c.name);
    expect(redeal.sort()).toEqual(['candC1', 'candC2', 'cleanMask', 'deckGen', 'holeH1', 'holeH2', 'holders', 'pairS1', 'pairZ', 'passEnd', 'passStart', 'step', 'targets'].sort());
    const point = fn('handView')!.outputs[0]!.components!.find((c) => c.name === 'J')!.components!.map((c) => c.name);
    expect(point).toEqual(['xHi', 'xLo', 'yHi', 'yLo']);
  });

  it('events: RedealRound without hole cards, HolesReencrypted per seat (PROTOCOL §9.2)', () => {
    const ev = (name: string) =>
      (iTrustPokerAbi.find((x) => x.type === 'event' && x.name === name) as unknown as { inputs: (AbiParam & { indexed: boolean })[] } | undefined)?.inputs.map(
        (i) => `${i.name}${i.indexed ? '*' : ''}`,
      );
    expect(ev('RedealRound')).toEqual(['tableId*', 'handId*', 'round*', 'deckGen', 'deck']);
    expect(ev('HolesReencrypted')).toEqual(['tableId*', 'handId*', 'seat*', 'deckGen', 'holeH1', 'holeH2']);
  });

  it('events: keys with escrows, complaints and recovery (PROTOCOL §6.13, §8.11)', () => {
    const ev = (name: string) =>
      (iTrustPokerAbi.find((x) => x.type === 'event' && x.name === name) as unknown as { inputs: (AbiParam & { indexed: boolean })[] } | undefined)?.inputs.map(
        (i) => `${i.name}${i.indexed ? '*' : ''}`,
      );
    expect(ev('KeySubmitted')).toEqual(['tableId*', 'handId*', 'seat*', 'pk', 'bpk', 'escrow']);
    expect(ev('EscrowComplaint')).toEqual(['tableId*', 'handId*', 'dealerSeat*', 'complainerSeat', 'prepared']);
    expect(ev('RecoveryStarted')).toEqual(['tableId*', 'handId*', 'recoveredSeat*', 'cardMask']);
    expect(ev('RecoverySharesSubmitted')).toEqual(['tableId*', 'handId*', 'seat*', 'recoveredSeat', 'cards', 'd']);
  });

  it('enums match contracts/src/interfaces/ITrustPokerTypes.sol', () => {
    const sol = fs.readFileSync(new URL('../../../../contracts/src/interfaces/ITrustPokerTypes.sol', import.meta.url), 'utf8');
    const members = (name: string) => {
      const body = new RegExp(`enum ${name} \\{([^}]*)\\}`).exec(sol)?.[1] ?? '';
      return body
        .split('\n')
        .map((l) => l.replace(/\/\/.*$/, '').trim().replace(/,$/, ''))
        .filter(Boolean);
    };
    const order = (e: Record<string, number>) => Object.entries(e).sort((a, b) => a[1] - b[1]).map(([k]) => k);
    expect(order(RedealStep)).toEqual(members('RedealStep'));
    expect(order(ObligationKind)).toEqual(members('ObligationKind'));
    expect(order(HandState)).toEqual(members('HandState'));
  });

  it('struct fields match the mirror', () => {
    const tableView = fn('tableView')!.outputs[0]!;
    const seat = tableView.components!.find((c) => c.name === 'seats')!.components!.map((c) => c.name);
    expect(seat.sort()).toEqual(Object.keys(emptySeat()).sort());

    const table = tableView.components!.map((c) => c.name);
    expect(table.sort()).toEqual(Object.keys(mockTable([])).sort());
    const hand = fn('handView')!.outputs[0]!.components!.map((c) => c.name);
    expect(hand.sort()).toEqual(Object.keys(idleHand()).sort());
    const players = fn('handView')!.outputs[0]!.components!.find((c) => c.name === 'players')!.components!.map((c) => c.name);
    expect(players.sort()).toEqual(Object.keys(handPlayer(0)).sort());
    const obl = fn('obligations')!.outputs[0]!.components!.map((c) => c.name);
    expect(obl.sort()).toEqual(Object.keys(ob(0, ObligationKind.Key)).sort());
  });
});
