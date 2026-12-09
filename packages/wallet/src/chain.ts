// Authoritative chain reads used by preparation, signing and monitoring. Only reads; nothing here sends a signature anywhere.
import { concat, pad, keccak256, parseAbi, encodeFunctionData } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { ENTRYPOINT_V09, type KeyState } from '@bunker/core';

export type Client = PublicClient;
/** ERC-7201 namespaced storage root of the account (docs/STORAGE_LAYOUT.md): `keys` is the mapping at slot 0 of the struct. */
export const ACCOUNT_STORAGE_LOCATION: Hex = '0x0f2bcd2587afdbd855ad533b9b25471ecbec1fcf7a330f019d0cc94645445f00';
export const keysSlot = (addr: Address): Hex => keccak256(concat([pad(addr, { size: 32 }), ACCOUNT_STORAGE_LOCATION]));

export const accountAbi = parseAbi(['function keys(address) view returns (uint8)', 'function signed(bytes32) view returns (bool)']);
export const entryPointAbi = parseAbi([
  'function getNonce(address sender, uint192 key) view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function depositTo(address account) payable',
  'function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops, address beneficiary)',
  'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)',
  'event UserOperationRevertReason(bytes32 indexed userOpHash, address indexed sender, uint256 nonce, bytes revertReason)',
]);
export const factoryAbi = parseAbi(['function createAccount(address[] initialKeys, bytes32 salt) returns (address)', 'function getAddress(address[] initialKeys, bytes32 salt) view returns (address)']);
export const accountEventsAbi = parseAbi(['event KeyAuthorized(address indexed signer)', 'event KeyRetired(address indexed signer)']);

export type BlockTag = 'latest' | 'safe' | 'finalized';
export type BlockRef = BlockTag | bigint;
const ref = (t: BlockRef) => (typeof t === 'bigint' ? { blockNumber: t } : { blockTag: t });

/** `keys(address)` at a block tag. Throws if the account has no code or the call fails: the caller must never read a failure as state 0. */
export async function readKeyState(client: Client, account: Address, key: Address, tag: BlockRef = 'latest'): Promise<KeyState> {
  const code = await client.getCode({ address: account, ...ref(tag) });
  if (!code || code === '0x') throw new Error(`no account code at ${account} (${String(tag)})`);
  const v = await client.readContract({ address: account, abi: accountAbi, functionName: 'keys', args: [key], ...ref(tag) });
  if (v !== 0 && v !== 1 && v !== 2) throw new Error(`keys(${key}) returned ${v}`);
  return v;
}
export async function readKeyStates(client: Client, account: Address, keys: readonly Address[], tag: BlockRef = 'latest'): Promise<Record<string, KeyState>> {
  const out: Record<string, KeyState> = {};
  for (const k of new Set(keys.map((x) => x.toLowerCase() as Address))) out[k] = await readKeyState(client, account, k, tag);
  return out;
}
export async function readNonce(client: Client, account: Address, lane = 0n, entryPoint: Address = ENTRYPOINT_V09, tag: BlockRef = 'latest'): Promise<bigint> {
  return client.readContract({ address: entryPoint, abi: entryPointAbi, functionName: 'getNonce', args: [account, lane], ...ref(tag) });
}
/** deposit in the EntryPoint + native balance of the account: what can pay the prefund */
export async function readFunding(client: Client, account: Address, entryPoint: Address = ENTRYPOINT_V09): Promise<{ deposit: bigint; balance: bigint }> {
  const [deposit, balance] = await Promise.all([client.readContract({ address: entryPoint, abi: entryPointAbi, functionName: 'balanceOf', args: [account] }), client.getBalance({ address: account })]);
  return { deposit, balance };
}
export const encodeHandleOps = (ops: Parameters<typeof encodeFunctionData<typeof entryPointAbi, 'handleOps'>>[0]['args'][0], beneficiary: Address): Hex =>
  encodeFunctionData({ abi: entryPointAbi, functionName: 'handleOps', args: [ops, beneficiary] });
