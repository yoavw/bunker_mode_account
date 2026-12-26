// Operation construction (R2_SPEC section 5). `sender = account`, `nonce = EntryPoint.getNonce(account, 0)`, `initCode = 0x`, `paymasterAndData = 0x`,
// `callData = rotateAndExecute(R, calls)` with `calls` = [addKeys(additions)] [retireKeys(retirements)] (each at most once, in this order), encoded by the recovery-core encoders.
// NOTHING here asks anything to sign: gas comes from bounds and simulations (`eth_estimateGas` from the EntryPoint with the post-rotation key states set by a state override). The
// optional bundler estimate lives in plan/bundler.ts and carries a dummy ephemeral signature only.
import { concat, keccak256, pad, toHex } from 'viem';
import type { Address, Hex } from 'viem';
import { addKeysCall, decodeAddKeys, decodeRetireKeys, decodeRotateAndExecute, decodeUint256, encodeBalanceOf, encodeGetNonce, encodeRotateAndExecute, retireKeysCall } from '../abi.ts';
import type { Call } from '../abi.ts';
import { userOpHash as hashOp } from '../hash.ts';
import type { PackedUserOperation } from '../hash.ts';
import { sameAddress } from '../hex.ts';
import type { ChainReader } from '../rpc.ts';
import type { ChainBinding } from '../session.ts';
import type { UnsignedOperation } from './canonical.ts';
import { calldataGas } from './gas.ts';

// ---- storage slot of keys(address) for the state override -------------------------------------------------------------------------
/** ERC-7201 root of the account's namespaced storage: keccak256(abi.encode(uint256(keccak256("bunker.storage.Account")) - 1)) & ~0xff (docs/STORAGE_LAYOUT.md); `keys` is the mapping at slot 0 of the struct.
 *  Re-stated here; test/plan.operation.test.ts recomputes it from the namespace string and checks the slot against the contract on a dev chain. */
export const ACCOUNT_STORAGE_LOCATION: Hex = '0x0f2bcd2587afdbd855ad533b9b25471ecbec1fcf7a330f019d0cc94645445f00';
export const keysSlot = (a: Address): Hex => keccak256(concat([pad(a, { size: 32 }), ACCOUNT_STORAGE_LOCATION]));
const word = (n: number): Hex => toHex(n, { size: 32 });

// ---- callData ---------------------------------------------------------------------------------------------------------------------
export function buildCalls(account: Address, additions: readonly Address[], retirements: readonly Address[]): Call[] {
  return [...(additions.length ? [addKeysCall(account, additions)] : []), ...(retirements.length ? [retireKeysCall(account, retirements)] : [])];
}
export const buildCallData = (account: Address, replacement: Address, additions: readonly Address[], retirements: readonly Address[]): Hex => encodeRotateAndExecute(replacement, buildCalls(account, additions, retirements));

export type DecodedShape = { ok: true; replacement: Address; additions: Address[]; retirements: Address[] } | { ok: false; reason: string };
/**
 * STRICT decode of a recovery callData: `rotateAndExecute(R, calls)` whose calls are, in this order and each at most once, `addKeys(list)` then `retireKeys(list)`, every call a zero-value
 * call of the account to itself, non-empty lists, no zero addresses. The calldata must equal the canonical re-encoding of what was decoded (no trailing bytes, no alternative ABI encodings).
 * Anything else ("transfers, upgrades, addSignedHash, nested execution, other self-calls") is refused: R2_SPEC section 1. Never throws.
 */
