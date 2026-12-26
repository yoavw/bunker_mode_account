// ORACLE cross-checks: the independent recovery-core re-implementations against @bunker/core and @bunker/verifier on shared vectors and seeded random inputs.
// These two packages are imported ONLY here (scripts/check-boundary.mjs enforces it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concat, keccak256, pad, toHex } from 'viem';
import * as core from '@bunker/core';
import * as ver from '@bunker/verifier';
import * as rc from '../../src/index.ts';
import { coreVector } from '../helpers.ts';

// deterministic PRNG (xorshift32)
let seed = 0x1234abcd; const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed; };
const rbytes = (n: number) => `0x${Array.from({ length: n }, () => (rnd() & 255).toString(16).padStart(2, '0')).join('')}` as `0x${string}`;
const raddr = () => rbytes(20);
const r128 = () => (BigInt(rnd()) << 96n) | (BigInt(rnd()) << 64n) | (BigInt(rnd()) << 32n) | BigInt(rnd());

function randomOp() {
  const pm = rnd() % 4;
  let paymasterAndData: `0x${string}` = '0x';
  if (pm === 1) paymasterAndData = rbytes(52 + (rnd() % 20));
  if (pm === 2) { const sig = rbytes(1 + (rnd() % 70)); paymasterAndData = concat([rbytes(52), sig, pad(toHex((sig.length - 2) / 2), { size: 2 }), '0x22e325a297439656']); }
  if (pm === 3) paymasterAndData = concat([rbytes(52), '0x0000', '0x22e325a297439656']);
  const ic = rnd() % 3;
  return { sender: raddr(), nonce: r128() << 64n | r128(), initCode: ic === 0 ? ('0x' as const) : rbytes(20 + (rnd() % 200)), callData: rbytes(rnd() % 300), accountGasLimits: rbytes(32), preVerificationGas: r128(), gasFees: rbytes(32), paymasterAndData };
}

test('userOpHash: recovery-core == @bunker/core == @bunker/verifier on shared vectors', () => {
  const V = coreVector('userop-hash.json');
  for (const c of V.cases) {
    const op = { sender: c.userOp.sender, nonce: BigInt(c.userOp.nonce), initCode: c.userOp.initCode, callData: c.userOp.callData, accountGasLimits: c.userOp.accountGasLimits, preVerificationGas: BigInt(c.userOp.preVerificationGas), gasFees: c.userOp.gasFees, paymasterAndData: c.userOp.paymasterAndData };
    const delegate = c.userOp.initCode.startsWith('0x7702') ? c.eip7702Delegate : undefined;
    const mine = rc.userOpHash({ userOp: op, chainId: c.chainId, entryPoint: V.entryPoint, eip7702Delegate: delegate });
    assert.equal(mine, core.getUserOpHash({ userOp: { ...op, signature: '0x' }, chainId: c.chainId, entryPoint: V.entryPoint, eip7702Delegate: delegate }), c.name);
    if (!delegate) { const v = ver.userOpHash(op, c.chainId, V.entryPoint); assert.equal(v.userOpHash, mine, c.name); assert.ok(v.agree); }
  }
});
test('userOpHash: 300 seeded random operations (paymaster signatures, initCode, big values) agree with core and verifier', () => {
  for (let i = 0; i < 300; i++) {
    const op = randomOp(); const chainId = 1 + (rnd() % 100000); const ep = raddr();
    const mine = rc.userOpHash({ userOp: op, chainId, entryPoint: ep });
    assert.equal(mine, core.getUserOpHash({ userOp: { ...op, signature: '0x' }, chainId, entryPoint: ep }), `core #${i}`);
    assert.equal(ver.userOpHash(op, chainId, ep).userOpHash, mine, `verifier #${i}`);
  }
});
test('UserOperation JSON parsing: unpacked and packed forms equal the verifier parse', () => {
  for (let i = 0; i < 100; i++) {
    const un = { sender: raddr(), nonce: toHex(r128()), callData: rbytes(rnd() % 100), callGasLimit: toHex(r128() >> 8n), verificationGasLimit: toHex(r128() >> 8n), preVerificationGas: toHex(r128() >> 8n), maxFeePerGas: toHex(r128() >> 8n), maxPriorityFeePerGas: toHex(r128() >> 8n), signature: rbytes(65),
      ...(rnd() % 2 ? { factory: raddr(), factoryData: rbytes(rnd() % 50) } : {}) };
    const mine = rc.parseUserOperation(un); const theirs = ver.parseOperation(un as never);
    assert.equal(rc.userOpHash({ userOp: mine, chainId: 5 }), ver.userOpHash(theirs, 5).userOpHash);
    assert.equal(mine.accountGasLimits, theirs.accountGasLimits); assert.equal(mine.gasFees, theirs.gasFees); assert.equal(mine.initCode, theirs.initCode);
  }
});

