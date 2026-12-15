// SPDX-License-Identifier: MIT OR Apache-2.0
// Key derivation (PROTOCOL.md §11), master secret from the EIP-712 MasterKey
// signature, the participants' fingerprint (§6.10) and the proof context (ARCHITECTURE.md §5.2). Golden vectors freeze the
// encoding documented in src/protocol/README.md; changing them is a protocol change.
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hashTypedData, hexToBytes, keccak256, toBytes, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { beforeAll, describe, expect, it } from 'vitest';
import { R } from './constants';
import { getCrypto, type Crypto } from './crypto';
import { DOMAINS, proofContext } from './ctx';
import {
  HAND_SALT,
  PREPARED_SALT_PREFIX,
  SECP256K1_N,
  SEAT_SALT,
  SESSION_SALT,
  NonDeterministicSignerError,
  deriveHandKey,
  deriveMasterSecret,
  deriveScalar,
  derivePreparedHandKey,
  deriveSeatKey,
  deriveSessionKey,
  handKeyPair,
  keyInfo,
  masterKeyTypedData,
  MASTER_KEY_PURPOSE,
  masterSecretFromSignature,
  participantsFingerprint,
  type HandKeyParams,
} from './keys';
import { bytesToBigInt } from './random';

// anvil dev account 0 (public test key).
const PK0: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ADDR0: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const CORE: Address = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const account0 = privateKeyToAccount(PK0);

const handParams: HandKeyParams = { chainId: 31337n, core: CORE, tableId: 1n, handId: 1n, seat: 0, owner: ADDR0 };

const word = (v: bigint | string): string =>
  (typeof v === 'string' ? v.slice(2).toLowerCase() : v.toString(16)).padStart(64, '0');

let c: Crypto;
let S: Uint8Array;
beforeAll(async () => {
  c = await getCrypto();
  S = await deriveMasterSecret(account0, 31337n, CORE);
});

describe('HKDF primitive', () => {
  it('RFC 5869 test case 1', () => {
    const okm = hkdf(
      sha256,
      hexToBytes('0x0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b'),
      hexToBytes('0x000102030405060708090a0b0c'),
      hexToBytes('0xf0f1f2f3f4f5f6f7f8f9'),
      42,
    );
    expect(bytesToHex(okm)).toBe(
      '0x3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
    );
  });
});

describe('master secret (§11)', () => {
  it('S = keccak256(EIP-712 signature over MasterKey(string purpose))', async () => {
    const data = masterKeyTypedData(31337n, CORE);
    expect(data.domain).toEqual({ name: 'TrustPoker', version: '1', chainId: 31337n, verifyingContract: CORE });
    expect(data.message.purpose).toBe(MASTER_KEY_PURPOSE);
    expect(data.message.purpose.startsWith('Trust Poker master key v1. ')).toBe(true);
    const sig = await account0.signTypedData(data);
    expect(hexToBytes(sig)).toHaveLength(65);
    expect(bytesToHex(S)).toBe(keccak256(sig));
    expect(bytesToHex(masterSecretFromSignature(sig))).toBe(keccak256(sig));
    expect(hashTypedData(data)).toBe(GOLDEN.masterKeyDigest);
    expect(sig).toBe(GOLDEN.masterKeySig);
    expect(bytesToHex(S)).toBe(GOLDEN.master);
  });

  it('depends on chain and core; rejects a non-deterministic signer', async () => {
    const other = await deriveMasterSecret(account0, 31337n, '0x0000000000000000000000000000000000000001');
    expect(bytesToHex(other)).not.toBe(bytesToHex(S));
    let n = 0;
    const flaky = { signTypedData: async () => (n++ === 0 ? GOLDEN.masterKeySig : (`0x12${GOLDEN.masterKeySig.slice(4)}` as Hex)) };
    await expect(deriveMasterSecret(flaky, 31337n, CORE)).rejects.toBeInstanceOf(NonDeterministicSignerError);
  });
});

describe('info encoding', () => {
  it('info = abi.encode(uint256 chainId, address core, uint256 tableId, uint64 handId, uint8 seat, address owner, uint32 counter)', () => {
    const info = keyInfo({ ...handParams, handId: 7n, seat: 3 }, 2);
    const manual = [31337n, CORE, 1n, 7n, 3n, ADDR0, 2n].map((v) => word(v)).join('');
    expect(bytesToHex(info)).toBe(`0x${manual}`);
    expect(info).toHaveLength(224);
  });
});

