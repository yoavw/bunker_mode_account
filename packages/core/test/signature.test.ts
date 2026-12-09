import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { hashMessage, hexToBytes } from 'viem';
import { getUserOpHash, ENTRYPOINT_V09, parseSignature, recoverSigner, signUserOpHash, digestToSign, type PackedUserOperation } from '../src/index.ts';
import v from './vectors/signature-types.json' with { type: 'json' };

const op = (j: any): PackedUserOperation => ({ sender: j.sender, nonce: BigInt(j.nonce), initCode: j.initCode, callData: j.callData, accountGasLimits: j.accountGasLimits, preVerificationGas: BigInt(j.preVerificationGas), gasFees: j.gasFees, paymasterAndData: j.paymasterAndData, signature: j.signature });
const addr = (a: string | null) => a?.toLowerCase();

test('vectors: userOpHash is the standard EntryPoint hash and both signature kinds recover the signer', async () => {
  for (const o of v.ops) {
    assert.equal(getUserOpHash({ userOp: op(o.userOp), chainId: v.chainId, entryPoint: ENTRYPOINT_V09 }), o.userOpHash, o.name);
    const key = (v.keys as any)[o.signer].address;
    const t = parseSignature(o.signatureTyped as Hex), p = parseSignature(o.signaturePersonal as Hex);
    assert.ok(t.ok && p.ok);
    if (t.ok && p.ok) { assert.equal(t.value.kind, 'typed'); assert.equal(p.value.kind, 'personal'); assert.ok([27, 28].includes(t.value.v)); assert.ok([31, 32].includes(p.value.v)); }
    assert.equal(addr(await recoverSigner(o.userOpHash as Hex, o.signatureTyped as Hex)), addr(key), o.name);
    assert.equal(addr(await recoverSigner(o.userOpHash as Hex, o.signaturePersonal as Hex)), addr(key), o.name);
    // deterministic signing reproduces the vectors
    assert.equal(await signUserOpHash((v.keys as any)[o.signer].privateKey, o.userOpHash as Hex, 'typed'), o.signatureTyped);
    assert.equal(await signUserOpHash((v.keys as any)[o.signer].privateKey, o.userOpHash as Hex, 'personal'), o.signaturePersonal);
  }
});
test('the personal kind signs the EIP-191 wrapping of the 32-byte hash, the typed kind the hash itself', () => {
  const h = v.ops[0]!.userOpHash as Hex;
  assert.equal(digestToSign(h, 'typed'), h);
  assert.equal(digestToSign(h, 'personal'), hashMessage({ raw: hexToBytes(h) }));
});
test('every unsupported variant is rejected by the strict parser or recovers no authorised signer', async () => {
  const key = v.keys.rot.address.toLowerCase();
  for (const c of v.signatureCases) {
    const p = parseSignature(c.signature as Hex);
    const who = p.ok ? addr(await recoverSigner(c.userOpHash as Hex, c.signature as Hex)) : null;
    assert.ok(!p.ok || who !== key, `${c.name}: must not authenticate the rotating key`);
  }
  const reasons = v.signatureCases.filter((c) => !parseSignature(c.signature as Hex).ok);
  assert.ok(reasons.length >= 16);
});
test('parseSignature reports the reason and never throws', () => {
  assert.deepEqual(parseSignature('0x'), { ok: false, error: 'length' });
  assert.deepEqual(parseSignature(('0x' + '11'.repeat(64) + '1d') as Hex), { ok: false, error: 'v' });
  assert.deepEqual(parseSignature(('0x' + '00'.repeat(32) + '11'.repeat(32) + '1b') as Hex), { ok: false, error: 'zero-component' });
  assert.deepEqual(parseSignature(('0x' + '11'.repeat(32) + 'ff'.repeat(32) + '1b') as Hex), { ok: false, error: 'high-s' });
  assert.deepEqual(parseSignature('not hex' as Hex), { ok: false, error: 'length' });
});
