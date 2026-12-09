import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verificationGasBound, effectiveVerificationGasLimit, SCHEDULE_PRAGUE, SCHEDULE_EIP8037, IMPL_MINIMAL, type GasSchedule } from '../src/index.ts';
import m from './vectors/gas-measurements.json' with { type: 'json' };

const IMPLS = [IMPL_MINIMAL];
const SCHEDULES = [SCHEDULE_PRAGUE, SCHEDULE_EIP8037] as const;
const key = { [SCHEDULE_PRAGUE]: 'prague', [SCHEDULE_EIP8037]: 'eip8037' } as const;

test('every bound covers every measured true minimum by >= 1.4x, per implementation, schedule and case (deployed and counterfactual)', () => {
  for (const implementation of IMPLS) for (const schedule of SCHEDULES) {
    const meas = (m as any)[key[schedule]];
    assert.ok(verificationGasBound({ implementation, schedule }) >= BigInt(Math.ceil(meas.deployed.trueMinimum * 1.4)), `${implementation} ${schedule} deployed`);
    assert.ok(verificationGasBound({ implementation, schedule, counterfactual: true }) >= BigInt(Math.ceil(meas.counterfactual.trueMinimum * 1.4)), `${implementation} ${schedule} counterfactual`);
  }
});
test('verificationGasLimit does not depend on how many keys the execution retires: the recovery measurements stay under the same bound', () => {
  for (const schedule of SCHEDULES) {
    const meas = (m as any)[key[schedule]];
    for (const r of meas.recoveryVerification ?? []) assert.ok(BigInt(r.trueMinimum) * 14n <= verificationGasBound({ implementation: IMPL_MINIMAL, schedule }) * 10n, `${schedule} k=${r.retiredKeys}`);
  }
});
test('the Prague bound would NOT have been enough on the EIP-8037 schedule', () => {
  assert.ok(verificationGasBound({ implementation: IMPL_MINIMAL, schedule: SCHEDULE_PRAGUE }) < BigInt((m as any).eip8037.deployed.trueMinimum));
});
test('the combined implementation is not in the ERC-4337-only package (its bounds are exported by the native extension)', () => {
  assert.throws(() => verificationGasBound({ implementation: 'native', schedule: SCHEDULE_PRAGUE }), /unknown account implementation/);
});
test('implementation and schedule are mandatory; unknown ones are refused, never guessed', () => {
  assert.throws(() => verificationGasBound({ implementation: IMPL_MINIMAL, schedule: 'nonsense' as GasSchedule }), RangeError);
  assert.throws(() => verificationGasBound({ implementation: 'nonsense', schedule: SCHEDULE_PRAGUE }), RangeError);
  // @ts-expect-error implementation is required (no default)
  assert.throws(() => verificationGasBound({ schedule: SCHEDULE_PRAGUE }), RangeError);
  // @ts-expect-error schedule is required (no default)
  assert.throws(() => verificationGasBound({ implementation: IMPL_MINIMAL }), RangeError);
});
test('the counterfactual bound exceeds the deployed bound on every schedule', () => {
  for (const implementation of IMPLS) for (const schedule of SCHEDULES) assert.ok(verificationGasBound({ implementation, schedule, counterfactual: true }) > verificationGasBound({ implementation, schedule }));
});
test('an estimate may raise the limit but can NEVER lower it (a dummy-signature estimate undercounts the success path)', () => {
  for (const implementation of IMPLS) for (const schedule of SCHEDULES) {
    const bound = verificationGasBound({ implementation, schedule });
    assert.equal(effectiveVerificationGasLimit({ implementation, schedule, estimate: 1n }), bound);
    assert.equal(effectiveVerificationGasLimit({ implementation, schedule, estimate: bound + 1000n }), bound + 1000n);
  }
  assert.equal(effectiveVerificationGasLimit({ implementation: IMPL_MINIMAL, schedule: SCHEDULE_PRAGUE, estimate: BigInt((m as any).prague.deployed.bundlerEstimate) }), verificationGasBound({ implementation: IMPL_MINIMAL, schedule: SCHEDULE_PRAGUE }));
});
