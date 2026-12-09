import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getUserOpHash, packAccountGasLimits, packGasFees, unpack128, paymasterDataKeccak, paymasterSignatureLength, isEip7702InitCode, domainSeparator, ENTRYPOINT_V09, PAYMASTER_SIG_MAGIC, emptyUserOp } from '../src/index.ts';
import type { Hex } from 'viem';
import { keccak256 } from 'viem';
import vectors from './vectors/userop-hash.json' with { type: 'json' };

const toOp = (u: Record<string, string>) => ({ sender: u.sender as Hex, nonce: BigInt(u.nonce!), initCode: u.initCode as Hex, callData: u.callData as Hex, accountGasLimits: u.accountGasLimits as Hex, preVerificationGas: BigInt(u.preVerificationGas!), gasFees: u.gasFees as Hex, paymasterAndData: u.paymasterAndData as Hex });

test('TS userOpHash equals the vectors that the REAL EntryPoint v0.9.0 confirms (see UserOpHashVectors.t.sol)', () => {
  assert.equal(vectors.entryPoint, ENTRYPOINT_V09);
  assert.ok(vectors.cases.length >= 11);
  for (const c of vectors.cases) {
    const zero = '0x0000000000000000000000000000000000000000';
    const h = getUserOpHash({ userOp: toOp(c.userOp as Record<string, string>), chainId: c.chainId, entryPoint: ENTRYPOINT_V09, ...(c.eip7702Delegate !== zero ? { eip7702Delegate: c.eip7702Delegate as Hex } : {}) });
    assert.equal(h, c.userOpHash, c.name);
  }
});

test('the signature field is not part of the hash; chainId and entryPoint are', () => {
  const base = toOp(vectors.cases[0]!.userOp as Record<string, string>);
  const h = getUserOpHash({ userOp: base, chainId: 1 });
  assert.equal(getUserOpHash({ userOp: { ...base, signature: '0xdeadbeef' }, chainId: 1 }), h);
  assert.notEqual(getUserOpHash({ userOp: base, chainId: 2 }), h);
  assert.notEqual(getUserOpHash({ userOp: base, chainId: 1, entryPoint: '0x0000000000000000000000000000000000000001' }), h);
  assert.notEqual(domainSeparator(1), domainSeparator(10));
});

test('gas packing round trips and rejects overflow', () => {
  const [v, c] = unpack128(packAccountGasLimits(123n, 456n));
  assert.deepEqual([v, c], [123n, 456n]);
  assert.deepEqual(unpack128(packGasFees(1n, 2n)), [1n, 2n]);
  assert.throws(() => packGasFees(1n << 128n, 0n), RangeError);
  assert.throws(() => packGasFees(-1n, 0n), RangeError);
});

test('paymaster signature handling matches the contract: suffix excluded, magic kept, bad length throws', () => {
  const pm = ('0x' + '22'.repeat(52)) as Hex;
  const sig = 'aa'.repeat(65);
  const withSig = (pm + sig + '0041' + PAYMASTER_SIG_MAGIC.slice(2)) as Hex;
  assert.equal(paymasterSignatureLength(withSig), 65);
  assert.equal(paymasterDataKeccak(withSig), keccak256((pm + PAYMASTER_SIG_MAGIC.slice(2)) as Hex));
  const tooLong = (pm + 'aa'.repeat(2) + 'ffff' + PAYMASTER_SIG_MAGIC.slice(2)) as Hex;
  assert.throws(() => paymasterSignatureLength(tooLong), /InvalidPaymasterSignatureLength/);
  assert.equal(paymasterSignatureLength('0x1234'), 0);
});

test('EIP-7702 initCode detection and required delegate', () => {
  assert.equal(isEip7702InitCode('0x7702'), true);
  assert.equal(isEip7702InitCode('0x'), false);
  assert.equal(isEip7702InitCode(('0x' + '33'.repeat(20)) as Hex), false);
  const op = { ...emptyUserOp('0x1111111111111111111111111111111111111111'), initCode: '0x7702' as Hex };
  assert.throws(() => getUserOpHash({ userOp: op, chainId: 1 }), /eip7702Delegate/);
});
