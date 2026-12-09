import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type Hex } from 'viem';
import { framesDigest, frameTypedData, checkNativeLayout, ROTATE_STATE_BOUND, ROTATE_EXEC_BOUND, ROTATION_DATA_LENGTH, LAYOUT_ERRORS, SLOT_STATE_GAS, resolveTarget, MAX_APP_FRAMES, type FrameTxView } from '../../src/native/index.ts';
import { recoverSigner, domainSeparator, getUserOpHash, ENTRYPOINT_V09 } from '../../src/index.ts';
import { hashTypedData } from 'viem';
import v from '../vectors/native/native-frames.json' with { type: 'json' };

const rev = (t: any): FrameTxView => ({ chainId: BigInt(t.chainId), sender: t.sender, nonce: BigInt(t.nonce), maxFee: BigInt(t.maxFee), maxPriorityFee: BigInt(t.maxPriorityFee), frames: t.frames.map((f: any) => ({ mode: f.mode, flags: f.flags, target: f.target, execGasLimit: BigInt(f.execGasLimit), stateGasLimit: BigInt(f.stateGasLimit), value: BigInt(f.value), data: f.data })) });

test('vectors: EIP-712 digest, typed-data JSON, both signature kinds and layout verdict for every case', async () => {
  for (const c of v.cases) {
    const tx = rev(c.tx);
    assert.equal(framesDigest(tx), c.framesDigest, c.name);
    // the JSON a wallet is asked to sign hashes to the same digest
    const td = c.typedData as any;
    assert.equal(hashTypedData({ domain: { ...td.domain, chainId: BigInt(td.domain.chainId) }, types: td.types, primaryType: td.primaryType, message: JSON.parse(JSON.stringify(td.message), (k, x) => (typeof x === 'string' && /^\d+$/.test(x) ? BigInt(x) : x)) }), c.framesDigest, c.name);
    assert.equal(td.domain.verifyingContract.toLowerCase(), v.account);
    for (const sig of [c.signatureTyped, c.signaturePersonal] as Hex[]) {
      assert.equal((await recoverSigner(c.framesDigest as Hex, sig))?.toLowerCase(), v.testKey.address.toLowerCase(), c.name);
    }
    assert.equal(parseInt((c.signatureTyped as string).slice(-2), 16) < 30, true);
    assert.equal(parseInt((c.signaturePersonal as string).slice(-2), 16) > 30, true);
    assert.equal(checkNativeLayout(tx, v.account as Hex), 0, c.name);
    assert.equal(c.layout, 0);
  }
});
test('domain separation: the native domain differs from the ERC-4337 domain, and a native digest is never an ERC-4337 userOpHash', () => {
  const tx = rev(v.cases[0]!.tx);
  const td = frameTypedData(tx);
  assert.notEqual(td.domain.name, 'ERC4337');
  assert.notEqual(td.domain.verifyingContract.toLowerCase(), ENTRYPOINT_V09.toLowerCase());
  assert.equal(domainSeparator(tx.chainId, ENTRYPOINT_V09), v.domainSeparation.erc4337DomainSeparator);
  const userOpDigest = getUserOpHash({ chainId: tx.chainId, userOp: { sender: tx.sender, nonce: tx.nonce, initCode: '0x', callData: '0x', accountGasLimits: ('0x' + '00'.repeat(32)) as Hex, preVerificationGas: 0n, gasFees: ('0x' + '00'.repeat(32)) as Hex, paymasterAndData: '0x' } });
  assert.notEqual(userOpDigest, framesDigest(tx));
});
test('the digest binds the chain id and the verifying contract (the account)', () => {
  const tx = rev(v.cases[0]!.tx);
  assert.notEqual(framesDigest({ ...tx, chainId: tx.chainId + 1n }), framesDigest(tx));
  assert.notEqual(framesDigest({ ...tx, sender: '0x000000000000000000000000000000000000beef' }), framesDigest(tx));
});
test('tamper: changing ANY committed field, the frame order or the frame count changes the frames digest', () => {
  assert.ok(v.tamper.length >= 25);
  for (const t of v.tamper) { assert.equal(framesDigest(rev(t.tx)), t.framesDigest, t.name); assert.notEqual(t.framesDigest, v.baseFramesDigest, t.name); }
});
test('the frames digest commits to the RESOLVED target (intended): an omitted target and an explicit target equal to the sender are the same authenticated transaction', () => {
  const base = rev(v.cases[0]!.tx);
  const viaNull = { ...base, frames: base.frames.map((f) => (f.target.toLowerCase() === base.sender.toLowerCase() ? { ...f, target: resolveTarget(null, base.sender) } : f)) };
  assert.equal(framesDigest(viaNull), framesDigest(base));
  assert.notEqual(resolveTarget(null, base.sender), '0x0000000000000000000000000000000000000000');
});
test('the VERIFY frame signature bytes are excluded from the digest, its selector and length are committed', () => {
  const base = rev(v.cases[0]!.tx);
  const other = { ...base, frames: base.frames.map((f, i) => (i === 0 ? { ...f, data: (f.data.slice(0, 2 + 8 + 64 + 64) + 'cd'.repeat(65) + f.data.slice(2 + 8 + 64 + 64 + 130)) as Hex } : f)) };
  assert.equal(other.frames[0]!.data.length, base.frames[0]!.data.length);
  assert.equal(framesDigest(other), framesDigest(base), 'changing only the signature bytes must not change D (it is the signed value)');
});
test('layout: every rejected layout returns exactly its error code, and the codes are all distinct and documented', () => {
  for (const r of v.layoutRejections) {
    assert.equal(checkNativeLayout(rev(r.tx), v.account as Hex), r.code, r.name);
    assert.equal(LAYOUT_ERRORS[r.code], r.reason);
  }
  assert.ok(new Set(v.layoutRejections.map((r) => r.code)).size >= 18);
});
test('analytic state-gas bound: (1 + n) new slots at 64 bytes x 1530', () => {
  assert.equal(SLOT_STATE_GAS, 97_920n);
  assert.equal(ROTATE_STATE_BOUND, 97_920n); assert.equal(ROTATION_DATA_LENGTH, 68);
  assert.ok(ROTATE_EXEC_BOUND > 0n);
  assert.equal(v.limits.maxAppFrames, MAX_APP_FRAMES);
});