export function decodeRecoveryCallData(callData: unknown, account: Address): DecodedShape {
  const d = decodeRotateAndExecute(callData, { strictCalls: true });
  if (!d.ok) return { ok: false, reason: `not a rotateAndExecute call (${d.error})` };
  const calls = d.value.calls!;
  if (calls.length > 2) return { ok: false, reason: `${calls.length} calls: at most addKeys and retireKeys are allowed` };
  let additions: Address[] = [], retirements: Address[] = []; let stage = 0;
  for (const [n, c] of calls.entries()) {
    if (!sameAddress(c.target, account)) return { ok: false, reason: `call ${n} does not target the account itself` };
    if (c.value !== 0n) return { ok: false, reason: `call ${n} carries value` };
    const add = decodeAddKeys(c.data), ret = decodeRetireKeys(c.data);
    if (add && stage === 0) { if (add.length === 0) return { ok: false, reason: 'addKeys with an empty list' }; additions = add; stage = 1; }
    else if (ret && stage <= 1) { if (ret.length === 0) return { ok: false, reason: 'retireKeys with an empty list' }; retirements = ret; stage = 2; }
    else return { ok: false, reason: `call ${n} is not an allowed call or is out of order (addKeys first, then retireKeys, each at most once)` };
  }
  for (const a of [...additions, ...retirements, d.value.next]) if (/^0x0{40}$/.test(a.toLowerCase())) return { ok: false, reason: 'a zero address inside the calls' };
  if (buildCallData(account, d.value.next, additions, retirements).toLowerCase() !== (callData as Hex).toLowerCase()) return { ok: false, reason: 'the calldata is not the canonical encoding of its own decoding (trailing or alternative bytes)' };
  return { ok: true, replacement: d.value.next, additions, retirements };
}

// ---- hashing ----------------------------------------------------------------------------------------------------------------------
const gl = (hi: bigint, lo: bigint): Hex => pad(toHex((hi << 128n) | lo), { size: 32 });
export const U128_MAX = (1n << 128n) - 1n;
export function toPacked(op: UnsignedOperation, signature: Hex = '0x'): PackedUserOperation {
  for (const [k, v] of Object.entries({ verificationGasLimit: op.verificationGasLimit, callGasLimit: op.callGasLimit, maxFeePerGas: op.maxFeePerGas, maxPriorityFeePerGas: op.maxPriorityFeePerGas })) if (v < 0n || v > U128_MAX) throw new RangeError(`${k} does not fit 128 bits`);
  return { sender: op.sender, nonce: op.nonce, initCode: '0x', callData: op.callData, accountGasLimits: gl(op.verificationGasLimit, op.callGasLimit), preVerificationGas: op.preVerificationGas, gasFees: gl(op.maxPriorityFeePerGas, op.maxFeePerGas), paymasterAndData: '0x', signature };
}
/** the canonical EntryPoint v0.9 hash of the operation, computed by the independent hasher */
export const operationUserOpHash = (op: UnsignedOperation, b: Pick<ChainBinding, 'chainId' | 'entryPoint'>): Hex => hashOp({ userOp: toPacked(op), chainId: b.chainId, entryPoint: b.entryPoint });

// ---- reads ------------------------------------------------------------------------------------------------------------------------
export async function readNonce(reader: ChainReader, entryPoint: Address, account: Address, block: bigint | 'latest'): Promise<bigint> {
  const n = decodeUint256(await reader.call(entryPoint, encodeGetNonce(account, 0n), block)); if (n === null) throw new Error('EntryPoint.getNonce returned an unexpected value'); return n;
}
export async function readFunding(reader: ChainReader, entryPoint: Address, account: Address, block: bigint | 'latest'): Promise<{ deposit: bigint; balance: bigint }> {
  const dep = decodeUint256(await reader.call(entryPoint, encodeBalanceOf(account), block)); if (dep === null) throw new Error('EntryPoint.balanceOf returned an unexpected value');
  return { deposit: dep, balance: await reader.getBalance(account, block) };
}

