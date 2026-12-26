// Implementation identity and trust (decision D3 / D12). The ERC-1967 implementation of an account is read from the standard storage slot at a PINNED block
// (never through a function the proxy exposes), its runtime code is fetched, the immutable regions are zeroed and the keccak256 of the result is looked up in
//   (a) the built-in list generated from the reviewed build (src/known-implementations.json, scripts/gen-implementation-hashes.mjs), and
//   (b) an explicit advanced trust list the user imported (`bunker-implementation-trust/1`).
// The zeroed immutables are then checked SEPARATELY: the EntryPoint immutable must equal the expected EntryPoint v0.9, the `self` immutable must equal the
// implementation's own address. A descriptor never adds trust and an address alone is never identity. This classifies the CURRENT implementation only;
// it says nothing about the account's implementation history (see discovery.ts).
import { keccak256, size, slice, getAddress } from 'viem';
import type { Address, Hex } from 'viem';
import known from './known-implementations.json' with { type: 'json' };
import { ParseError, RecoveryError } from './errors.ts';
import { hexBytes, sameAddress, strictAddress } from './hex.ts';
import { ChainReader, RpcError } from './rpc.ts';

/** bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1) */
export const ERC1967_IMPLEMENTATION_SLOT: Hex = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
export type ImmutableKind = 'entryPoint' | 'self' | 'implementation';
export interface ImmutableRegion { kind: ImmutableKind; start: number; length: number }
export interface KnownCode { name: string; codeLength: number; codeHashMasked: Hex; immutables: ImmutableRegion[] }
export const KNOWN = known as unknown as {
  format: string; entryPoint: Address; entryPointCanonical: { codeHash: Hex; codeLength: number; source: string };
  account: KnownCode; factory: KnownCode; proxy: KnownCode & { codeHash: Hex; creationCode: Hex };
};

export function checkRegions(regions: readonly ImmutableRegion[], codeLength: number): void {
  let end = -1;
  for (const r of [...regions].sort((a, b) => a.start - b.start)) {
    if (!Number.isInteger(r.start) || !Number.isInteger(r.length) || r.start < 0 || r.length !== 32 || r.start + r.length > codeLength) throw new RecoveryError('bad-region', 'immutable region outside the code');
    if (r.start < end) throw new RecoveryError('bad-region', 'overlapping immutable regions');
    end = r.start + r.length;
  }
}
/** the code with every immutable region zeroed */
export function maskCode(code: Hex, regions: readonly ImmutableRegion[]): Hex {
  const len = size(code);
  checkRegions(regions, len);
  let out = code.slice(2);
  for (const r of regions) out = out.slice(0, r.start * 2) + '0'.repeat(r.length * 2) + out.slice((r.start + r.length) * 2);
  return `0x${out}` as Hex;
}
export const maskedCodeHash = (code: Hex, regions: readonly ImmutableRegion[]): Hex => keccak256(maskCode(code, regions));
/** the value stored in a 32-byte immutable region as an address (null when the upper 12 bytes are not zero) */
export function regionAddress(code: Hex, r: ImmutableRegion): Address | null {
  const w = slice(code, r.start, r.start + r.length);
  return /^0x0{24}[0-9a-f]{40}$/i.test(w) ? getAddress(`0x${w.slice(26)}`) : null;
}

// ---- trust list -------------------------------------------------------------------------------------------------------------------
export const TRUST_FORMAT = 'bunker-implementation-trust/1';
export const TRUST_LIMITS = { maxChars: 64 * 1024, maxEntries: 32, maxNote: 256, maxRegions: 16 } as const;
export interface TrustEntry { codeHashMasked: Hex; entryPoint: Address; note: string; codeLength: number; immutables: ImmutableRegion[]; source: 'built-in' | 'imported' }
export const builtInTrust = (): TrustEntry[] => [{
  codeHashMasked: KNOWN.account.codeHashMasked, entryPoint: KNOWN.entryPoint, note: `built-in: ${KNOWN.account.name}, hash generated from the reviewed build`,
  codeLength: KNOWN.account.codeLength, immutables: KNOWN.account.immutables, source: 'built-in',
}];
/**
 * Strict parser of the advanced explicit trust-list import: `{ format: "bunker-implementation-trust/1", entries: [{ codeHashMasked, entryPoint, note, codeLength?, immutables? }] }`.
 * `immutables`/`codeLength` default to the layout of the built-in account build (an imported hash for a different layout must state its regions).
 * Importing a list is an explicit decision of the user: nothing else can add an entry.
 */
