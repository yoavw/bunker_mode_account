// Key discovery for one (family, chain, index): bounded, resumable, authoritative. `keys(address)` is the authority; events only help to find
// addresses the window would miss (e.g. added by addKeys from elsewhere) and are never trusted for state.
// Absence of history is NEVER evidence that a key has not signed (docs/OFFCHAIN_ARCHITECTURE.md §8).
import type { Address } from 'viem';
import { Role, type BunkerKeyId, type KeyState } from '@bunker/core';
import { accountEventsAbi, readKeyState, type Client } from './chain.ts';
import type { Ledger } from './exposure.ts';

export interface DerivedKey { id: BunkerKeyId; address: Address; state: KeyState | 'unknown' }
export interface Discovery {
  keys: DerivedKey[];
  /** active on-chain, not derivable in the window (foreign, or beyond it): reported, never assumed usable */
  foreignActive: Address[];
  /** highest key index examined per role */
  highestExamined: Record<number, number>;
}
export interface DiscoveryInput {
  client: Client; account: Address; chainId: number; family: number; index: number;
  /** derive the address of a key id (device, or cached); may be slow and interactive on hardware. null = not derivable here (skipped) */
  deriveAddress: (id: BunkerKeyId) => Promise<Address | null>;
  /**
   * Sliding, bounded scan per role: key indices 0, 1, 2, … until `gap` consecutive untouched (state 0) indices follow the last one that is not
   * (rotation moves the active key to ever higher indices, so a fixed window would lose it). Default gap 2, hard cap `maxKeys` (default 64).
   */
  gap?: number;
  maxKeys?: number;
  /** key indices already known to the caller (journal, address cache, indices used by addKeys): always checked, even beyond the contiguous scan */
  knownKeyIndices?: (role: number) => readonly number[];
  roles?: readonly number[];
  /**
   * What to do after the last index the caller already knows. 'always' (default): keep probing until `gap` untouched indices follow, so keys introduced elsewhere
   * or by another installation are found. 'if-no-active': stop there once an ACTIVE key of the role was found among the known indices (an ordinary operation needs
   * that key and the next replacement index, not an exploration: on a hardware signer every probe of an unknown path is a device derivation). A role with no known
   * active key is still explored in full.
   */
  probeBeyondKnown?: 'always' | 'if-no-active';
  /** also scan KeyAuthorized/KeyRetired events from this block to find other addresses */
  eventsFromBlock?: bigint;
}
export async function discoverKeys(i: DiscoveryInput): Promise<Discovery> {
  const gap = i.gap ?? 2; const cap = i.maxKeys ?? 64;
  const keys: DerivedKey[] = [];
  for (const role of i.roles ?? [Role.rotating, Role.emergency]) {
    const extra = new Set(i.knownKeyIndices?.(role) ?? []);
    let untouched = 0;
    const maxKnown = extra.size > 0 ? Math.max(...extra) : -1;
    const activeKnown = () => keys.some((k) => k.id.role === role && k.state === 1);
    for (let key = 0; key < cap && (key <= maxKnown || (untouched < gap && !(i.probeBeyondKnown === 'if-no-active' && maxKnown >= 0 && activeKnown()))); key++) {
      const id: BunkerKeyId = { family: i.family, chainId: i.chainId, index: i.index, role: role as 0 | 1, key };
      const address = await i.deriveAddress(id);
      if (!address) { untouched = 0; continue; } // not derivable here: cannot tell, keep scanning
      let state: DerivedKey['state'];
      try { state = await readKeyState(i.client, i.account, address); } catch { state = 'unknown'; }
      keys.push({ id, address, state });
      untouched = state === 0 && !extra.has(key) ? untouched + 1 : 0;
    }
  }
  const known = new Set(keys.map((k) => k.address.toLowerCase()));
  const foreignActive: Address[] = [];
  if (i.eventsFromBlock !== undefined) {
    const logs = await i.client.getLogs({ address: i.account, event: accountEventsAbi[0], fromBlock: i.eventsFromBlock, toBlock: 'latest' });
    for (const l of logs) {
      const a = (l.args as { signer?: Address }).signer;
      if (!a || known.has(a.toLowerCase())) continue;
      known.add(a.toLowerCase());
      if ((await readKeyState(i.client, i.account, a)) === 1) foreignActive.push(a);
    }
  }
  const highestExamined: Record<number, number> = {};
  for (const k of keys) highestExamined[k.id.role] = Math.max(highestExamined[k.id.role] ?? -1, k.id.key);
  return { keys, foreignActive, highestExamined };
}

/**
 * Choose a replacement key index for a role. Conservative: strictly ABOVE every index that is not provably untouched (on-chain state ≠ 0, journal
 * exposure record, reservation) plus `gap` (default 1, never 0 without a journal). State 0 alone is NOT treated as "never signed": a future key
 * may have signed an operation that was never included. Without the journal, increase `gap` and prefer a fresh `index`.
 */
export function nextKeyIndex(d: Discovery, role: number, ledger: Ledger | null, gap = ledger ? 0 : 1): number {
  let top = -1;
  for (const k of d.keys) {
    if (k.id.role !== role) continue;
    const touched = k.state !== 0 || (ledger?.keys.has(k.address.toLowerCase()) ?? false) || (ledger?.reservations.has(k.address.toLowerCase()) ?? false);
    if (touched) top = Math.max(top, k.id.key);
  }
  return top + 1 + gap;
}
