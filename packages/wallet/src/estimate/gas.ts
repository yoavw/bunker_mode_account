// Local, bundler-independent gas bounds (docs/GAS_ESTIMATION.md; decisions U3, U6). Nothing here can disclose a real signature: there is none.
import { encodeFunctionData, toHex } from 'viem';
import type { Address, Hex } from 'viem';
import { ENTRYPOINT_V09, effectiveVerificationGasLimit, raiseOnly, SCHEDULE_PRAGUE, type GasSchedule, type Implementation, IMPL_MINIMAL, ZERO_ADDRESS, type Call, decodeAddKeys, decodeRetireKeys } from '@bunker/core';
import { ACCOUNT_STORAGE_LOCATION, keysSlot, entryPointAbi, type Client } from '../chain.ts';
import { packOp } from '../userop.ts';
import type { OpFields } from '../types.ts';

export class NeedExplicitGas extends Error { constructor(m: string, what = 'callGasLimit') { super(`${m}; supply an explicit conservative ${what} (no real signature is ever sent for exploratory estimation)`); this.name = 'NeedExplicitGas'; } }

export interface FeePolicy {
  /** maxFeePerGas = baseFeeMultiplier × baseFee + maxPriorityFeePerGas (default 2). Headroom matters because changing signed fees needs another signature from an exposed key. */
  baseFeeMultiplier?: number;
  /** wei; default: the node's suggestion, else 1 gwei */
  maxPriorityFeePerGas?: bigint;
  /** hard ceiling the wallet will ever put in an operation (user safety) */
  maxFeePerGasCap?: bigint;
}
export async function computeFees(client: Client, policy: FeePolicy = {}): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; baseFee: bigint }> {
  const block = await client.getBlock({ blockTag: 'latest' });
  const baseFee = block.baseFeePerGas ?? 0n;
  let tip = policy.maxPriorityFeePerGas;
  if (tip === undefined) { try { tip = await client.estimateMaxPriorityFeePerGas(); } catch { tip = 1_000_000_000n; } }
  const mult = policy.baseFeeMultiplier ?? 2;
  let max = BigInt(Math.ceil(mult * 1000)) * baseFee / 1000n + tip;
  if (policy.maxFeePerGasCap !== undefined && max > policy.maxFeePerGasCap) { if (policy.maxFeePerGasCap < baseFee + tip) throw new Error('maxFeePerGasCap is below the current base fee plus tip'); max = policy.maxFeePerGasCap; }
  return { maxFeePerGas: max, maxPriorityFeePerGas: tip, baseFee };
}

const calldataGas = (data: Hex): bigint => { let g = 0n; for (let i = 2; i < data.length; i += 2) g += data.slice(i, i + 2) === '00' ? 4n : 16n; return g; };
const tokens = (data: Hex): bigint => { let t = 0n; for (let i = 2; i < data.length; i += 2) t += data.slice(i, i + 2) === '00' ? 1n : 4n; return t; };
/** the signature is not known before signing: bound it by 65 non-zero bytes */
const WORST_SIGNATURE: Hex = `0x${'ff'.repeat(65)}`;
const handleOpsData = (f: Readonly<OpFields>, beneficiary: Address): Hex => encodeFunctionData({ abi: entryPointAbi, functionName: 'handleOps', args: [[packOp(f, WORST_SIGNATURE)], beneficiary] });

/**
 * preVerificationGas: 21,000 base transaction cost + calldata of the handleOps call (worst-case signature) + a fixed per-operation EntryPoint/bundler overhead.
 * Conservative on purpose (a bundler's own, larger minimum may RAISE it via `raiseOnly`, nothing may lower it). L2 data-fee components are NOT modelled:
 * on such chains supply a bundler estimate.
 */
export const PER_OP_OVERHEAD = 30_000n;
export function preVerificationGasBound(f: Readonly<OpFields>, bundlerEstimate?: bigint): bigint {
  const base = 21_000n + calldataGas(handleOpsData(f, ZERO_ADDRESS)) + PER_OP_OVERHEAD;
  return raiseOnly(base, bundlerEstimate);
}

