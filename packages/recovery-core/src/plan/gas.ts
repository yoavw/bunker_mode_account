// Conservative gas bounds, fee policy and funding arithmetic (R2_SPEC section 5), re-stated INDEPENDENTLY of @bunker/core and @bunker/wallet (they are test oracles).
//
// verificationGasLimit: a fixed implementation-specific lower bound PER GAS SCHEDULE. Validation does a fixed amount of work (one rotation); `retireKeys`/`addKeys` run in
// execution and belong to callGasLimit. SOURCE of the numbers: packages/core/src/gas.ts (PRAGUE_BOUNDS.deployed = 120_000, EIP8037_BOUNDS.deployed = 400_000), measured on geth 1.17.11 / reth
// bogota-devnet-2 with the canonical EntryPoint v0.9.0 (test/vectors/gas-measurements.json; each bound covers the worst measured case by >= 1.4x). test/plan.gas.test.ts pins the values
// and compares them with the @bunker/core table. An estimate (bundler) may only RAISE the limit; no schedule other than these two has a validated bound.
import { encodeFunctionData } from 'viem';
import type { Address, Hex } from 'viem';
import { entryPointAbi } from '../abi.ts';
import { ZERO_ADDRESS } from '../hex.ts';
import type { UnsignedOperation } from './canonical.ts';

export const SCHEDULE_PRAGUE = 'ethereum-prague-eip2929-eip2200-eip3529' as const;
export const SCHEDULE_EIP8037 = 'amsterdam-eip8037-state-gas' as const;
export type GasSchedule = typeof SCHEDULE_PRAGUE | typeof SCHEDULE_EIP8037;
export const VERIFICATION_GAS_BOUNDS: Readonly<Record<GasSchedule, bigint>> = { [SCHEDULE_PRAGUE]: 120_000n, [SCHEDULE_EIP8037]: 400_000n };

export interface VerificationGas { limit: bigint; basis: 'schedule-bound' | 'schedule-bound-raised-by-estimate' | 'explicit-user-value' | 'explicit-raised-to-schedule-bound'; schedule?: GasSchedule }
export class GasPolicyError extends Error { constructor(readonly code: 'gas-schedule-unsupported', message: string) { super(message); this.name = 'GasPolicyError'; } }
/**
 * The verificationGasLimit to put into the operation. `schedule` unknown (or absent) requires an explicit user value, otherwise it is refused: guessing the wrong schedule's bound makes valid
 * operations fail. For a known schedule the bound is never lowered (an explicit smaller value is raised to it; an estimate can only raise it).
 */
export function verificationGasLimit(o: { schedule?: string; explicit?: bigint; estimate?: bigint }): VerificationGas {
  const bound = o.schedule !== undefined && Object.hasOwn(VERIFICATION_GAS_BOUNDS, o.schedule) ? VERIFICATION_GAS_BOUNDS[o.schedule as GasSchedule] : undefined;
  const schedule = bound !== undefined ? (o.schedule as GasSchedule) : undefined;
  if (bound === undefined) {
    if (o.explicit === undefined || o.explicit <= 0n) throw new GasPolicyError('gas-schedule-unsupported', `no validated verification gas bound for the gas schedule ${o.schedule === undefined ? '(not given)' : `"${o.schedule}"`}: choose ${SCHEDULE_PRAGUE} or ${SCHEDULE_EIP8037}, or give an explicit conservative verificationGasLimit`);
    return { limit: o.estimate !== undefined && o.estimate > o.explicit ? o.estimate : o.explicit, basis: 'explicit-user-value' };
  }
  let limit = bound; let basis: VerificationGas['basis'] = 'schedule-bound';
  if (o.explicit !== undefined) { if (o.explicit > limit) { limit = o.explicit; basis = 'explicit-user-value'; } else if (o.explicit < limit) basis = 'explicit-raised-to-schedule-bound'; }
  if (o.estimate !== undefined && o.estimate > limit) { limit = o.estimate; basis = 'schedule-bound-raised-by-estimate'; }
  return { limit, basis, ...(schedule ? { schedule } : {}) };
}