describe('derived keys (§11)', () => {
  const webCryptoKey = async (salt: string, fields: Parameters<typeof keyInfo>[0], order: bigint) => {
    const key = await crypto.subtle.importKey('raw', new Uint8Array(S), 'HKDF', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(toBytes(salt)), info: new Uint8Array(keyInfo(fields, 0)) },
      key,
      512,
    );
    return bytesToBigInt(new Uint8Array(bits)) % order;
  };

  it('hand, prepared, seat and session keys match an independent WebCrypto HKDF', async () => {
    expect(deriveHandKey(S, handParams)).toBe(await webCryptoKey(HAND_SALT, handParams, R));
    expect(deriveSeatKey(S, { chainId: 31337n, core: CORE, tableId: 1n, seat: 0, owner: ADDR0 })).toBe(
      await webCryptoKey(SEAT_SALT, { ...handParams, handId: 0n }, R),
    );
    const F = GOLDEN.fingerprint2;
    expect(derivePreparedHandKey(S, { ...handParams, fingerprint: F })).toBe(await webCryptoKey(PREPARED_SALT_PREFIX + F, handParams, R));
    const session = deriveSessionKey(S, { chainId: 31337n, core: CORE, owner: ADDR0 });
    expect(BigInt(session.privateKey)).toBe(
      await webCryptoKey(SESSION_SALT, { chainId: 31337n, core: CORE, tableId: 0n, handId: 0n, seat: 0, owner: ADDR0 }, SECP256K1_N),
    );
    expect(session.address).toBe(privateKeyToAccount(session.privateKey).address);
  });

  it('golden vectors (anvil account 0, chain 31337, core 0x5FbD…0aa3, table 1, hand 1, seat 0)', () => {
    expect(deriveHandKey(S, handParams).toString()).toBe(GOLDEN.handKey);
    expect(deriveSeatKey(S, { chainId: 31337n, core: CORE, tableId: 1n, seat: 0, owner: ADDR0 }).toString()).toBe(GOLDEN.seatKey);
    const session = deriveSessionKey(S, { chainId: 31337n, core: CORE, owner: ADDR0 });
    expect(session.privateKey).toBe(GOLDEN.sessionKey);
    expect(session.k).toBe(0n);
  });

  it('session key number k sits in the handId slot (a replacement key uses k + 1)', () => {
    const p = { chainId: 31337n, core: CORE, owner: ADDR0 };
    const second = deriveSessionKey(S, p, 1n);
    expect(second.k).toBe(1n);
    expect(second.privateKey).toBe(GOLDEN.sessionKey1);
    const manual = deriveScalar(S, SESSION_SALT, { chainId: 31337n, core: CORE, tableId: 0n, handId: 1n, seat: 0, owner: ADDR0 }, SECP256K1_N);
    expect(BigInt(second.privateKey)).toBe(manual.key);
  });

  it('signature normalization: v in {0,1} and 64-byte compact give the same S', () => {
    const sig = GOLDEN.masterKeySig;
    const v = parseInt(sig.slice(-2), 16);
    const v01 = (sig.slice(0, -2) + (v - 27).toString(16).padStart(2, '0')) as Hex;
    expect(bytesToHex(masterSecretFromSignature(v01))).toBe(GOLDEN.master);
    // EIP-2098: r ‖ (yParity << 255 | s)
    const r = sig.slice(2, 66);
    const s = BigInt('0x' + sig.slice(66, 130));
    const vs = (BigInt(v - 27) << 255n) | s;
    const compact = ('0x' + r + vs.toString(16).padStart(64, '0')) as Hex;
    expect(bytesToHex(masterSecretFromSignature(compact))).toBe(GOLDEN.master);
    expect(() => masterSecretFromSignature(('0x' + '11'.repeat(63)) as Hex)).toThrow(/bytes/);
    expect(() => masterSecretFromSignature((sig.slice(0, -2) + '05') as Hex)).toThrow(/v = 5/);
  });

  it('keys are canonical and depend on every input', () => {
    const base = deriveHandKey(S, handParams);
    expect(base > 0n && base < R).toBe(true);
    const variants: HandKeyParams[] = [
      { ...handParams, chainId: 1n },
      { ...handParams, core: '0x0000000000000000000000000000000000000001' },
      { ...handParams, tableId: 2n },
      { ...handParams, handId: 2n },
      { ...handParams, seat: 1 },
      { ...handParams, owner: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' },
    ];
    const all = new Set([base, ...variants.map((v) => deriveHandKey(S, v))]);
    expect(all.size).toBe(variants.length + 1);
    // Same fields, different salt → different key.
    expect(deriveScalar(S, PREPARED_SALT_PREFIX + GOLDEN.fingerprint2, handParams, R).key).not.toBe(base);
    expect(deriveScalar(S, SEAT_SALT, handParams, R).key).not.toBe(base);
  });

  it('participants fingerprint (§6.10): keccak256 chain of abi.encode(f, uint8 seat, address owner, Point encPk)', () => {
    expect(participantsFingerprint([])).toBe(`0x${'0'.repeat(64)}`);
    expect(participantsFingerprint([{ seat: 1, owner: ADDR0, encPk: c.mulG(2n) }])).toBe(GOLDEN.fingerprint1);
    const two = [
      { seat: 1, owner: ADDR0, encPk: c.mulG(2n) },
      { seat: 4, owner: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as Address, encPk: c.mulG(3n) },
    ];
    expect(participantsFingerprint(two)).toBe(GOLDEN.fingerprint2);
    expect(participantsFingerprint([two[1]!, two[0]!])).not.toBe(GOLDEN.fingerprint2);
    // Another seat key at the same seat (a new occupant) is another set of participants.
    expect(participantsFingerprint([two[0]!, { ...two[1]!, encPk: c.mulG(5n) }])).not.toBe(GOLDEN.fingerprint2);
  });

  it('pk = sk·G', () => {
    const kp = handKeyPair(c, S, handParams);
    expect(kp.pk.equals(c.mulG(kp.sk))).toBe(true);
  });
});