export function parseTrustList(input: unknown): TrustEntry[] {
  let j = input;
  if (typeof j === 'string') {
    if (j.length > TRUST_LIMITS.maxChars) throw new ParseError('too-large', 'trust list is too large');
    try { j = JSON.parse(j); } catch { throw new ParseError('bad-json', 'trust list is not valid JSON'); }
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) throw new ParseError('bad-shape', 'trust list must be an object');
  const o = j as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== 'format' && k !== 'entries') throw new ParseError('unknown-field', `unknown field "${k.slice(0, 40)}"`);
  if (o.format !== TRUST_FORMAT) throw new ParseError('bad-format', `format must be "${TRUST_FORMAT}"`);
  if (!Array.isArray(o.entries) || o.entries.length < 1 || o.entries.length > TRUST_LIMITS.maxEntries) throw new ParseError('bad-entries', `entries must be an array of 1 to ${TRUST_LIMITS.maxEntries}`);
  const seen = new Set<string>();
  return o.entries.map((e: unknown, n): TrustEntry => {
    if (typeof e !== 'object' || e === null || Array.isArray(e)) throw new ParseError('bad-entry', `entry ${n} is not an object`);
    const r = e as Record<string, unknown>;
    for (const k of Object.keys(r)) if (!['codeHashMasked', 'entryPoint', 'note', 'codeLength', 'immutables'].includes(k)) throw new ParseError('unknown-field', `entry ${n}: unknown field "${k.slice(0, 40)}"`);
    const codeHashMasked = hexBytes(r.codeHashMasked, `entry ${n}.codeHashMasked`, 32, 32).toLowerCase() as Hex;
    const entryPoint = strictAddress(r.entryPoint, `entry ${n}.entryPoint`);
    if (typeof r.note !== 'string' || r.note.length > TRUST_LIMITS.maxNote) throw new ParseError('bad-note', `entry ${n}: note must be a string of at most ${TRUST_LIMITS.maxNote} characters`);
    let immutables: ImmutableRegion[] = KNOWN.account.immutables; let codeLength = KNOWN.account.codeLength;
    if (r.immutables !== undefined) {
      if (!Array.isArray(r.immutables) || r.immutables.length > TRUST_LIMITS.maxRegions) throw new ParseError('bad-regions', `entry ${n}: immutables must be an array of at most ${TRUST_LIMITS.maxRegions}`);
      immutables = r.immutables.map((x: unknown, k): ImmutableRegion => {
        const xr = x as Record<string, unknown>;
        if (typeof x !== 'object' || x === null || Object.keys(xr).some((kk) => !['kind', 'start', 'length'].includes(kk))) throw new ParseError('bad-region', `entry ${n} region ${k} is malformed`);
        if ((xr.kind !== 'entryPoint' && xr.kind !== 'self') || !Number.isInteger(xr.start) || (xr.start as number) < 0 || (xr.start as number) > 1 << 20 || xr.length !== 32) throw new ParseError('bad-region', `entry ${n} region ${k} is malformed`);
        return { kind: xr.kind, start: xr.start as number, length: 32 };
      });
      if (r.codeLength === undefined) throw new ParseError('bad-entry', `entry ${n}: codeLength is required together with immutables`);
    }
    if (r.codeLength !== undefined) { if (!Number.isInteger(r.codeLength) || (r.codeLength as number) < 100 || (r.codeLength as number) > 24_576) throw new ParseError('bad-entry', `entry ${n}: codeLength out of range`); codeLength = r.codeLength as number; }
    try { checkRegions(immutables, codeLength); } catch { throw new ParseError('bad-region', `entry ${n}: immutable regions do not fit the code length`); }
    const key = `${codeHashMasked}/${entryPoint.toLowerCase()}`;
    if (seen.has(key)) throw new ParseError('duplicate', `entry ${n} duplicates an earlier entry`);
    seen.add(key);
    return { codeHashMasked, entryPoint, note: r.note, codeLength, immutables, source: 'imported' };
  });
}