// ---- calldata cost, preVerificationGas ------------------------------------------------------------------------------------------------
/** EIP-2028: 4 gas per zero byte, 16 per non-zero byte */
export function calldataGas(data: Hex): bigint { let g = 0n; for (let i = 2; i < data.length; i += 2) g += data.slice(i, i + 2) === '00' ? 4n : 16n; return g; }
const WORST_SIGNATURE: Hex = `0x${'ff'.repeat(65)}`;
/** a per-operation EntryPoint/bundler overhead, deliberately generous; chains with an L1-data-fee component need a bundler estimate (raise-only) */
export const PER_OP_OVERHEAD = 30_000n;
export const BASE_TX_GAS = 21_000n;
const gl = (hi: bigint, lo: bigint): Hex => `0x${((hi << 128n) | lo).toString(16).padStart(64, '0')}`;
/** `handleOps([op], 0x0)` calldata of the operation with a worst-case (65 non-zero bytes) signature; the signature is not known before signing */
export function handleOpsCalldata(op: UnsignedOperation, signature: Hex = WORST_SIGNATURE): Hex {
  return encodeFunctionData({ abi: entryPointAbi, functionName: 'handleOps', args: [[{ sender: op.sender, nonce: op.nonce, initCode: '0x', callData: op.callData, accountGasLimits: gl(op.verificationGasLimit, op.callGasLimit), preVerificationGas: op.preVerificationGas, gasFees: gl(op.maxPriorityFeePerGas, op.maxFeePerGas), paymasterAndData: '0x', signature }], ZERO_ADDRESS] });
}
export const preVerificationGasBound = (op: UnsignedOperation, estimate?: bigint): bigint => { const base = BASE_TX_GAS + calldataGas(handleOpsCalldata(op)) + PER_OP_OVERHEAD; return estimate !== undefined && estimate > base ? estimate : base; };

// ---- fees ------------------------------------------------------------------------------------------------------------------------------
export const GWEI = 1_000_000_000n;
export interface FeePolicy { baseFeeMultiplier?: number; maxPriorityFeePerGas?: bigint; /** hard ceiling the planner will ever put in an operation */ maxFeePerGasCap?: bigint; tipFloor?: bigint }
/** maxFeePerGas = multiplier (default 2) x baseFee + tip; tip = the node's suggestion, never below the floor (default 1 gwei) */
export function computeFees(baseFee: bigint, suggestedTip: bigint | undefined, p: FeePolicy = {}): { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; baseFee: bigint; capped: boolean } {
  const floor = p.tipFloor ?? GWEI;
  let tip = p.maxPriorityFeePerGas ?? suggestedTip ?? floor; if (p.maxPriorityFeePerGas === undefined && tip < floor) tip = floor;
  const mult = BigInt(Math.round((p.baseFeeMultiplier ?? 2) * 1000));
  let max = (mult * baseFee) / 1000n + tip; let capped = false;
  if (p.maxFeePerGasCap !== undefined && max > p.maxFeePerGasCap) {
    if (p.maxFeePerGasCap < baseFee + tip) throw new RangeError('maxFeePerGasCap is below the current base fee plus the tip');
    max = p.maxFeePerGasCap; capped = true;
  }
  return { maxFeePerGas: max, maxPriorityFeePerGas: tip, baseFee, capped };
}
/** EntryPoint v0.9 required prefund = (verification + call + preVerification gas) x maxFeePerGas (no paymaster in this application) */
export const maxAuthorizedFee = (op: Pick<UnsignedOperation, 'verificationGasLimit' | 'callGasLimit' | 'preVerificationGas' | 'maxFeePerGas'>): bigint => (op.verificationGasLimit + op.callGasLimit + op.preVerificationGas) * op.maxFeePerGas;

export interface FundingReport {
  /** EntryPoint deposit of the account, native balance of the account, and the maximum fee the operation may cost */
  deposit: bigint; accountBalance: bigint; maxFee: bigint;
  /** the part of the prefund drawn from the deposit and the part the account pays from its NATIVE BALANCE (validation sends `missingAccountFunds` from the account) */
  fromDeposit: bigint; fromAccountBalance: bigint;
  sufficient: boolean; shortfall: bigint;
}
export function fundingReport(deposit: bigint, accountBalance: bigint, maxFee: bigint): FundingReport {
  const fromDeposit = deposit < maxFee ? deposit : maxFee; const fromAccountBalance = maxFee - fromDeposit;
  const sufficient = accountBalance >= fromAccountBalance;
  return { deposit, accountBalance, maxFee, fromDeposit, fromAccountBalance, sufficient, shortfall: sufficient ? 0n : fromAccountBalance - accountBalance };
}
export type { Address };
