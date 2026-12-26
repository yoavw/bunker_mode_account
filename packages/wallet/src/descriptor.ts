// The PUBLIC recovery descriptor `bunker-recovery-descriptor/1` (docs/recovery/FORMATS.md §2, binding). Public information only: no private key, mnemonic, xpub, chain code, signature or keystore ever enters it.
// Every field is an untrusted CLAIM to be verified on chain by whoever imports it. The builder enforces the format's limits on what it writes (the independent strict validator lives in
// tests/recovery-portability and does not share this code). `derived` authority records carry a path; `external` ones carry NO derivation metadata.
import { getAddress, isAddress, type Address, type Hex } from 'viem';
import { decodeAddKeys, Role } from '@bunker/core';
import { pathToId } from './addressbook.ts';
import type { Ledger } from './exposure.ts';

export const DESCRIPTOR_FORMAT = 'bunker-recovery-descriptor/1';
export const DESCRIPTOR_LIMITS = { maxBytes: 256 * 1024, maxAuthorities: 256, maxInitialKeys: 32, maxString: 1024, maxExtensionsBytes: 16 * 1024 } as const;
export type DescriptorAuthority = { address: Address; kind: 'derived'; role: 'emergency' | 'rotating'; path: string } | { address: Address; kind: 'external'; label?: string };
export interface DescriptorInput {
  origin: { tool: string; version: string; note?: string };
  createdAt?: Date;
  chainId: number; genesisHash?: Hex; entryPoint?: Address; factory?: Address; account: Address;
  implementation?: { address?: Address; codeHash?: Hex };
  counterfactual?: { salt: Hex; initialKeys: readonly Address[] };
  derivation?: { family: number; index: number };
  authorities?: readonly DescriptorAuthority[];
  hints?: { highWater?: { rotating?: number; emergency?: number }; observedAtBlock?: number; complete?: boolean };
}
const hexN = (x: string, bytes: number, what: string): Hex => { if (!new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`).test(x)) throw new Error(`descriptor: ${what} must be ${bytes} bytes of hex`); return x as Hex; };
const addr = (x: string, what: string): Address => { if (!isAddress(x, { strict: false })) throw new Error(`descriptor: ${what} is not an address`); return getAddress(x.toLowerCase()); };
const str = (x: string, what: string, max: number = DESCRIPTOR_LIMITS.maxString): string => { if (x.length > max) throw new Error(`descriptor: ${what} is longer than ${max}`); return x; };

/** Build the descriptor object. Throws if anything violates the format's limits. */
export function buildDescriptor(i: DescriptorInput): Record<string, unknown> {
  if (!Number.isSafeInteger(i.chainId) || i.chainId < 1) throw new Error('descriptor: chain id');
  const d: Record<string, unknown> = { format: DESCRIPTOR_FORMAT };
  if (i.createdAt) d.createdAt = i.createdAt.toISOString();
  d.origin = { tool: str(i.origin.tool, 'origin.tool', 64), version: str(i.origin.version, 'origin.version', 32), ...(i.origin.note ? { note: str(i.origin.note, 'origin.note', 256) } : {}) };
  d.chain = { chainId: i.chainId, ...(i.genesisHash ? { genesisHash: hexN(i.genesisHash, 32, 'genesisHash') } : {}) };
  if (i.entryPoint) d.entryPoint = addr(i.entryPoint, 'entryPoint');
  if (i.factory) d.factory = addr(i.factory, 'factory');
  d.account = addr(i.account, 'account');
  if (i.implementation && (i.implementation.address || i.implementation.codeHash)) d.implementation = { ...(i.implementation.address ? { address: addr(i.implementation.address, 'implementation.address') } : {}), ...(i.implementation.codeHash ? { codeHash: hexN(i.implementation.codeHash, 32, 'implementation.codeHash') } : {}) };
  if (i.counterfactual) {
    if (i.counterfactual.initialKeys.length > DESCRIPTOR_LIMITS.maxInitialKeys) throw new Error('descriptor: too many initial keys');
    d.counterfactual = { salt: hexN(i.counterfactual.salt, 32, 'salt'), initialKeys: i.counterfactual.initialKeys.map((k) => addr(k, 'initial key')) };
  }
  if (i.derivation) d.derivation = { spec: 2, family: i.derivation.family, index: i.derivation.index };
  if (i.authorities?.length) {
    if (i.authorities.length > DESCRIPTOR_LIMITS.maxAuthorities) throw new Error('descriptor: too many authorities');
    const seen = new Set<string>();
    d.authorities = i.authorities.map((a) => {
      const address = addr(a.address, 'authority'); if (seen.has(address)) throw new Error(`descriptor: duplicate authority ${address}`); seen.add(address);
      if (a.kind === 'derived') { if (!/^m\/44'\/60'\/\d+'\/9999'\/\d+'\/\d+'\/\d+'\/\d+'$/.test(a.path)) throw new Error('descriptor: derived authority path'); return { address, kind: 'derived', role: a.role, path: a.path }; }
      return { address, kind: 'external', ...(a.label ? { label: str(a.label, 'authority label', 64) } : {}) };
    });
  }
  if (i.hints) d.hints = { ...(i.hints.highWater ? { highWater: { ...i.hints.highWater } } : {}), ...(i.hints.observedAtBlock !== undefined ? { observedAtBlock: i.hints.observedAtBlock } : {}), complete: i.hints.complete ?? false };
  d.extensions = {};
  const json = JSON.stringify(d); if (new TextEncoder().encode(json).length > DESCRIPTOR_LIMITS.maxBytes) throw new Error('descriptor: too large');
  return d;
}
export const descriptorJson = (i: DescriptorInput): string => JSON.stringify(buildDescriptor(i), null, 2);

/**
 * The authorities this wallet KNOWS about, as descriptor records: derived keys (with their path) that are initial keys, appear in the journal (signer, replacement, reservation, addKeys target) or are
 * known active/retired on chain (`states`), plus every registered external authority / recovery key (NO derivation metadata). A derived address that was merely PREPARED or derived once is not listed.
 * `states` (lower-case address → 0|1|2) is optional: with it, state-0 addresses are dropped. High-water marks are hints derived from the listed derived keys.
 */
export function authoritiesOf(w: { recorded: Readonly<Record<string, Address>>; ledger: Ledger; initialKeys?: readonly Address[]; states?: Readonly<Record<string, number>> }): { authorities: DescriptorAuthority[]; highWater: { rotating: number; emergency: number } } {
  const lc = (a: string) => a.toLowerCase();
  const involved = new Set<string>((w.initialKeys ?? []).map(lc));
  for (const o of w.ledger.ops.values()) { involved.add(lc(o.signer)); involved.add(lc(o.next)); const calls = (o.prepared as { calls?: Array<{ target: Address; data: Hex }> }).calls ?? []; for (const c of calls) for (const a of decodeAddKeys(c.data) ?? []) involved.add(lc(a)); }
  for (const r of w.ledger.reservations.values()) involved.add(lc(r.address));
  const out: DescriptorAuthority[] = []; const used = new Set<string>(); const hw = { rotating: -1, emergency: -1 };
  for (const [path, a] of Object.entries(w.recorded)) {
    const id = pathToId(path); if (!id) continue; const k = lc(a); if (used.has(k)) continue;
    const st = w.states?.[k]; if (!(involved.has(k) || (st !== undefined && st !== 0))) continue;
    if (st === 0 && !(w.initialKeys ?? []).some((x) => lc(x) === k)) continue;
    used.add(k); const role = id.role === Role.emergency ? 'emergency' : 'rotating'; out.push({ address: getAddress(a), kind: 'derived', role, path });
    hw[role] = Math.max(hw[role], id.key);
  }
  for (const r of w.ledger.authorities.values()) { const k = lc(r.address); if (used.has(k)) continue; used.add(k); out.push({ address: getAddress(r.address), kind: 'external', ...(r.label ? { label: r.label } : {}) }); }
  // an initial key with no record at all (for example a counterfactual external emergency address that was never registered) is still listed, as external
  for (const a of w.initialKeys ?? []) { const k = lc(a); if (!used.has(k)) { used.add(k); out.push({ address: getAddress(a), kind: 'external' }); } }
  return { authorities: out, highWater: { rotating: hw.rotating, emergency: hw.emergency } };
}
