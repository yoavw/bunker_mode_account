// Conservative default gas bounds for the Bunker Mode ERC-4337 account (decision: maintainer, 2026-12-06), PER GAS SCHEDULE.
//
// The DEFAULT strategy for wallets, the CLI and the static recovery tool is a fixed, implementation-specific lower bound for `verificationGasLimit`,
// derived from measured worst-case validation cost. Validation does a fixed amount of work (one rotation): the bound does NOT depend on how many extra keys the operation retires (`retireKeys` runs in execution and belongs to callGasLimit). Unused verification gas is not charged (only the prefund
// liquidity grows), so generosity is cheap and no estimation machinery, bundler, full node or state-override RPC is needed. A bundler's own estimate may
// RAISE the limit but must never LOWER it (`effectiveVerificationGasLimit`).
//
// THE BOUNDS BELONG TO ONE ACCOUNT IMPLEMENTATION AND ONE GAS SCHEDULE. The schedule is a REQUIRED argument: there is no default, because applying the wrong
// schedule's bound makes valid operations fail (measured: the Prague-schedule bound is far too small on an EIP-8037 chain, where every new storage slot costs
// 97,920 STATE gas that is drawn from the operation's gas). A schedule without a validated bound for a case throws instead of guessing.
/** Implementations. Each has its own measured bounds. Only the minimal implementation is registered here; an optional extension supplies its own table. */
export const IMPL_MINIMAL = 'minimal' as const; // SimpleBunkerModeAccount (ERC-4337 only)
export type Implementation = typeof IMPL_MINIMAL | (string & {});

export const SCHEDULE_PRAGUE = 'ethereum-prague-eip2929-eip2200-eip3529' as const;
export const SCHEDULE_EIP8037 = 'amsterdam-eip8037-state-gas' as const;
export type GasSchedule = typeof SCHEDULE_PRAGUE | typeof SCHEDULE_EIP8037;

export interface Bounds { readonly deployed: bigint; /** first operation that deploys the account through initCode; null = NOT validated for this schedule */ readonly counterfactual: bigint | null }
export type BoundsTable = Record<GasSchedule, Bounds>;

// Measured true minimum verificationGasLimit (test/vectors/gas-measurements.json); a bound must cover every measurement by >= 1.4x (checked by the tests):
//   Prague (geth 1.17.11, canonical EntryPoint v0.9.0, Rundler environment), deployed n = 0..4: 75,643 / 99,942 / 124,242 / 148,812 / 173,563; counterfactual (twin simulation) n = 0, 4: 257,211 / 355,040.
//   EIP-8037 (reth bogota-devnet-2), deployed n = 0..4: 270,382 / 382,800 / 495,216 / 607,633 / 720,051; counterfactual n = 0, 4: 885,026 / 1,335,424 (new slots and code deposit are state gas drawn from the operation's gas).
export const PRAGUE_BOUNDS: Bounds = { deployed: 120_000n, counterfactual: 400_000n };
export const EIP8037_BOUNDS: Bounds = { deployed: 400_000n, counterfactual: 1_250_000n };
export const VERIFICATION_GAS_BOUNDS: Record<string, BoundsTable> = {
  [IMPL_MINIMAL]: { [SCHEDULE_PRAGUE]: PRAGUE_BOUNDS, [SCHEDULE_EIP8037]: EIP8037_BOUNDS },
};

export interface BoundOptions { implementation: Implementation; schedule: GasSchedule; counterfactual?: boolean }

/** Evaluate a bounds table (shared with the native extension's own table). Refuses unknown schedules and unmeasured cases. */
export function boundFromTable(table: BoundsTable | undefined, opts: BoundOptions): bigint {
  if (!table) throw new RangeError(`unknown account implementation ${String(opts.implementation)}: no validated bound`);
  const b = table[opts.schedule];
  if (!b) throw new RangeError(`unknown gas schedule ${String(opts.schedule)}: no validated bound (re-measure before supporting this chain)`);
  const p = opts.counterfactual ? b.counterfactual : b.deployed;
  if (!p) throw new RangeError(`no validated counterfactual-deployment bound for ${opts.implementation} on schedule ${opts.schedule}: measure it first`);
  return p;
}

export function verificationGasBound(opts: BoundOptions): bigint {
  return boundFromTable(VERIFICATION_GAS_BOUNDS[opts.implementation], opts);
}

/** The limit to put in the operation: the conservative bound, optionally raised by an estimate. An estimate can never reduce it (a bundler simulating with a dummy signature stops before the rotation's storage writes and undercounts). */
export function raiseOnly(bound: bigint, estimate?: bigint): bigint {
  return estimate !== undefined && estimate > bound ? estimate : bound;
}
export function effectiveVerificationGasLimit(opts: BoundOptions & { estimate?: bigint }): bigint {
  return raiseOnly(verificationGasBound(opts), opts.estimate);
}
