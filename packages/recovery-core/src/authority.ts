// Signer-abstraction TYPES (R0 section 6) for the READ-ONLY milestone: `AccessMethod` has NO `sign`. Also the Bunker derivation path builder (spec v2,
// re-implemented here; oracle: @bunker/core derivation.ts) and bounded range enumeration for derivation scans.
import type { Address } from 'viem';
import { RecoveryError } from './errors.ts';
import { parsePath } from './descriptor.ts';

export const HARDENED = 0x8000_0000;
export const MAX_INDEX = 0x7fff_ffff;
export interface BunkerKeyId { family: number; chainId: number; index: number; role: 0 | 1; key: number }
export interface AuthorityRef { address: Address; label?: string; origin: 'derived' | 'external' | 'unknown'; derivation?: BunkerKeyId }
export type AccessKind = 'ledger' | 'trezor' | 'eip1193' | 'private-key' | 'keystore' | 'mnemonic' | 'offline';
export interface Range { from: number; to: number }
export interface DerivationRange { family: Range; chainId: Range; index: Range; role: readonly (0 | 1)[]; key: Range }
export interface DerivedAddress { id: BunkerKeyId; path: string; address: Address }
export interface AccessMethod {
  kind: AccessKind;
  /** for review screens; never includes secrets */
  describe(): string;
  /** hardware / mnemonic only: ADDRESSES, never keys, seeds or xpubs */
  listAddresses?(range: DerivationRange, opts?: { signal?: AbortSignal }): AsyncIterable<DerivedAddress>;
  /** does this method control the address? (local: derived locally; eip1193: eth_accounts contains it; hardware: derived earlier in this session) */
  holds(address: Address): Promise<boolean>;
}

const comp = (name: string, v: number, min = 0): number => {
  if (!Number.isInteger(v) || v < min || v > MAX_INDEX) throw new RecoveryError('bad-derivation', `${name} must be an integer in [${min}, 2^31)`);
  return v;
};
/** the 8-component fully hardened BIP-32 path of a Bunker key: m/44'/60'/family'/9999'/chainId'/index'/role'/key' */
export function bunkerPath(id: BunkerKeyId): number[] {
  if (id.role !== 0 && id.role !== 1) throw new RecoveryError('bad-derivation', 'role must be 0 or 1');
  return [44, 60, comp('family', id.family), 9999, comp('chainId', id.chainId, 1), comp('index', id.index), id.role, comp('key', id.key)].map((n) => HARDENED + n);
}
export const formatPath = (path: readonly number[]): string => `m/${path.map((p) => (p >= HARDENED ? `${p - HARDENED}'` : String(p))).join('/')}`;
export const bunkerPathString = (id: BunkerKeyId): string => formatPath(bunkerPath(id));
export function parseBunkerPath(path: string): BunkerKeyId | null { return parsePath(path); }
/** Arbitrary user path: `m/a'/b/...` (`'` or `h` for hardened), at most 10 components. Not restricted to the Bunker namespace. */
export function parsePathString(path: string): number[] {
  if (typeof path !== 'string' || path.length > 200 || !/^m(\/\d{1,10}['h]?)+$/.test(path)) throw new RecoveryError('bad-path', 'a derivation path looks like m/44\'/60\'/0\'/0/0');
  const parts = path.slice(2).split('/');
  if (parts.length > 10) throw new RecoveryError('bad-path', 'at most 10 path components');
  return parts.map((p) => { const h = /['h]$/.test(p); const n = Number(p.replace(/['h]$/, '')); if (!Number.isInteger(n) || n > MAX_INDEX) throw new RecoveryError('bad-path', 'path component out of range'); return h ? n + HARDENED : n; });
}
export const DEFAULT_MAX_SCAN = 256, HARD_MAX_SCAN = 4096;
const span = (r: Range, n: string) => { if (!Number.isInteger(r.from) || !Number.isInteger(r.to) || r.from < 0 || r.to < r.from || r.to > MAX_INDEX) throw new RecoveryError('bad-range', `${n} range is invalid`); return r.to - r.from + 1; };
export function rangeSize(r: DerivationRange): number {
  const roles = new Set(r.role); if (roles.size === 0) throw new RecoveryError('bad-range', 'no role selected');
  return span(r.family, 'family') * span(r.chainId, 'chainId') * span(r.index, 'index') * roles.size * span(r.key, 'key');
}
/** Bounded enumeration (order: family, chainId, index, role, key). Throws when the range holds more than `max` (default 256, hard cap 4096) paths. */
export function* enumerateRange(r: DerivationRange, max = DEFAULT_MAX_SCAN): Generator<BunkerKeyId> {
  if (max > HARD_MAX_SCAN) throw new RecoveryError('bad-range', `scan limit cannot exceed ${HARD_MAX_SCAN}`);
  const n = rangeSize(r);
  if (n > max) throw new RecoveryError('range-too-large', `the derivation range holds ${n} paths, more than the limit ${max}`);
  const roles = [...new Set(r.role)].sort();
  for (let f = r.family.from; f <= r.family.to; f++) for (let c = r.chainId.from; c <= r.chainId.to; c++) for (let i = r.index.from; i <= r.index.to; i++) for (const role of roles) for (let k = r.key.from; k <= r.key.to; k++) {
    if (c < 1) throw new RecoveryError('bad-range', 'chainId must be at least 1');
    yield { family: f, chainId: c, index: i, role, key: k };
  }
}
