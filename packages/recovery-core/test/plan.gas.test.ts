import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calldataGas, computeFees, fundingReport, GasPolicyError, GWEI, maxAuthorizedFee, preVerificationGasBound, SCHEDULE_EIP8037, SCHEDULE_PRAGUE, verificationGasLimit, VERIFICATION_GAS_BOUNDS } from '../src/plan/gas.ts';
import { ACCOUNT_STORAGE_LOCATION, keysSlot } from '../src/plan/operation.ts';
import { keccak256, stringToHex, toHex, pad, concat, hexToBigInt } from 'viem';
import { addr } from './helpers.ts';

test('the verification gas bounds are pinned (source: packages/core/src/gas.ts PRAGUE_BOUNDS/EIP8037_BOUNDS; the oracle test compares with the @bunker/core table)', () => {
  assert.equal(VERIFICATION_GAS_BOUNDS[SCHEDULE_PRAGUE], 120_000n); assert.equal(VERIFICATION_GAS_BOUNDS[SCHEDULE_EIP8037], 400_000n);
  assert.equal(SCHEDULE_PRAGUE, 'ethereum-prague-eip2929-eip2200-eip3529'); assert.equal(SCHEDULE_EIP8037, 'amsterdam-eip8037-state-gas');
});
test('verificationGasLimit: schedule bound; an estimate or a larger explicit value only RAISE it; a smaller explicit value is raised to the bound; unknown schedules need an explicit value', () => {
  assert.equal(verificationGasLimit({ schedule: SCHEDULE_PRAGUE }).limit, 120_000n);
  assert.equal(verificationGasLimit({ schedule: SCHEDULE_PRAGUE, estimate: 90_000n }).limit, 120_000n);                       // never lowered by an estimate
  assert.equal(verificationGasLimit({ schedule: SCHEDULE_PRAGUE, estimate: 200_000n }).limit, 200_000n);
  assert.equal(verificationGasLimit({ schedule: SCHEDULE_PRAGUE, explicit: 1n }).limit, 120_000n);
  assert.equal(verificationGasLimit({ schedule: SCHEDULE_EIP8037, explicit: 450_000n }).limit, 450_000n);
  assert.throws(() => verificationGasLimit({}), GasPolicyError); assert.throws(() => verificationGasLimit({ schedule: 'amsterdam' }), /no validated verification gas bound/); assert.throws(() => verificationGasLimit({ schedule: 'x', explicit: 0n }), GasPolicyError);
  assert.equal(verificationGasLimit({ schedule: 'x', explicit: 5n, estimate: 3n }).limit, 5n);
  assert.ok(!('__proto__' in {}) || verificationGasLimit({ schedule: '__proto__', explicit: 9n }).limit === 9n);            // prototype keys are not schedules
});
test('the ERC-7201 storage location of the account is recomputed from the namespace and the keys slot follows the mapping rule', () => {
  const ns = BigInt(keccak256(stringToHex('bunker.storage.Account'))) - 1n;
  const loc = BigInt(keccak256(pad(toHex(ns), { size: 32 }))) & ~0xffn;
  assert.equal(ACCOUNT_STORAGE_LOCATION, `0x${loc.toString(16).padStart(64, '0')}`);
  assert.equal(keysSlot(addr(5) as never), keccak256(concat([pad(addr(5) as never, { size: 32 }), ACCOUNT_STORAGE_LOCATION])));
  assert.ok(hexToBigInt(keysSlot(addr(5) as never)) > 0n);
});
test('fees: 2 x baseFee + tip, tip floor 1 gwei, explicit tip, cap', () => {
  assert.deepEqual(computeFees(10n * GWEI, 2n * GWEI), { maxFeePerGas: 22n * GWEI, maxPriorityFeePerGas: 2n * GWEI, baseFee: 10n * GWEI, capped: false });
  assert.equal(computeFees(10n * GWEI, 5n).maxPriorityFeePerGas, GWEI); assert.equal(computeFees(10n * GWEI, undefined).maxPriorityFeePerGas, GWEI);
  assert.equal(computeFees(10n * GWEI, 5n, { maxPriorityFeePerGas: 7n }).maxPriorityFeePerGas, 7n);                          // an explicit tip is the user's
  assert.equal(computeFees(10n * GWEI, 2n * GWEI, { maxFeePerGasCap: 15n * GWEI }).maxFeePerGas, 15n * GWEI);
  assert.throws(() => computeFees(10n * GWEI, 2n * GWEI, { maxFeePerGasCap: 11n * GWEI }), /below/);
  assert.equal(computeFees(0n, 0n).maxFeePerGas, GWEI);                                                                       // no base fee (a chain without EIP-1559)
});
test('preVerificationGas bound: 21 000 + handleOps calldata gas (worst-case signature) + 30 000; an estimate only raises it', () => {
  const op = { sender: addr(1) as never, nonce: 1n, callData: '0x1234' as const, callGasLimit: 100_000n, verificationGasLimit: 120_000n, preVerificationGas: 0n, maxFeePerGas: GWEI, maxPriorityFeePerGas: GWEI };
  const b = preVerificationGasBound(op); assert.ok(b > 51_000n); assert.equal(preVerificationGasBound(op, 1n), b); assert.equal(preVerificationGasBound(op, b + 5n), b + 5n);
  assert.equal(calldataGas('0x00ff'), 20n);
});
test('maximum authorized fee and funding arithmetic', () => {
  assert.equal(maxAuthorizedFee({ verificationGasLimit: 1n, callGasLimit: 2n, preVerificationGas: 3n, maxFeePerGas: 10n }), 60n);
  assert.deepEqual(fundingReport(100n, 50n, 120n), { deposit: 100n, accountBalance: 50n, maxFee: 120n, fromDeposit: 100n, fromAccountBalance: 20n, sufficient: true, shortfall: 0n });
  assert.deepEqual(fundingReport(0n, 5n, 12n), { deposit: 0n, accountBalance: 5n, maxFee: 12n, fromDeposit: 0n, fromAccountBalance: 12n, sufficient: false, shortfall: 7n });
  assert.equal(fundingReport(500n, 0n, 120n).sufficient, true);
});