// ---- callGasLimit by simulation ---------------------------------------------------------------------------------------------------
const firstLine = (e: unknown): string => (String((e as { message?: string }).message ?? e).split('\n')[0] ?? '').slice(0, 200);
/** a REVERT / out-of-gas of the simulated call, as opposed to a provider that does not support the request (state override, unusual `from`) */
const isRevert = (e: unknown): boolean => { const m = `${(e as { message?: string }).message ?? ''}`; return /revert|out of gas/i.test(m) && !/(state ?override|not supported|unsupported|method .* (not found|does not exist)|invalid (params|argument))/i.test(m); };
export interface CallGasEstimate { callGasLimit: bigint; raw: bigint | null; basis: 'state-override-simulation' | 'plain-simulation' | 'explicit'; note: string; execution: { status: 'succeeds' | 'reverts' | 'unknown'; basis: 'state-override' | 'plain' | 'explicit-limit' | 'none'; reason?: string } }
export class GasEstimateError extends Error { constructor(readonly code: 'execution-reverts-in-simulation' | 'gas-estimate-unavailable', message: string) { super(message); this.name = 'GasEstimateError'; } }
/**
 * callGasLimit WITHOUT any signature (the wallet's order of preference, re-implemented): (1) `eth_estimateGas` of the execution call from the EntryPoint with the POST-ROTATION key
 * states set by a state override (authenticator 2, replacement 1) + margin (30% + 20 000); (2) the same without the override when the provider lacks state overrides; (3) otherwise
 * an explicit user limit is required. All calls of a recovery operation are self-calls, which cannot be simulated one by one, so there is no inner-call fallback.
 * An explicit limit wins but is still simulated at that gas so that a revert is reported.
 */
export async function estimateCallGas(reader: ChainReader, p: { entryPoint: Address; account: Address; callData: Hex; authenticator: Address; replacement: Address; explicit?: bigint; marginPercent?: number; margin?: bigint }): Promise<CallGasEstimate> {
  const override = { [p.account]: { stateDiff: { [keysSlot(p.authenticator)]: word(2), [keysSlot(p.replacement)]: word(1) } } };
  const pct = BigInt(100 + (p.marginPercent ?? 30)), add = p.margin ?? 20_000n;
  const call = { from: p.entryPoint, to: p.account, data: p.callData };
  if (p.explicit !== undefined) {
    const gas = p.explicit + 21_000n + calldataGas(p.callData);   // an eth_call pays the transaction's intrinsic gas before the call runs
    try { await reader.callFrom({ ...call, gas }, 'latest', override); return { callGasLimit: p.explicit, raw: null, basis: 'explicit', note: 'explicit user-supplied limit', execution: { status: 'succeeds', basis: 'explicit-limit' } }; }
    catch (e) { return { callGasLimit: p.explicit, raw: null, basis: 'explicit', note: 'explicit user-supplied limit', execution: isRevert(e) ? { status: 'reverts', basis: 'explicit-limit', reason: firstLine(e) } : { status: 'unknown', basis: 'none', reason: `simulation unavailable: ${firstLine(e)}` } }; }
  }
  const wrap = (raw: bigint, basis: CallGasEstimate['basis'], note: string, eb: 'state-override' | 'plain'): CallGasEstimate => ({ callGasLimit: (raw * pct) / 100n + add, raw, basis, note, execution: { status: 'succeeds', basis: eb } });
  let reverted: string | undefined;
  try { return wrap(await reader.estimateGas(call, 'latest', override), 'state-override-simulation', 'execution simulated from the EntryPoint with the post-rotation key states set by a state override', 'state-override'); } catch (e) { if (isRevert(e)) reverted = firstLine(e); }
  if (reverted === undefined) { try { return wrap(await reader.estimateGas(call, 'latest'), 'plain-simulation', 'execution simulated without the post-rotation key states (the provider did not accept the state override)', 'plain'); } catch (e) { if (isRevert(e)) reverted = firstLine(e); else throw new GasEstimateError('gas-estimate-unavailable', `callGasLimit cannot be estimated (${firstLine(e)}); supply an explicit conservative callGasLimit (no real signature is ever sent for exploratory estimation)`); } }
  throw new GasEstimateError('execution-reverts-in-simulation', `the execution reverts in simulation (${reverted}). Signing it anyway would still retire the authenticator and activate the replacement, charge fees and NOT perform the additional changes`);
}
