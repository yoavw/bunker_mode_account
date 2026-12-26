// ORACLE cross-checks of the R2a planning code against @bunker/core and @bunker/wallet: calldata encoders and decoders, userOpHash packing, gas bounds, preVerificationGas, storage slot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getAddress, keccak256, toHex } from 'viem';
import * as core from '@bunker/core';
import * as wallet from '@bunker/wallet';
import { buildCallData, decodeRecoveryCallData, keysSlot, operationUserOpHash, toPacked } from '../../src/plan/operation.ts';
import { preVerificationGasBound, VERIFICATION_GAS_BOUNDS, SCHEDULE_EIP8037, SCHEDULE_PRAGUE } from '../../src/plan/gas.ts';
import { ENTRYPOINT_V09 } from '../../src/hash.ts';
import { addr } from '../helpers.ts';

let seed = 0x5eed1234; const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed; };
const raddr = () => getAddress(`0x${Array.from({ length: 20 }, () => (rnd() & 255).toString(16).padStart(2, '0')).join('')}`);
const ACCOUNT = getAddress(addr(0xacc0001));

test('gas bounds equal the @bunker/core table for the two validated schedules (and the schedule ids are the same strings)', () => {
  assert.equal(SCHEDULE_PRAGUE, core.SCHEDULE_PRAGUE); assert.equal(SCHEDULE_EIP8037, core.SCHEDULE_EIP8037);
  for (const s of [core.SCHEDULE_PRAGUE, core.SCHEDULE_EIP8037] as const) assert.equal(VERIFICATION_GAS_BOUNDS[s], core.verificationGasBound({ implementation: core.IMPL_MINIMAL, schedule: s }));
});
test('callData: 200 random plans encode byte-identically to @bunker/core and decode back strictly', () => {
  for (let i = 0; i < 200; i++) {
    const R = raddr(); const adds = Array.from({ length: rnd() % 4 }, raddr); const rets = Array.from({ length: rnd() % 4 }, raddr);
    const calls = [...(adds.length ? [core.encodeAddKeysCall(ACCOUNT, adds)] : []), ...(rets.length ? [core.encodeRetireKeysCall(ACCOUNT, rets)] : [])];
    const mine = buildCallData(ACCOUNT, R, adds, rets); assert.equal(mine, core.encodeRotateAndExecute(R, calls), `#${i}`);
    const d = decodeRecoveryCallData(mine, ACCOUNT); assert.ok(d.ok); assert.equal(d.ok && d.replacement, R); assert.deepEqual(d.ok && d.additions, adds); assert.deepEqual(d.ok && d.retirements, rets);
  }
});
test('decodeRecoveryCallData refuses everything outside the authority-management shapes (transfers, upgrades, addSignedHash, nested execution, reordering, other targets, value, trailing bytes)', () => {
  const R = raddr(), X = raddr(); const other = raddr();
  const bad: [string, `0x${string}`][] = [
    ['transfer', core.encodeRotateAndExecute(R, [{ target: other, value: 1n, data: '0x' }])],
    ['call to another contract', core.encodeRotateAndExecute(R, [{ target: other, value: 0n, data: core.encodeAddKeysCall(ACCOUNT, [X]).data }])],
    ['addKeys with value', core.encodeRotateAndExecute(R, [{ ...core.encodeAddKeysCall(ACCOUNT, [X]), value: 1n }])],
    ['upgrade', core.encodeRotateAndExecute(R, [{ target: ACCOUNT, value: 0n, data: `0x${core.ADD_KEYS_SELECTOR.slice(2).replace(/./, '0')}` as `0x${string}` }])],
    ['retire before add', core.encodeRotateAndExecute(R, [core.encodeRetireKeysCall(ACCOUNT, [X]), core.encodeAddKeysCall(ACCOUNT, [other])])],
    ['two addKeys', core.encodeRotateAndExecute(R, [core.encodeAddKeysCall(ACCOUNT, [X]), core.encodeAddKeysCall(ACCOUNT, [other])])],
    ['three calls', core.encodeRotateAndExecute(R, [core.encodeAddKeysCall(ACCOUNT, [X]), core.encodeRetireKeysCall(ACCOUNT, [other]), core.encodeRetireKeysCall(ACCOUNT, [other])])],
    ['empty addKeys list', core.encodeRotateAndExecute(R, [core.encodeAddKeysCall(ACCOUNT, [])])],
    ['zero in the list', core.encodeRotateAndExecute(R, [core.encodeAddKeysCall(ACCOUNT, [addr(0) as never])])],
    ['trailing bytes', `${core.encodeRotateAndExecute(R, [core.encodeAddKeysCall(ACCOUNT, [X])])}00` as `0x${string}`],
    ['addSignedHash', core.encodeRotateAndExecute(R, [{ target: ACCOUNT, value: 0n, data: `0x${keccak256(toHex('addSignedHash(bytes32)')).slice(2, 10)}${'11'.repeat(32)}` as `0x${string}` }])],
  ];
  for (const [name, cd] of bad) assert.equal(decodeRecoveryCallData(cd, ACCOUNT).ok, false, name);
  assert.equal(decodeRecoveryCallData('0x1234', ACCOUNT).ok, false); assert.equal(decodeRecoveryCallData(undefined, ACCOUNT).ok, false);
  assert.equal(decodeRecoveryCallData(core.encodeRotateAndExecute(R, []), ACCOUNT).ok, true);     // a bare rotation is the minimal shape
});
test('userOpHash of an unsigned operation equals the @bunker/core hash of the packed operation (200 random operations)', () => {
  for (let i = 0; i < 200; i++) {
    const op = { sender: raddr(), nonce: BigInt(rnd()) << 32n | BigInt(rnd()), callData: `0x${'ab'.repeat(rnd() % 100)}` as `0x${string}`, callGasLimit: BigInt(rnd()), verificationGasLimit: BigInt(rnd()), preVerificationGas: BigInt(rnd()), maxFeePerGas: BigInt(rnd()) * 1000n, maxPriorityFeePerGas: BigInt(rnd()) };
    const chainId = 1 + (rnd() % 10_000);
    const theirs = core.getUserOpHash({ userOp: { sender: op.sender, nonce: op.nonce, initCode: '0x', callData: op.callData, accountGasLimits: core.packAccountGasLimits(op.verificationGasLimit, op.callGasLimit), preVerificationGas: op.preVerificationGas, gasFees: core.packGasFees(op.maxPriorityFeePerGas, op.maxFeePerGas), paymasterAndData: '0x', signature: '0x' }, chainId, entryPoint: ENTRYPOINT_V09 });
    assert.equal(operationUserOpHash(op, { chainId, entryPoint: ENTRYPOINT_V09 }), theirs, `#${i}`);
    assert.equal(toPacked(op).accountGasLimits, core.packAccountGasLimits(op.verificationGasLimit, op.callGasLimit));
  }
});
test('preVerificationGas bound equals the wallet bound; the keys slot equals the wallet slot', () => {
  for (let i = 0; i < 50; i++) {
    const f = { sender: raddr(), nonce: BigInt(rnd()), callData: `0x${'0a'.repeat(rnd() % 400)}` as `0x${string}`, callGasLimit: BigInt(rnd()), verificationGasLimit: 120_000n, preVerificationGas: 0n, maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
    assert.equal(preVerificationGasBound(f), wallet.preVerificationGasBound(f), `#${i}`);
  }
  const a = raddr(); assert.equal(keysSlot(a), wallet.keysSlot(a));
});
