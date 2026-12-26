// Canonical JSON and the plan hash (R2_SPEC section 5): `planHash = keccak256(utf8(canonicalJson(planBody)))`.
//
// CANONICALIZATION (a strict subset of RFC 8785 sufficient for this data; documented in docs/recovery/FORMATS.md section 6):
//   * the value is built ONLY from: objects, arrays, strings, safe non-negative integers and booleans. `undefined` members are OMITTED, `null`, floats, negative numbers,
//     bigint and NaN are refused (callers convert quantities to hex strings first),
//   * object members are sorted by key (UTF-16 code unit order, as `Array.prototype.sort` on strings does), no insignificant whitespace,
//   * arrays keep their order (every list of the body has an order that is itself part of the content: sorted by the plan builder, see planBody),
//   * strings are escaped exactly as `JSON.stringify` does,
//   * addresses are lower-case 0x-hex, byte strings lower-case 0x-hex, quantities `0x` + minimal lower-case hex (`0x0` for zero).
// Two implementations that follow these rules produce byte-identical output; `scripts/check_recovery_vectors.py` recomputes the plan hash independently.
import { keccak256, stringToHex } from 'viem';
import type { Address, Hex } from 'viem';
import { RecoveryError } from '../errors.ts';
import type { ChainBinding } from '../session.ts';

export type Json = string | number | boolean | Json[] | { [k: string]: Json | undefined };

export function canonicalJson(v: Json | undefined): string {
  if (v === undefined) throw new RecoveryError('canonical-undefined', 'undefined at the top level');
  return write(v);
}
function write(v: Json | undefined): string {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') { if (!Number.isSafeInteger(v) || v < 0) throw new RecoveryError('canonical-number', 'only non-negative safe integers are canonical numbers'); return String(v); }
  if (Array.isArray(v)) return `[${v.map((x) => { if (x === undefined) throw new RecoveryError('canonical-undefined', 'undefined in an array'); return write(x); }).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const keys = Object.keys(v).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${write((v as Record<string, Json | undefined>)[k])}`).join(',')}}`;
  }
  throw new RecoveryError('canonical-type', 'a value of an unsupported type reached the canonical encoder');
}

export const quantityHex = (n: bigint): Hex => { if (n < 0n) throw new RecoveryError('canonical-number', 'negative quantity'); return `0x${n.toString(16)}`; };
export const lcAddress = (a: string): Address => a.toLowerCase() as Address;
export const lcHex = (h: string): Hex => h.toLowerCase() as Hex;

/** the unsigned operation fields exactly as they are hashed and exported */
export interface UnsignedOperation {
  sender: Address; nonce: bigint; callData: Hex; callGasLimit: bigint; verificationGasLimit: bigint; preVerificationGas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint;
}
export const PLAN_FORMAT = 'bunker-recovery-plan/1';
export type ReplacementMethod = 'pasted' | 'generated' | 'hardware';
export const REPLACEMENT_METHODS: readonly ReplacementMethod[] = ['pasted', 'generated', 'hardware'];
/** the portable part of a plan: what the operation artifact carries and what the plan hash covers */
export interface PlanBody {
  binding: ChainBinding;
  operation: UnsignedOperation;
  userOpHash: Hex;
  /** `replacements[0]` is the mandatory replacement, the rest are the additions (same order as `additions`) */
  replacements: { address: Address; method: ReplacementMethod; path?: string }[];
  authenticator: Address; additions: Address[]; retirements: Address[];
  pinnedBlock: bigint; pinnedBlockHash: Hex;
}
/** The canonical JSON VALUE of a plan body (see the header). */
export function planBodyJson(b: PlanBody): Json {
  return {
    format: PLAN_FORMAT,
    binding: { chainId: b.binding.chainId, genesisHash: lcHex(b.binding.genesisHash), entryPoint: lcAddress(b.binding.entryPoint), account: lcAddress(b.binding.account), ...(b.binding.factory ? { factory: lcAddress(b.binding.factory) } : {}) },
    operation: { sender: lcAddress(b.operation.sender), nonce: quantityHex(b.operation.nonce), callData: lcHex(b.operation.callData), callGasLimit: quantityHex(b.operation.callGasLimit), verificationGasLimit: quantityHex(b.operation.verificationGasLimit),
      preVerificationGas: quantityHex(b.operation.preVerificationGas), maxFeePerGas: quantityHex(b.operation.maxFeePerGas), maxPriorityFeePerGas: quantityHex(b.operation.maxPriorityFeePerGas), initCode: '0x', paymasterAndData: '0x' },
    userOpHash: lcHex(b.userOpHash),
    plan: { authenticator: lcAddress(b.authenticator), replacements: b.replacements.map((r) => ({ address: lcAddress(r.address), method: r.method, ...(r.path !== undefined ? { path: r.path } : {}) })),
      additions: b.additions.map(lcAddress), retirements: b.retirements.map(lcAddress), pinnedBlock: quantityHex(b.pinnedBlock), pinnedBlockHash: lcHex(b.pinnedBlockHash) },
  };
}
export const canonicalPlanBody = (b: PlanBody): string => canonicalJson(planBodyJson(b));
export const computePlanHash = (b: PlanBody): Hex => keccak256(stringToHex(canonicalPlanBody(b)));
/** lists of addresses are sorted ascending (lower-case) by the builder so that the hash does not depend on the order the user typed them */
export const sortedAddresses = (l: readonly Address[]): Address[] => [...l].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0));