test('signature parsing, recovery and outcome classes agree with core and verifier on all vector cases', async () => {
  const S = coreVector('signature-types.json');
  const all = [...S.signatureCases, ...S.ops.flatMap((o: any) => [{ name: o.name, userOp: { ...o.userOp, signature: o.signatureTyped }, userOpHash: o.userOpHash }, { name: o.name, userOp: { ...o.userOp, signature: o.signaturePersonal }, userOpHash: o.userOpHash }])];
  for (const c of all) {
    const sig = c.userOp.signature;
    const a = rc.parseSignature(sig), b = core.parseSignature(sig);
    assert.equal(a.ok, b.ok, c.name);
    if (a.ok && b.ok) { assert.equal(a.value.kind, b.value.kind); assert.equal(a.value.recoveryV, b.value.recoveryV); }
    assert.equal(await rc.recoverSigner(c.userOpHash, sig), await core.recoverSigner(c.userOpHash, sig), c.name);
    const an = await ver.analyseSignature(c.userOpHash, sig);
    assert.equal(an.wellFormed, a.ok, c.name);
    if (a.ok) assert.equal(an.recovered, await rc.recoverSigner(c.userOpHash, sig));
  }
});
test('fromPersonalSign output is accepted by core.parseSignature and recovers via core', async () => {
  const pk = '0xfbff99619b2a30d839a4f28a6b9e4f64651a2fd602b9512205c9cef26fa477f8';
  const { privateKeyToAddress } = await import('viem/accounts');
  const addr = privateKeyToAddress(pk);
  for (let i = 0; i < 20; i++) {
    const h = rbytes(32);
    const full = await core.signUserOpHash(pk, h, 'personal');            // v 31/32 from the oracle signer
    const asProvider = concat([full.slice(0, 130) as `0x${string}`, toHex(Number(BigInt(`0x${full.slice(130)}`)) - 4, { size: 1 })]);
    const conv = await rc.fromPersonalSign(asProvider, h, addr);
    assert.equal(conv.signature, full);
    assert.equal(await core.recoverSigner(h, conv.signature), addr);
  }
});

test('encoders and decoders equal core: rotateAndExecute, retireKeys, addKeys', () => {
  for (let i = 0; i < 60; i++) {
    const acct = raddr(), next = raddr();
    const calls = Array.from({ length: rnd() % 4 }, () => ({ target: raddr(), value: BigInt(rnd() % 1000), data: rbytes(rnd() % 80) }));
    const retire = Array.from({ length: 1 + (rnd() % 4) }, raddr), add = Array.from({ length: 1 + (rnd() % 4) }, raddr);
    const mineCalls = [...calls, rc.retireKeysCall(acct, retire), rc.addKeysCall(acct, add)];
    const coreCalls = [...calls, core.encodeRetireKeysCall(acct, retire), core.encodeAddKeysCall(acct, add)];
    const cd = rc.encodeRotateAndExecute(next, mineCalls);
    assert.equal(cd, core.encodeRotateAndExecute(next, coreCalls));
    const dm = rc.decodeRotateAndExecute(cd), dc = core.decodeRotateAndExecute(cd);
    assert.ok(dm.ok && dc.ok); assert.deepEqual(dm.value.calls, dc.value.calls); assert.equal(dm.value.next, dc.value.next);
    assert.deepEqual(rc.decodeRetireKeys(rc.encodeRetireKeys(retire)), core.decodeRetireKeys(core.encodeRetireKeysCall(acct, retire).data));
    assert.deepEqual(rc.decodeAddKeys(rc.encodeAddKeys(add)), core.decodeAddKeys(core.encodeAddKeysCall(acct, add).data));
    assert.equal(ver.decodeCallData(acct, cd).ok, true);
  }
});
test('rotateAndExecute structure rule agrees with core.decodeRotateAndExecute on every callData vector and on mutated calldata', () => {
  const S = coreVector('signature-types.json');
  const cds: `0x${string}`[] = S.callDataCases.map((c: any) => c.userOp.callData);
  const base = rc.encodeRotateAndExecute(raddr(), [{ target: raddr(), value: 1n, data: '0x1234' }]);
  for (let i = 0; i < 200; i++) { const b = base.slice(2).split(''); const p = rnd() % b.length; b[p] = '0123456789abcdef'[rnd() % 16]!; cds.push(`0x${b.join('')}` as `0x${string}`, base.slice(0, 2 + 2 * (rnd() % ((base.length - 2) / 2))) as `0x${string}`); }
  for (const cd of cds) {
    const a = rc.decodeRotateAndExecute(cd), b = core.decodeRotateAndExecute(cd);
    assert.equal(a.ok, b.ok, cd.slice(0, 80));
    if (!a.ok && !b.ok) assert.equal(a.error, b.error);
    if (a.ok && b.ok) { assert.equal(a.value.next, b.value.next); assert.deepEqual(a.value.calls, b.value.calls); }
  }
});
test('selectors equal core and verifier', () => {
  assert.equal(rc.SELECTORS.rotateAndExecute, core.ROTATE_AND_EXECUTE_SELECTOR); assert.equal(rc.SELECTORS.rotateAndExecute, ver.SEL.rotateAndExecute);
  assert.equal(rc.SELECTORS.retireKeys, core.RETIRE_KEYS_SELECTOR); assert.equal(rc.SELECTORS.addKeys, core.ADD_KEYS_SELECTOR);
  assert.equal(rc.TOPICS.Upgraded, keccak256(toHex('Upgraded(address)')));
});
