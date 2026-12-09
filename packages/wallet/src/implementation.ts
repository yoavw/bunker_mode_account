// Which code interprets `keys()`? State 2 only means "permanently retired" under the Bunker Mode authorization rules. An account (an ERC-1967 proxy)
// can be upgraded by an authenticated execution; under an arbitrary implementation `keys(address)` (if it exists at all) may mean anything.
// So every key-state conclusion is made together with the implementation identity, read at the SAME block, and only against an explicit policy of
// known bunker implementations (addresses and/or runtime code hashes; both supported implementations can be listed). No extra on-chain accessor
// or state is needed: the ERC-1967 implementation slot is standard storage.
import { keccak256 } from 'viem';
import type { Address, Hex } from 'viem';
import { accountAbi, type BlockRef, type Client } from './chain.ts';
import type { KeyState } from '@bunker/core';

/** bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1) */
export const ERC1967_IMPLEMENTATION_SLOT: Hex = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
export interface ImplementationPolicy { addresses?: readonly Address[]; codeHashes?: readonly Hex[] }
export interface ImplementationInfo { address: Address | null; codeHash: Hex | null; recognized: boolean; reason?: string }
const ref = (t: BlockRef) => (typeof t === 'bigint' ? { blockNumber: t } : { blockTag: t });
const lc = (s: string) => s.toLowerCase();

export function isPolicyEmpty(p: ImplementationPolicy): boolean { return !(p.addresses?.length || p.codeHashes?.length); }

export async function readImplementation(client: Client, account: Address, policy: ImplementationPolicy, at: BlockRef = 'latest'): Promise<ImplementationInfo> {
  if (isPolicyEmpty(policy)) throw new Error('no known bunker implementation is configured: refusing to interpret key states without one');
  const raw = await client.getStorageAt({ address: account, slot: ERC1967_IMPLEMENTATION_SLOT, ...ref(at) });
  if (!raw || /^0x0*$/.test(raw)) return { address: null, codeHash: null, recognized: false, reason: 'the ERC-1967 implementation slot is empty (not a proxy)' };
  const address = (`0x${raw.slice(-40)}`) as Address;
  const code = await client.getCode({ address, ...ref(at) });
  const codeHash = code && code !== '0x' ? keccak256(code) : null;
  const byAddress = policy.addresses?.some((a) => lc(a) === lc(address)) ?? false;
  const byHash = codeHash !== null && (policy.codeHashes?.some((h) => lc(h) === lc(codeHash)) ?? false);
  return byAddress || byHash ? { address, codeHash, recognized: true } : { address, codeHash, recognized: false, reason: `implementation ${address} is not a known bunker implementation (the account may have been migrated; its authorization rules are not understood here)` };
}

export interface CheckedKeyState { state: KeyState | null; implementation: ImplementationInfo }
/** keys() and the implementation identity read at ONE block (`at` is pinned to a number when a tag is given). null state = implementation not recognized: no conclusion. */
export async function readKeyStateChecked(client: Client, account: Address, key: Address, policy: ImplementationPolicy, at: BlockRef = 'latest'): Promise<CheckedKeyState> {
  const block: bigint = typeof at === 'bigint' ? at : (await client.getBlock({ blockTag: at })).number!;
  const implementation = await readImplementation(client, account, policy, block);
  if (!implementation.recognized) return { state: null, implementation };
  const v = await client.readContract({ address: account, abi: accountAbi, functionName: 'keys', args: [key], blockNumber: block });
  if (v !== 0 && v !== 1 && v !== 2) throw new Error(`keys(${key}) returned ${v}`);
  return { state: v, implementation };
}
