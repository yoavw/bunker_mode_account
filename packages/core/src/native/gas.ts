// Conservative verificationGasLimit bounds of the COMBINED implementation (NativeBunkerModeAccount), ERC-4337 path. Optional native extension: kept out of the
// ERC-4337-only package. Same method and measurement rules as ../gas.ts; see test/vectors/native/gas-measurements.json for the measurements.
import { boundFromTable, raiseOnly, PRAGUE_BOUNDS, EIP8037_BOUNDS, SCHEDULE_PRAGUE, SCHEDULE_EIP8037, type BoundOptions, type BoundsTable } from '../gas.ts';

export const IMPL_NATIVE = 'native' as const;
// Measured: the ERC-4337 path of the combined implementation costs the same as the minimal one within ~100 gas (deployed Prague n = 0..4: 75,733 / 99,942 / 124,332 / 148,902 / 173,563;
// EIP-8037 identical to the minimal implementation at 1,000-gas resolution), so the same conservative tables apply and are re-validated against these measurements by the tests.
export const NATIVE_VERIFICATION_GAS_BOUNDS: BoundsTable = { [SCHEDULE_PRAGUE]: PRAGUE_BOUNDS, [SCHEDULE_EIP8037]: EIP8037_BOUNDS };

export function nativeVerificationGasBound(opts: Omit<BoundOptions, 'implementation'>): bigint {
  return boundFromTable(NATIVE_VERIFICATION_GAS_BOUNDS, { ...opts, implementation: IMPL_NATIVE });
}
export function effectiveNativeVerificationGasLimit(opts: Omit<BoundOptions, 'implementation'> & { estimate?: bigint }): bigint {
  return raiseOnly(nativeVerificationGasBound(opts), opts.estimate);
}
