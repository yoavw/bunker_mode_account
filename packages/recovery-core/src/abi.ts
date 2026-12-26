// Selectors, ABIs, encoders and strict decoders for the Bunker Mode account, its factory, the ERC-1967 Upgraded event and the EntryPoint v0.9 functions the
// recovery application needs. Encoders for plans exist for R2; nothing in this package signs or sends them.
import { decodeAbiParameters, encodeFunctionData, getAddress, hexToBigInt, parseAbi, size, slice, toEventSelector, toFunctionSelector } from 'viem';
import type { Address, Hex } from 'viem';
import { isHexBytes, ZERO_ADDRESS } from './hex.ts';

export interface Call { target: Address; value: bigint; data: Hex }
const CALLS_COMPONENTS = [{ name: 'target', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }] as const;

export const accountAbi = parseAbi([
  'function rotateAndExecute(address next, (address target, uint256 value, bytes data)[] calls)',
  'function retireKeys(address[] signers)', 'function addKeys(address[] signers)',
  'function keys(address key) view returns (uint8)', 'function signed(bytes32 hash) view returns (bool)', 'function entryPoint() view returns (address)',
  'event KeyAuthorized(address indexed key)', 'event KeyRetired(address indexed key)', 'event HashSigned(bytes32 indexed hash)',
]);
export const factoryAbi = parseAbi([
  'function getAddress(address[] initialKeys, bytes32 salt) view returns (address)', 'function createAccount(address[] initialKeys, bytes32 salt) returns (address)',
  'function ACCOUNT_IMPLEMENTATION() view returns (address)', 'event AccountCreated(address indexed account, address indexed implementation)',
]);
export const erc1967Abi = parseAbi(['event Upgraded(address indexed implementation)']);
export const entryPointAbi = parseAbi([
  'function getNonce(address sender, uint192 key) view returns (uint256)', 'function balanceOf(address account) view returns (uint256)', 'function depositTo(address account) payable',
  'function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops, address beneficiary)',
]);

export const SELECTORS = {
  rotateAndExecute: toFunctionSelector('rotateAndExecute(address,(address,uint256,bytes)[])'), retireKeys: toFunctionSelector('retireKeys(address[])'), addKeys: toFunctionSelector('addKeys(address[])'),
  keys: toFunctionSelector('keys(address)'), accountImplementation: toFunctionSelector('ACCOUNT_IMPLEMENTATION()'), factoryGetAddress: toFunctionSelector('getAddress(address[],bytes32)'),
  createAccount: toFunctionSelector('createAccount(address[],bytes32)'), getNonce: toFunctionSelector('getNonce(address,uint192)'), balanceOf: toFunctionSelector('balanceOf(address)'),
  depositTo: toFunctionSelector('depositTo(address)'), upgradeToAndCall: toFunctionSelector('upgradeToAndCall(address,bytes)'), addSignedHash: toFunctionSelector('addSignedHash(bytes32)'),
} as const;
export const TOPICS = {
  KeyAuthorized: toEventSelector('KeyAuthorized(address)'), KeyRetired: toEventSelector('KeyRetired(address)'), HashSigned: toEventSelector('HashSigned(bytes32)'),
  AccountCreated: toEventSelector('AccountCreated(address,address)'), Upgraded: toEventSelector('Upgraded(address)'),
} as const;

// ---- encoders ---------------------------------------------------------------------------------------------------------------------
export function encodeRotateAndExecute(next: Address, calls: readonly Call[]): Hex {
  if (next.toLowerCase() === ZERO_ADDRESS) throw new Error('invalid rotation: next is the zero address');
  return encodeFunctionData({ abi: accountAbi, functionName: 'rotateAndExecute', args: [next, calls.map((c) => ({ ...c }))] });
}
export const encodeRetireKeys = (signers: readonly Address[]): Hex => encodeFunctionData({ abi: accountAbi, functionName: 'retireKeys', args: [[...signers]] });
export const encodeAddKeys = (signers: readonly Address[]): Hex => encodeFunctionData({ abi: accountAbi, functionName: 'addKeys', args: [[...signers]] });
/** as a call of the account to itself, for use inside the `calls` of rotateAndExecute */
export const retireKeysCall = (account: Address, signers: readonly Address[]): Call => ({ target: account, value: 0n, data: encodeRetireKeys(signers) });
export const addKeysCall = (account: Address, signers: readonly Address[]): Call => ({ target: account, value: 0n, data: encodeAddKeys(signers) });
export const encodeKeys = (key: Address): Hex => encodeFunctionData({ abi: accountAbi, functionName: 'keys', args: [key] });
export const encodeFactoryGetAddress = (initialKeys: readonly Address[], salt: Hex): Hex => encodeFunctionData({ abi: factoryAbi, functionName: 'getAddress', args: [[...initialKeys], salt] });
export const encodeCreateAccount = (initialKeys: readonly Address[], salt: Hex): Hex => encodeFunctionData({ abi: factoryAbi, functionName: 'createAccount', args: [[...initialKeys], salt] });
export const encodeAccountImplementation = (): Hex => SELECTORS.accountImplementation;
export const encodeGetNonce = (sender: Address, key = 0n): Hex => encodeFunctionData({ abi: entryPointAbi, functionName: 'getNonce', args: [sender, key] });
export const encodeBalanceOf = (account: Address): Hex => encodeFunctionData({ abi: entryPointAbi, functionName: 'balanceOf', args: [account] });
export const encodeDepositTo = (account: Address): Hex => encodeFunctionData({ abi: entryPointAbi, functionName: 'depositTo', args: [account] });
export type HandleOpsOp = { sender: Address; nonce: bigint; initCode: Hex; callData: Hex; accountGasLimits: Hex; preVerificationGas: bigint; gasFees: Hex; paymasterAndData: Hex; signature: Hex };
export const encodeHandleOps = (ops: readonly HandleOpsOp[], beneficiary: Address): Hex => encodeFunctionData({ abi: entryPointAbi, functionName: 'handleOps', args: [[...ops], beneficiary] });