export interface ExecutionSimulation { status: 'succeeds' | 'reverts' | 'unknown'; reason?: string; /** which simulation produced it */ basis?: 'state-override' | 'plain' }
export interface CallGasEstimate { callGasLimit: bigint; basis: 'state-override-simulation' | 'plain-simulation' | 'inner-calls'; raw: bigint; note: string; /** whether the application execution is predicted to succeed (no signature is involved) */ execution: ExecutionSimulation }
const firstLine = (e: unknown): string => (String((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? e).split('\n')[0] ?? '');
/** a REVERT (or running out of the given gas) of the simulated call, as opposed to a provider that does not support the request (state overrides, `from` a contract, ...). Note geth words an out-of-gas eth_call as "Missing or invalid parameters ... out of gas", so the details are examined too. */
const isRevert = (e: unknown): boolean => { const m = `${(e as { shortMessage?: string }).shortMessage ?? ''} ${(e as Error).message ?? ''} ${(e as { details?: string }).details ?? ''}`; return /revert|out of gas/i.test(m) && !/(state ?override|not supported|unsupported|method .* (not found|does not exist))/i.test(m); };
export class CallReverts extends NeedExplicitGas { constructor(readonly reason: string) { super(`THE APPLICATION CALL REVERTS IN SIMULATION (${reason}). Gas cannot be estimated for a reverting call. Signing it anyway would still retire the signing key and activate the replacement, charge fees, and NOT perform the intended action`); this.name = 'CallReverts'; } }
/** Simulates the execution call of the operation from the EntryPoint (post-rotation key states by state override when supported). A simulation, never a signature. */
export async function simulateExecution(client: Client, p: { account: Address; callData: Hex; signer: Address; next: Address; entryPoint?: Address; gas?: bigint }): Promise<ExecutionSimulation> {
  const entryPoint = p.entryPoint ?? ENTRYPOINT_V09;
  // an eth_call pays the transaction's intrinsic gas (21,000 + calldata) before the call runs; the real inner call gets exactly callGasLimit, so add the intrinsic part to the explicit limit being simulated
  const gas = p.gas === undefined ? undefined : p.gas + 21_000n + calldataGas(p.callData);
  const code = await client.getCode({ address: p.account });
  if (!code || code === '0x') return { status: 'unknown', reason: 'the account is not deployed yet' };
  const stateOverride = [{ address: p.account, stateDiff: [{ slot: keysSlot(p.signer), value: toHex(2, { size: 32 }) }, { slot: keysSlot(p.next), value: toHex(1, { size: 32 }) }] }];
  try { await client.call({ account: entryPoint, to: p.account, data: p.callData, stateOverride, ...(gas ? { gas } : {}) }); return { status: 'succeeds', basis: 'state-override' }; }
  catch (e) { if (isRevert(e)) return { status: 'reverts', reason: firstLine(e), basis: 'state-override' }; }
  try { await client.call({ account: entryPoint, to: p.account, data: p.callData, ...(gas ? { gas } : {}) }); return { status: 'succeeds', basis: 'plain' }; }
  catch (e) { return isRevert(e) ? { status: 'reverts', reason: `${firstLine(e)} (simulated without the post-rotation key states)`, basis: 'plain' } : { status: 'unknown', reason: `simulation unavailable: ${firstLine(e)}` }; }
}
/**
 * callGasLimit WITHOUT a signature. Order of preference (decision U6):
 *   1. eth_estimateGas of the account's execution call from the EntryPoint with the post-rotation key states set by a state override
 *      (signer 2, next 1), margin added;
 *   2. the same without the override (provider lacks state overrides): key states are those before the rotation;
 *   3. each inner call simulated from the account, summed with per-call overhead: NOT equivalent to the full execution (calls that depend on
 *      state changes made by earlier calls can be mis-estimated); self-calls cannot be simulated this way.
 * Explicit limits always win. Never uses a bundler and never a signature.
 */
export async function estimateCallGas(client: Client, p: { account: Address; callData: Hex; calls: readonly Call[]; signer: Address; next: Address; entryPoint?: Address; marginPercent?: number; margin?: bigint; explicit?: bigint }): Promise<CallGasEstimate> {
  const pct = BigInt(100 + (p.marginPercent ?? 30));
  const add = p.margin ?? 20_000n;
  const wrap = (raw: bigint, basis: CallGasEstimate['basis'], note: string): CallGasEstimate => ({ callGasLimit: (raw * pct) / 100n + add, basis, raw, note, execution: { status: 'succeeds', basis: basis === 'plain-simulation' ? 'plain' : 'state-override' } });
  if (p.explicit !== undefined) { const sim = await simulateExecution(client, { account: p.account, callData: p.callData, signer: p.signer, next: p.next, entryPoint: p.entryPoint, gas: p.explicit }); return { callGasLimit: p.explicit, basis: 'inner-calls', raw: p.explicit, note: 'explicit user-supplied limit', execution: sim }; }
  const entryPoint = p.entryPoint ?? ENTRYPOINT_V09;
  const code = await client.getCode({ address: p.account });
  if (code && code !== '0x') {
    const stateOverride = [{ address: p.account, stateDiff: [{ slot: keysSlot(p.signer), value: toHex(2, { size: 32 }) }, { slot: keysSlot(p.next), value: toHex(1, { size: 32 }) }] }];
    let reverted: string | undefined;
    try { return wrap(await client.estimateGas({ account: entryPoint, to: p.account, data: p.callData, stateOverride }), 'state-override-simulation', 'execution simulated from the EntryPoint with the post-rotation key states'); } catch (e) { if (isRevert(e)) reverted = firstLine(e); }
    if (reverted === undefined) { try { return wrap(await client.estimateGas({ account: entryPoint, to: p.account, data: p.callData }), 'plain-simulation', 'execution simulated without the post-rotation key states (state override unavailable)'); } catch (e) { if (isRevert(e)) reverted = firstLine(e); } }
    if (reverted !== undefined) throw new CallReverts(reverted);
  }
  let sum = 0n;
  for (const [i, c] of p.calls.entries()) {
    if (c.target.toLowerCase() === p.account.toLowerCase()) throw new NeedExplicitGas(`call ${i} targets the account itself and cannot be simulated call by call`);
    try { sum += await client.estimateGas({ account: p.account, to: c.target, value: c.value, data: c.data }); } catch (e) { if (isRevert(e)) throw new CallReverts(`call ${i}: ${firstLine(e)}`); throw new NeedExplicitGas(`call ${i} cannot be simulated (${(e as Error).message.split('\n')[0]})`); }
    sum += 25_000n; // per-call forwarding/accounting overhead of the account's execution loop
  }
  return { ...wrap(sum + 40_000n, 'inner-calls', 'inner calls simulated one by one (not equivalent to the full execution when calls depend on earlier state changes)'), execution: { status: 'unknown', reason: 'the full execution could not be simulated' } };
}

export interface OuterGas { gasLimit: bigint; breakdown: Record<string, bigint> }
/**
 * Conservative gas LIMIT of the outer handleOps transaction (direct submission), computed BEFORE a real signature exists:
 *   intrinsic (21,000 + calldata with a worst-case 65-byte signature; the EIP-7623 floor is also computed and the larger wins)
 *   + (verificationGasLimit + callGasLimit + INNER_GAS_OVERHEAD) × 64/63    [EIP-150: a call forwards at most 63/64 of the remaining gas, and the
 *                                                                           EntryPoint requires gasleft()·63/64 ≥ callGasLimit + 10,000 before executing]
 *   + EntryPoint fixed overhead (loop, prefund accounting, event, refund and beneficiary transfer) + margin.
 * Not exact and not meant to be. Validated against the real EntryPoint v0.9.0 (test/outer-gas.e2e.mjs); on schedules other than Prague the
 * numbers are NOT validated here and the function refuses (the maintainer must supply an explicit limit).
 */
export const ENTRYPOINT_FIXED_OVERHEAD = 120_000n;
export function outerGasBound(f: Readonly<OpFields>, opts: { schedule: GasSchedule; beneficiary?: Address; explicit?: bigint }): OuterGas {
  if (opts.explicit !== undefined) return { gasLimit: opts.explicit, breakdown: { explicit: opts.explicit } };
  if (opts.schedule !== SCHEDULE_PRAGUE) throw new NeedExplicitGas(`the outer-gas bound is validated only for ${SCHEDULE_PRAGUE}, not for ${opts.schedule}`, 'outer gas limit (CLI: --outer-gas N)');
  const data = handleOpsData(f, opts.beneficiary ?? ZERO_ADDRESS);
  const intrinsic = 21_000n + calldataGas(data);
  const floor = 21_000n + 10n * tokens(data);
  const inner = ((f.verificationGasLimit + f.callGasLimit + 10_000n) * 64n + 62n) / 63n;
  const total = (intrinsic + inner + ENTRYPOINT_FIXED_OVERHEAD) * 105n / 100n;
  const limit = total > floor ? total : floor;
  return { gasLimit: limit, breakdown: { intrinsic, floor, inner, entryPointOverhead: ENTRYPOINT_FIXED_OVERHEAD, margin5Percent: total - (intrinsic + inner + ENTRYPOINT_FIXED_OVERHEAD) } };
}
export function verificationGas(p: { implementation?: Implementation; schedule: GasSchedule; counterfactual?: boolean; bundlerEstimate?: bigint }): bigint {
  return effectiveVerificationGasLimit({ implementation: p.implementation ?? IMPL_MINIMAL, schedule: p.schedule, counterfactual: p.counterfactual ?? false, estimate: p.bundlerEstimate });
}
export { ACCOUNT_STORAGE_LOCATION, decodeAddKeys, decodeRetireKeys };
