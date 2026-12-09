// Execution calldata of the Bunker Mode ERC-4337 account:
//   rotateAndExecute(address next, (address target, uint256 value, bytes data)[] calls)
// `next` is consumed by VALIDATION (SimpleBunkerModeAccount reads the first argument of this very calldata) and is covered by the standard
// userOpHash through callData. Additional key retirement and authorisation are NOT validation parameters: they are ordinary self-calls `retireKeys(address[])` /
// `addKeys(address[])` placed in `calls` (see encodeRetireKeysCall, encodeAddKeysCall). The strict decoder below mirrors the on-chain structure rule and never throws on untrusted input.
import { decodeAbiParameters, encodeFunctionData, getAddress, hexToBigInt, isHex, keccak256, size, slice, stringToHex } from 'viem';
import type { Address, Hex } from 'viem';

export const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';
export interface Call { target: Address; value: bigint; data: Hex }
export const ROTATE_AND_EXECUTE_SIGNATURE = 'rotateAndExecute(address,(address,uint256,bytes)[])';
export const ROTATE_AND_EXECUTE_SELECTOR: Hex = slice(keccak256(stringToHex(ROTATE_AND_EXECUTE_SIGNATURE)), 0, 4);
export const RETIRE_KEYS_SIGNATURE = 'retireKeys(address[])';
export const RETIRE_KEYS_SELECTOR: Hex = slice(keccak256(stringToHex(RETIRE_KEYS_SIGNATURE)), 0, 4);
const CALLS = { name: 'calls', type: 'tuple[]', components: [{ name: 'target', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }] } as const;
const ABI = [{ type: 'function', name: 'rotateAndExecute', stateMutability: 'nonpayable', outputs: [], inputs: [{ name: 'next', type: 'address' }, CALLS] }] as const;
export const ADD_KEYS_SIGNATURE = 'addKeys(address[])';
export const ADD_KEYS_SELECTOR: Hex = slice(keccak256(stringToHex(ADD_KEYS_SIGNATURE)), 0, 4);
const ADD_ABI = [{ type: 'function', name: 'addKeys', stateMutability: 'nonpayable', outputs: [], inputs: [{ name: 'signers', type: 'address[]' }] }] as const;
const RETIRE_ABI = [{ type: 'function', name: 'retireKeys', stateMutability: 'nonpayable', outputs: [], inputs: [{ name: 'signers', type: 'address[]' }] }] as const;

/** Throws on invalid arguments (the caller is the wallet, not an attacker). */
export function encodeRotateAndExecute(next: Address, calls: readonly Call[]): Hex {
  if (next.toLowerCase() === ZERO_ADDRESS) throw new Error('invalid rotation: next is the zero address');
  return encodeFunctionData({ abi: ABI, functionName: 'rotateAndExecute', args: [next, calls.map((c) => ({ ...c }))] });
}

/** `retireKeys(signers)` as a call of the account to itself, for use inside `calls`. State 0/1/2 -> 2, idempotent; execution-time, undone if the execution reverts. */
export function encodeRetireKeysCall(account: Address, signers: readonly Address[]): Call {
  return { target: account, value: 0n, data: encodeFunctionData({ abi: RETIRE_ABI, functionName: 'retireKeys', args: [[...signers]] }) };
}

/** `addKeys(signers)` as a call of the account to itself, for use inside `calls`. 0 -> 1 only; reverts (undoing the execution) on state 1/2 or the zero address. */
export function encodeAddKeysCall(account: Address, signers: readonly Address[]): Call {
  return { target: account, value: 0n, data: encodeFunctionData({ abi: ADD_ABI, functionName: 'addKeys', args: [[...signers]] }) };
}

/** Recognises `addKeys(address[])` calldata. null if it is not one. */
export function decodeAddKeys(data: Hex): Address[] | null {
  try {
    if (!isHex(data) || size(data) < 4 || slice(data, 0, 4) !== ADD_KEYS_SELECTOR) return null;
    const [s] = decodeAbiParameters(ADD_ABI[0].inputs, `0x${data.slice(10)}` as Hex);
    return [...s];
  } catch { return null; }
}

export type RotationDecodeError = 'not-hex' | 'too-short' | 'wrong-selector' | 'dirty-address-word' | 'zero-next' | 'calls-malformed';
export interface DecodedRotation { next: Address; calls: Call[] | null }

/** Mirror of the on-chain `_replacementOf` (structure: selector, length, clean address word) plus the stateless `next != 0` rule. `calls` is decoded for
 *  display and is null when the tail is malformed (on-chain that only makes the EXECUTION revert after the rotation; `strictCalls` makes it an error here). */
export function decodeRotateAndExecute(callData: Hex, opts: { strictCalls?: boolean } = {}): { ok: true; value: DecodedRotation } | { ok: false; error: RotationDecodeError } {
  if (!isHex(callData)) return { ok: false, error: 'not-hex' };
  if (size(callData) < 4 + 0x40) return { ok: false, error: 'too-short' };
  if (slice(callData, 0, 4) !== ROTATE_AND_EXECUTE_SELECTOR) return { ok: false, error: 'wrong-selector' };
  const w = slice(callData, 4, 36);
  if (hexToBigInt(w) >> 160n !== 0n) return { ok: false, error: 'dirty-address-word' };
  const next = getAddress(slice(w, 12, 32));
  if (next.toLowerCase() === ZERO_ADDRESS) return { ok: false, error: 'zero-next' };
  let calls: Call[] | null = null;
  try {
    const [, c] = decodeAbiParameters(ABI[0].inputs, `0x${callData.slice(10)}` as Hex);
    calls = c.map((x) => ({ target: x.target, value: x.value, data: x.data }));
  } catch { calls = null; }
  if (calls === null && opts.strictCalls) return { ok: false, error: 'calls-malformed' };
  return { ok: true, value: { next, calls } };
}

/** Recognises `retireKeys(address[])` calldata (for display and for the recovery tool's verification step). null if it is not one. */
export function decodeRetireKeys(data: Hex): Address[] | null {
  try {
    if (!isHex(data) || size(data) < 4 || slice(data, 0, 4) !== RETIRE_KEYS_SELECTOR) return null;
    const [s] = decodeAbiParameters(RETIRE_ABI[0].inputs, `0x${data.slice(10)}` as Hex);
    return [...s];
  } catch { return null; }
}