// ---- classification -----------------------------------------------------------------------------------------------------------------
export type ImplementationClass = 'trusted-current' | 'untrusted' | 'not-a-proxy' | 'unreadable';
export interface CodeEvaluation {
  matched: { source: 'built-in' | 'imported'; note: string } | null;
  codeLength: number; codeHashRaw: Hex; codeHashMasked: Hex | null;
  entryPointImmutable: Address | null; entryPointMatches: boolean; selfImmutableMatches: boolean; reasons: string[];
}
/** Pure evaluation of an implementation's runtime code against trust entries. */
export function evaluateImplementationCode(code: Hex, implementation: Address, expectedEntryPoint: Address, entries: readonly TrustEntry[]): CodeEvaluation {
  const reasons: string[] = [];
  const codeHashRaw = keccak256(code), len = size(code);
  let codeHashMasked: Hex | null = null; let hit: TrustEntry | null = null;
  let entryPointImmutable: Address | null = null; let entryPointMatches = false; let selfImmutableMatches = false;
  for (const e of entries) {
    if (e.codeLength !== len) continue;
    let h: Hex; try { h = maskedCodeHash(code, e.immutables); } catch { continue; }
    if (h.toLowerCase() !== e.codeHashMasked.toLowerCase()) continue;
    // a hash match: now the immutables
    const eps = e.immutables.filter((r) => r.kind === 'entryPoint'), selfs = e.immutables.filter((r) => r.kind === 'self');
    const epVals = eps.map((r) => regionAddress(code, r)), selfVals = selfs.map((r) => regionAddress(code, r));
    const epOk = eps.length > 0 && epVals.every((v) => v !== null && sameAddress(v, expectedEntryPoint)) && sameAddress(e.entryPoint, expectedEntryPoint);
    const selfOk = selfs.length === 0 || selfVals.every((v) => v !== null && sameAddress(v, implementation));
    if (!hit || (epOk && selfOk)) { hit = e; codeHashMasked = h; entryPointImmutable = epVals[0] ?? null; entryPointMatches = epOk; selfImmutableMatches = selfOk; }
    if (epOk && selfOk) break;
  }
  if (!hit) reasons.push(`the masked runtime code hash of ${implementation} is not in the built-in list or in an imported trust list`);
  else {
    if (!entryPointMatches) reasons.push(`the EntryPoint immutable (${entryPointImmutable ?? 'dirty value'}) is not the expected EntryPoint ${expectedEntryPoint}, or the trust entry names another EntryPoint`);
    if (!selfImmutableMatches) reasons.push('the self-address immutable does not equal the implementation address');
  }
  return { matched: hit ? { source: hit.source, note: hit.note } : null, codeLength: len, codeHashRaw, codeHashMasked, entryPointImmutable, entryPointMatches, selfImmutableMatches, reasons };
}

export interface ImplementationReport {
  classification: ImplementationClass; block: bigint; account: Address; accountHasCode: boolean;
  implementation: Address | null; slotValue: Hex | null;
  /** the account's own runtime code equals the known OpenZeppelin ERC1967Proxy runtime */
  proxyCodeMatches: boolean | null;
  evaluation: CodeEvaluation | null; reasons: string[];
}
export interface ClassifyOptions { expectedEntryPoint?: Address; imported?: readonly TrustEntry[]; builtIn?: readonly TrustEntry[] }

/** Reads the ERC-1967 slot of `account` at `block` (a number: pinned), fetches the implementation code and classifies it. Never throws on RPC errors (-> 'unreadable'). */
export async function classifyImplementation(reader: ChainReader, account: Address, block: bigint, opts: ClassifyOptions = {}): Promise<ImplementationReport> {
  const expectedEntryPoint = opts.expectedEntryPoint ?? KNOWN.entryPoint;
  const entries = [...(opts.builtIn ?? builtInTrust()), ...(opts.imported ?? [])];
  const base = { block, account, accountHasCode: false, implementation: null, slotValue: null, proxyCodeMatches: null, evaluation: null };
  let accountCode: Hex, slot: Hex;
  try {
    accountCode = await reader.getCode(account, block);
    slot = await reader.getStorageAt(account, ERC1967_IMPLEMENTATION_SLOT, block);
  } catch (e) { return { ...base, classification: 'unreadable', reasons: [`reading the account failed: ${e instanceof RpcError ? e.message : 'error'}`] }; }
  if (accountCode === '0x') return { ...base, classification: 'not-a-proxy', reasons: ['the account has no code at the pinned block (not deployed yet, or the wrong address/chain)'] };
  const proxyCodeMatches = keccak256(accountCode).toLowerCase() === KNOWN.proxy.codeHash.toLowerCase();
  const withCode = { ...base, accountHasCode: true, slotValue: slot, proxyCodeMatches };
  if (/^0x0*$/.test(slot)) return { ...withCode, classification: 'not-a-proxy', reasons: ['the ERC-1967 implementation slot is empty'] };
  if (!/^0x0{24}[0-9a-f]{40}$/i.test(slot)) return { ...withCode, classification: 'not-a-proxy', reasons: ['the ERC-1967 implementation slot does not hold a clean address'] };
  const implementation = getAddress(`0x${slot.slice(26)}`);
  let code: Hex;
  try { code = await reader.getCode(implementation, block); } catch (e) { return { ...withCode, implementation, classification: 'unreadable', reasons: [`reading the implementation code failed: ${e instanceof RpcError ? e.message : 'error'}`] }; }
  if (code === '0x') return { ...withCode, implementation, classification: 'untrusted', reasons: [`the implementation ${implementation} has no code`] };
  const evaluation = evaluateImplementationCode(code, implementation, expectedEntryPoint, entries);
  const reasons = [...evaluation.reasons];
  if (!proxyCodeMatches) reasons.push('the account runtime code is not the known OpenZeppelin ERC1967Proxy: the implementation slot may not govern its behaviour');
  const trusted = evaluation.matched !== null && evaluation.entryPointMatches && evaluation.selfImmutableMatches && proxyCodeMatches;
  return { ...withCode, implementation, evaluation, classification: trusted ? 'trusted-current' : 'untrusted', reasons };
}
