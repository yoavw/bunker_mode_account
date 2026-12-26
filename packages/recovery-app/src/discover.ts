// Step 4: discovery wrapper. Labels (derivation paths, descriptor/list records) only widen what is examined; they never prove anything.
import { discoverAuthorities, expectedListAuthorities } from '@bunker/recovery-core';
import type { DiscoveryResult, DescriptorAuthority } from '@bunker/recovery-core';
import type { Address } from 'viem';
import type { AppState, VerifiedAccount } from './state.ts';

export interface DiscoverParams { fromBlock?: bigint; chunk?: bigint; maxRequests?: number }

/** every address the user gave us a reason to look at, with where it came from */
export function collectHints(s: Pick<AppState, 'descriptor' | 'expectedList' | 'access'>): { address: Address; source: string }[] {
  const out = new Map<string, { address: Address; source: string }>();
  const add = (a: Address, source: string) => { if (!out.has(a.toLowerCase())) out.set(a.toLowerCase(), { address: a, source }); };
  for (const a of s.descriptor?.descriptor.authorities ?? []) add(a.address, 'descriptor file');
  for (const a of s.expectedList ? expectedListAuthorities(s.expectedList) : []) add(a.address, 'expected-address list');
  for (const r of s.access) for (const e of r.entries) add(e.address, r.label);
  return [...out.values()];
}
/** the block the user fixed in step 1 (a typed block number), or a tag; the default is a FRESH latest block every time (R4b: a pinned block must never be carried across user-interaction stages) */
const pinOf = (v: VerifiedAccount): bigint | 'latest' | 'safe' | 'finalized' => (v.pin.requested.startsWith('block ') ? v.pin.number : (v.pin.requested as 'latest' | 'safe' | 'finalized'));
/** `resume`: an earlier discovery of this account: the scan continues incrementally from its block and the states are read at a fresh block, so nothing the user entered is repeated */
export async function runDiscovery(v: VerifiedAccount, s: AppState, p: DiscoverParams, resume?: DiscoveryResult): Promise<DiscoveryResult> {
  const fromBlock = p.fromBlock ?? v.fromBlock;
  return discoverAuthorities(v.reader, {
    account: v.account, ...(v.factory ? { factory: v.factory } : {}), ...(fromBlock !== undefined ? { fromBlock } : {}), pin: pinOf(v), ...(resume ? { resume } : {}),
    classify: { imported: s.importedTrust }, hints: collectHints(s),
    chunk: { ...(p.chunk !== undefined ? { initial: p.chunk } : {}), ...(p.maxRequests !== undefined ? { maxRequests: p.maxRequests } : {}) },
  });
}

export interface Labels { paths: string[]; claimed: string[]; accessLabels: string[] }
/** names for an address: paths the user's own devices derived (reliable), and paths/labels CLAIMED by files (unverified) */
export function labelsFor(address: Address, s: Pick<AppState, 'descriptor' | 'expectedList' | 'access'>): Labels {
  const k = address.toLowerCase(); const paths = new Set<string>(); const claimed = new Set<string>(); const accessLabels = new Set<string>();
  for (const r of s.access) for (const e of r.entries) if (e.address.toLowerCase() === k) { if (e.path) paths.add(e.path); accessLabels.add(r.label); }
  const claim = (a: DescriptorAuthority) => { if (a.address.toLowerCase() !== k) return; claimed.add(a.kind === 'derived' ? `${a.role}: ${a.path}` : `external${a.label ? `: ${a.label}` : ''}`); };
  for (const a of s.descriptor?.descriptor.authorities ?? []) claim(a);
  for (const a of s.expectedList ? expectedListAuthorities(s.expectedList) : []) claim(a);
  return { paths: [...paths], claimed: [...claimed], accessLabels: [...accessLabels] };
}