// ---- strict decoders (never throw on untrusted input) --------------------------------------------------------------------------------
export type RotationDecodeError = 'not-hex' | 'too-short' | 'wrong-selector' | 'dirty-address-word' | 'zero-next' | 'calls-malformed';
/** Mirror of the account's structure rule for `_replacementOf` (selector, length >= 68, clean address word) plus `next != 0`. `calls` is null when the tail is malformed. */
export function decodeRotateAndExecute(callData: unknown, opts: { strictCalls?: boolean } = {}): { ok: true; value: { next: Address; calls: Call[] | null } } | { ok: false; error: RotationDecodeError } {
  if (!isHexBytes(callData)) return { ok: false, error: 'not-hex' };
  if (size(callData) < 4 + 0x40) return { ok: false, error: 'too-short' };
  if (slice(callData, 0, 4).toLowerCase() !== SELECTORS.rotateAndExecute) return { ok: false, error: 'wrong-selector' };
  const w = slice(callData, 4, 36);
  if (hexToBigInt(w) >> 160n !== 0n) return { ok: false, error: 'dirty-address-word' };
  const next = getAddress(slice(w, 12, 32));
  if (next.toLowerCase() === ZERO_ADDRESS) return { ok: false, error: 'zero-next' };
  let calls: Call[] | null = null;
  try {
    const [, c] = decodeAbiParameters([{ type: 'address' }, { type: 'tuple[]', components: CALLS_COMPONENTS }], `0x${callData.slice(10)}` as Hex);
    calls = (c as readonly Call[]).map((x) => ({ target: x.target, value: x.value, data: x.data }));
  } catch { calls = null; }
  if (calls === null && opts.strictCalls) return { ok: false, error: 'calls-malformed' };
  return { ok: true, value: { next, calls } };
}
function decodeAddressList(data: unknown, selector: Hex): Address[] | null {
  try {
    if (!isHexBytes(data) || size(data) < 4 || slice(data, 0, 4).toLowerCase() !== selector) return null;
    return [...(decodeAbiParameters([{ type: 'address[]' }], `0x${data.slice(10)}` as Hex)[0] as readonly Address[])];
  } catch { return null; }
}
export const decodeRetireKeys = (data: unknown): Address[] | null => decodeAddressList(data, SELECTORS.retireKeys);
export const decodeAddKeys = (data: unknown): Address[] | null => decodeAddressList(data, SELECTORS.addKeys);
/** `keys(address)` return data: one 32-byte word with value 0, 1 or 2; anything else is refused (null). */
export function decodeKeyState(ret: unknown): 0 | 1 | 2 | null {
  if (!isHexBytes(ret) || size(ret) !== 32) return null;
  const v = hexToBigInt(ret);
  return v === 0n || v === 1n || v === 2n ? (Number(v) as 0 | 1 | 2) : null;
}
export function decodeAddressWord(ret: unknown): Address | null {
  if (!isHexBytes(ret) || size(ret) !== 32 || hexToBigInt(ret) >> 160n !== 0n) return null;
  return getAddress(slice(ret, 12, 32));
}
export function decodeUint256(ret: unknown): bigint | null { return isHexBytes(ret) && size(ret) === 32 ? hexToBigInt(ret) : null; }

/** key of a KeyAuthorized/KeyRetired log (the account's events), strictly: exactly 2 topics and empty data. */
export function decodeKeyEvent(log: { topics: readonly Hex[]; data: Hex }): { kind: 'authorized' | 'retired'; key: Address } | null {
  if (log.topics.length !== 2 || log.data !== '0x') return null;
  const t0 = log.topics[0]!.toLowerCase();
  const kind = t0 === TOPICS.KeyAuthorized ? 'authorized' : t0 === TOPICS.KeyRetired ? 'retired' : null;
  const key = decodeAddressWord(log.topics[1]);
  return kind && key ? { kind, key } : null;
}
export function decodeUpgradedEvent(log: { topics: readonly Hex[]; data: Hex }): Address | null {
  if (log.topics.length !== 2 || log.data !== '0x' || log.topics[0]!.toLowerCase() !== TOPICS.Upgraded) return null;
  return decodeAddressWord(log.topics[1]);
}
export function decodeAccountCreated(log: { topics: readonly Hex[]; data: Hex }): { account: Address; implementation: Address } | null {
  if (log.topics.length !== 3 || log.data !== '0x' || log.topics[0]!.toLowerCase() !== TOPICS.AccountCreated) return null;
  const account = decodeAddressWord(log.topics[1]), implementation = decodeAddressWord(log.topics[2]);
  return account && implementation ? { account, implementation } : null;
}
export const addressTopic = (a: Address): Hex => (`0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`) as Hex;
