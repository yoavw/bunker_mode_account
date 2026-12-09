import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { signUserOpHash } from '@bunker/core';
import { buildEstimationOp, assertDummySignature, bundlerEstimate, RealSignatureDisclosureError, preVerificationGasBound, outerGasBound, NeedExplicitGas, computeFees } from '../src/estimate/index.ts';
import { asEstimation, fieldsOf } from '../src/types.ts';
import { opHash } from '../src/userop.ts';
import { SCHEDULE_EIP8037, SCHEDULE_PRAGUE } from '@bunker/core';

const f = { sender: '0x00000000000000000000000000000000000000aa', nonce: 0n, callData: '0x1234', callGasLimit: 100_000n, verificationGasLimit: 120_000n, preVerificationGas: 60_000n, maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n } as const;

test('the transport allow-list refuses a REAL (non-ephemeral) signature before any network I/O', async () => {
  const real = generatePrivateKey(); // stands for any real, imported or unknown signer
  const sig = await signUserOpHash(real, opHash(f, 1), 'personal');
  const forged = asEstimation(fieldsOf(f), sig); // even if the type system is bypassed
  let called = false;
  const fetchImpl = (async () => { called = true; return new Response('{}'); }) as typeof fetch;
  await assert.rejects(() => bundlerEstimate({ url: 'http://x', op: forged, chainId: 1, dummy: privateKeyToAddress(real), account: f.sender, next: f.sender, fetchImpl }), RealSignatureDisclosureError);
  assert.equal(called, false);
});
test('an ephemeral estimation signature passes the allow-list; a different chain id (different digest) does not', async () => {
  const { op } = await buildEstimationOp(f, 1);
  await assertDummySignature(op, 1);
  await assert.rejects(() => assertDummySignature(op, 2), RealSignatureDisclosureError);
});
test('preVerificationGas grows with calldata and is never lowered by an estimate', () => {
  const a = preVerificationGasBound(f); const b = preVerificationGasBound({ ...f, callData: `0x${'ab'.repeat(2000)}` });
  assert.ok(b > a + 30_000n);
  assert.equal(preVerificationGasBound(f, 1n), a); assert.equal(preVerificationGasBound(f, a + 5n), a + 5n);
});
test('outer gas bound: covers 64/63 forwarding and the EIP-7623 floor, refuses unvalidated schedules, explicit wins', () => {
  const o = outerGasBound(f, { schedule: SCHEDULE_PRAGUE });
  assert.ok(o.gasLimit > (f.verificationGasLimit + f.callGasLimit) * 64n / 63n + 21_000n);
  assert.ok(o.gasLimit >= o.breakdown.floor!);
  assert.throws(() => outerGasBound(f, { schedule: SCHEDULE_EIP8037 }), NeedExplicitGas);
  assert.equal(outerGasBound(f, { schedule: SCHEDULE_EIP8037, explicit: 5n }).gasLimit, 5n);
});
test('fee policy: 2 x base fee + tip by default, configurable, capped', async () => {
  const client = { getBlock: async () => ({ baseFeePerGas: 10n }), estimateMaxPriorityFeePerGas: async () => 3n } as never;
  assert.equal((await computeFees(client)).maxFeePerGas, 23n);
  assert.equal((await computeFees(client, { baseFeeMultiplier: 3, maxPriorityFeePerGas: 1n })).maxFeePerGas, 31n);
  assert.equal((await computeFees(client, { maxFeePerGasCap: 15n })).maxFeePerGas, 15n);
  await assert.rejects(() => computeFees(client, { maxFeePerGasCap: 5n }));
});