describe('proof context (ARCHITECTURE §5.2)', () => {
  it('domains are keccak256 of the v2 domain strings (contracts/src/core/Ctx.sol)', () => {
    expect(Object.keys(DOMAINS).sort()).toEqual(['escrow', 'hand', 'seat', 'shuffle']);
    expect(DOMAINS.seat).toBe(keccak256(toBytes('TrustPoker.v2.seat')));
    expect(DOMAINS.hand).toBe(keccak256(toBytes('TrustPoker.v2.hand')));
    expect(DOMAINS.escrow).toBe(keccak256(toBytes('TrustPoker.v2.escrow')));
    expect(DOMAINS.shuffle).toBe(keccak256(toBytes('TrustPoker.v2.shuffle')));
    // The values the contract tests pin (contracts/test/lib/Core.t.sol CtxTest).
    expect(DOMAINS.shuffle).toBe('0x4b48acde6fe277603f5dc9272f976fb5bb9ca34e797fe53adb131deaa7f5b91e');
  });

  it('ctx = keccak256(abi.encode(DOMAIN, chainId, core, tableId, handId, seat, owner)) (bytes32)', () => {
    const ctx = proofContext({ domain: 'hand', ...handParams, handId: 9n, seat: 4 });
    const manual = keccak256(`0x${[DOMAINS.hand, 31337n, CORE, 1n, 9n, 4n, ADDR0].map((v) => word(v)).join('')}`);
    expect(ctx).toBe(manual);
    // The contract's vector (Core.t.sol CtxTest.test_vector): hand, 31337, core 0xC0DE5, table 7, hand 3, seat 2, owner 0xbeef.
    expect(
      proofContext({ domain: 'hand', chainId: 31337n, core: '0x00000000000000000000000000000000000c0de5', tableId: 7n, handId: 3n, seat: 2, owner: '0x000000000000000000000000000000000000beef' }),
    ).toBe('0xf3222ce722b14f4d46485b2166ec9136a473be0eb68c63eee5555235838ec5b4');
    expect(() => proofContext({ domain: 'seat', ...handParams })).toThrow(/handId = 0/);
  });
});

// Frozen outputs of the encoding in README.md. Regenerate only with a protocol change.
// Cross-checked independently with `cast wallet sign --data` (EIP-712), `cast keccak`,
// `cast abi-encode` and a Python stdlib HMAC-SHA256 HKDF (hand key: salt "TrustPoker/v2/hand",
// order r of BLS12-381; fingerprints: PROTOCOL §6.10 with seat keys 2·G and 3·G,
// `cast keccak (cast abi-encode "f(bytes32,uint8,address,uint256,uint256,uint256,uint256)" …)`).
const GOLDEN = {
  masterKeyDigest: '0xcca92aa219c91b2eae3794e0d5113276004a84678ecafc8f2a897373a76c70ba' as Hex,
  masterKeySig:
    '0xfd65bf83bdb2aa826e05a166777c332d36e16392ed0f03319d8dece43b8373171fbb9454ae36b78147a519c2ef796c3a1d072e3046755cf135e62cf7c0b8625a1c' as Hex,
  master: '0x4244236a4c818e12f4653dc70ff6a9e91d9323feafbd996e4066562cce8ae37b',
  handKey: '17273873934568206493233370151792006344531061919038369988716573834787415304516',
  seatKey: '26433184383913910866599978377585016375863360108566932205651115287478541867736',
  fingerprint1: '0x3a8ddafb9f8f826f124152ffabc47d0cc6f844f72cd62f74c133b3a614d4eba1' as Hex,
  fingerprint2: '0x98a548718f3e27a031c54026a3674810ab6f552daa3964480f562b774d32bfb9' as Hex,
  sessionKey: '0x5936ac47bee2f7172f50c1598c36d98e1a2207802d43eeabd9d0ee3d396d5adb' as Hex,
  sessionKey1: '0xf0b8905007db91437e9deef613abf001a7aae9e0fc66476aac2c5627bac9f1c1' as Hex,
};
