import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCHEDULE_PRAGUE, SCHEDULE_EIP8037, type GasSchedule } from '../../src/index.ts';
import { nativeVerificationGasBound as verificationGasBound, effectiveNativeVerificationGasLimit as effectiveVerificationGasLimit } from '../../src/native/index.ts';
import m from '../vectors/native/gas-measurements.json' with { type: 'json' };

const SCHEDULES = [SCHEDULE_PRAGUE, SCHEDULE_EIP8037] as const;
const key = { [SCHEDULE_PRAGUE]: 'prague', [SCHEDULE_EIP8037]: 'eip8037' } as const;

test('every bound covers every measured true minimum by >= 1.4x, per schedule and case (deployed and counterfactual), ERC-4337 path of the combined implementation', () => {
  for (const schedule of SCHEDULES) {
    const meas = (m as any)[key[schedule]];
    assert.ok(verificationGasBound({ schedule }) >= BigInt(Math.ceil(meas.deployed.trueMinimum * 1.4)), `native ${schedule} deployed`);
    assert.ok(verificationGasBound({ schedule, counterfactual: true }) >= BigInt(Math.ceil(meas.counterfactual.trueMinimum * 1.4)), `native ${schedule} counterfactual`);
  }
});
test('the Prague bound would NOT have been enough on the EIP-8037 schedule', () => {
  assert.ok(verificationGasBound({ schedule: SCHEDULE_PRAGUE }) < BigInt((m as any).eip8037.deployed.trueMinimum));
});
test('the schedule is mandatory; unknown schedules are refused, never guessed', () => {
  assert.throws(() => verificationGasBound({ schedule: 'nonsense' as GasSchedule }), RangeError);
  // @ts-expect-error schedule is required (no default)
  assert.throws(() => verificationGasBound({}), RangeError);
});
test('an estimate may raise the limit but can NEVER lower it', () => {
  for (const schedule of SCHEDULES) {
    const bound = verificationGasBound({ schedule });
    assert.equal(effectiveVerificationGasLimit({ schedule, estimate: 1n }), bound);
    assert.equal(effectiveVerificationGasLimit({ schedule, estimate: bound + 1000n }), bound + 1000n);
  }
});
