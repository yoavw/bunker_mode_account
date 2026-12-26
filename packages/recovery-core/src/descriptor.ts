// Strict parser/validator for `bunker-recovery-descriptor/1` (docs/recovery/FORMATS.md section 2) and an adapter for `bunker-expected-addresses/1`.
// EVERY field of a descriptor is an untrusted claim: it never establishes trust, never selects what is signed, and is never logged or transmitted by this package.
// All size/depth/count/string limits are enforced BEFORE any deep processing. Unknown top-level fields are rejected; `extensions` is ignored entirely.
import { concat, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseAbi, size } from 'viem';
import type { Address, Hex } from 'viem';
import { ParseError } from './errors.ts';
import { checkNodes, decodeInput, prescan } from './jsonlimits.ts';
import type { JsonLimits } from './jsonlimits.ts';
import { hexBytes, quantity, sameAddress, strictAddress, ZERO_ADDRESS } from './hex.ts';
import { KNOWN } from './implementation.ts';
import { ChainReader } from './rpc.ts';
import { decodeAddressWord, encodeFactoryGetAddress, encodeAccountImplementation } from './abi.ts';
import type { Check } from './chainIdentity.ts';

export const DESCRIPTOR_FORMAT = 'bunker-recovery-descriptor/1';
export const DESCRIPTOR_LIMITS = { maxBytes: 256 * 1024, maxDepth: 6, maxAuthorities: 256, maxInitialKeys: 32, maxString: 1024, maxExtensionsBytes: 16 * 1024, maxNodes: 20_000 } as const;
const DESC_JSON: JsonLimits = { maxBytes: DESCRIPTOR_LIMITS.maxBytes, maxDepth: DESCRIPTOR_LIMITS.maxDepth, maxString: DESCRIPTOR_LIMITS.maxString, maxNodes: DESCRIPTOR_LIMITS.maxNodes };
export const BUNKER_PATH_RE = /^m\/44'\/60'\/(\d{1,10})'\/9999'\/(\d{1,10})'\/(\d{1,10})'\/([01])'\/(\d{1,10})'$/;
const MAX_INDEX = 0x7fff_ffff;

export interface AuthorityDerivation { family: number; chainId: number; index: number; role: 0 | 1; key: number }
export type DescriptorAuthority =
  | { address: Address; kind: 'derived'; role: 'emergency' | 'rotating'; path: string; derivation: AuthorityDerivation }
  | { address: Address; kind: 'external'; label?: string };
export interface RecoveryDescriptor {
  format: typeof DESCRIPTOR_FORMAT; createdAt?: string; origin?: { tool: string; version: string; note?: string };
  chain?: { chainId: number; genesisHash?: Hex }; entryPoint?: Address; factory?: Address; account: Address;
  implementation?: { address?: Address; codeHash?: Hex };
  counterfactual?: { salt: Hex; initialKeys: Address[] };
  derivation?: { spec: 2; family: number; index: number };
  authorities?: DescriptorAuthority[];
  hints?: { highWater?: { rotating?: number; emergency?: number }; observedAtBlock?: number; complete?: boolean };
  /** parsed only to prove it is a bounded object; content is never interpreted */
  extensions?: Record<string, unknown>;
}
export type CounterfactualStatus = 'match' | 'unverifiable-no-factory' | 'unverifiable-no-implementation' | 'absent';
export interface ParsedDescriptor { descriptor: RecoveryDescriptor; counterfactual: CounterfactualStatus; computedAccount?: Address }

// ---- counterfactual address (offline) -------------------------------------------------------------------------------------------------
const initializeAbi = parseAbi(['function initialize(address[] initialKeys)']);
/** CREATE2 address of `new ERC1967Proxy{salt}(implementation, initialize(initialKeys))` deployed by `factory` (BunkerAccountFactory.getAddress, recomputed offline from the embedded proxy creation code). */
export function computeCounterfactualAddress(p: { factory: Address; implementation: Address; initialKeys: readonly Address[]; salt: Hex }): Address {
  const initData = encodeFunctionData({ abi: initializeAbi, functionName: 'initialize', args: [[...p.initialKeys]] });
  const initCode = concat([KNOWN.proxy.creationCode, encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }], [p.implementation, initData])]);
  return getAddress(`0x${keccak256(concat(['0xff', p.factory, p.salt, keccak256(initCode)])).slice(26)}`);
}

const obj = (v: unknown, what: string): Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new ParseError('bad-shape', `${what} must be an object`);
  return v as Record<string, unknown>;
};
const only = (o: Record<string, unknown>, allowed: readonly string[], what: string) => { for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new ParseError('unknown-field', `${what}: unknown field "${k.slice(0, 40)}"`); };
const shortString = (v: unknown, what: string, max: number): string => { if (typeof v !== 'string' || v.length > max) throw new ParseError('bad-string', `${what} must be a string of at most ${max} characters`); return v; };
const index31 = (v: unknown, what: string, min = 0): number => { if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > MAX_INDEX) throw new ParseError('bad-number', `${what} must be an integer in [${min}, 2^31)`); return v; };
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

export function parsePath(path: string): AuthorityDerivation | null {
  const m = BUNKER_PATH_RE.exec(path);
  if (!m) return null;
  const [family, chainId, index, role, key] = [m[1], m[2], m[3], m[4], m[5]].map(Number) as [number, number, number, 0 | 1, number];
  if (![family, chainId, index, key].every((n) => Number.isSafeInteger(n) && n <= MAX_INDEX) || chainId < 1) return null;
  return { family, chainId, index, role, key };
}

/** Throws ParseError on any violation (the whole descriptor is refused). */
export function parseDescriptor(input: string | Uint8Array): ParsedDescriptor {
  const text = decodeInput(input, DESCRIPTOR_LIMITS.maxBytes);
  prescan(text, DESC_JSON);
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new ParseError('bad-json', 'the descriptor is not valid JSON'); }
  checkNodes(raw, DESC_JSON);
  const o = obj(raw, 'descriptor');
  only(o, ['format', 'createdAt', 'origin', 'chain', 'entryPoint', 'factory', 'account', 'implementation', 'counterfactual', 'derivation', 'authorities', 'hints', 'extensions'], 'descriptor');
  if (o.format !== DESCRIPTOR_FORMAT) throw new ParseError('bad-format', `format must be "${DESCRIPTOR_FORMAT}"`);
  const d: RecoveryDescriptor = { format: DESCRIPTOR_FORMAT, account: strictAddress(o.account, 'account') };
  if (o.createdAt !== undefined) { const s = shortString(o.createdAt, 'createdAt', 64); if (!ISO.test(s) || Number.isNaN(Date.parse(s))) throw new ParseError('bad-date', 'createdAt is not an ISO-8601 timestamp'); d.createdAt = s; }
  if (o.origin !== undefined) {
    const x = obj(o.origin, 'origin'); only(x, ['tool', 'version', 'note'], 'origin');
    d.origin = { tool: shortString(x.tool, 'origin.tool', 64), version: shortString(x.version, 'origin.version', 32), ...(x.note !== undefined ? { note: shortString(x.note, 'origin.note', 256) } : {}) };
  }
  if (o.chain !== undefined) {
    const x = obj(o.chain, 'chain'); only(x, ['chainId', 'genesisHash'], 'chain');
    if (x.chainId === undefined) throw new ParseError('missing-field', 'chain.chainId is required when chain is present');
    d.chain = { chainId: Number(quantity(x.chainId, 'chain.chainId', BigInt(Number.MAX_SAFE_INTEGER))), ...(x.genesisHash !== undefined ? { genesisHash: hexBytes(x.genesisHash, 'chain.genesisHash', 32, 32).toLowerCase() as Hex } : {}) };
    if (d.chain.chainId < 1 || typeof x.chainId !== 'number') throw new ParseError('bad-number', 'chain.chainId must be a positive integer number');
  }
  if (o.entryPoint !== undefined) d.entryPoint = strictAddress(o.entryPoint, 'entryPoint');
  if (o.factory !== undefined) d.factory = strictAddress(o.factory, 'factory');
  if (o.implementation !== undefined) {
    const x = obj(o.implementation, 'implementation'); only(x, ['address', 'codeHash'], 'implementation');
    d.implementation = { ...(x.address !== undefined ? { address: strictAddress(x.address, 'implementation.address') } : {}), ...(x.codeHash !== undefined ? { codeHash: hexBytes(x.codeHash, 'implementation.codeHash', 32, 32).toLowerCase() as Hex } : {}) };
  }
  if (o.counterfactual !== undefined) {
    const x = obj(o.counterfactual, 'counterfactual'); only(x, ['salt', 'initialKeys'], 'counterfactual');
    if (!Array.isArray(x.initialKeys) || x.initialKeys.length < 1 || x.initialKeys.length > DESCRIPTOR_LIMITS.maxInitialKeys) throw new ParseError('bad-keys', `counterfactual.initialKeys must hold 1 to ${DESCRIPTOR_LIMITS.maxInitialKeys} addresses`);
    const keys = x.initialKeys.map((k, n) => strictAddress(k, `counterfactual.initialKeys[${n}]`));
    if (new Set(keys.map((k) => k.toLowerCase())).size !== keys.length) throw new ParseError('duplicate-key', 'counterfactual.initialKeys contains a duplicate (the factory would revert)');
    if (keys.some((k) => k === ZERO_ADDRESS)) throw new ParseError('zero-key', 'counterfactual.initialKeys contains the zero address');
    d.counterfactual = { salt: hexBytes(x.salt, 'counterfactual.salt', 32, 32).toLowerCase() as Hex, initialKeys: keys };
  }
  if (o.derivation !== undefined) {
    const x = obj(o.derivation, 'derivation'); only(x, ['spec', 'family', 'index'], 'derivation');
    if (x.spec !== 2) throw new ParseError('bad-spec', 'derivation.spec must be 2');
    d.derivation = { spec: 2, family: index31(x.family, 'derivation.family'), index: index31(x.index, 'derivation.index') };
  }
  if (o.authorities !== undefined) {
    if (!Array.isArray(o.authorities) || o.authorities.length > DESCRIPTOR_LIMITS.maxAuthorities) throw new ParseError('bad-authorities', `authorities must be an array of at most ${DESCRIPTOR_LIMITS.maxAuthorities}`);
    const seen = new Set<string>();
    d.authorities = o.authorities.map((a, n): DescriptorAuthority => {
      const x = obj(a, `authorities[${n}]`);
      const address = strictAddress(x.address, `authorities[${n}].address`);
      if (seen.has(address.toLowerCase())) throw new ParseError('duplicate-authority', `authorities[${n}] repeats an address`);
      seen.add(address.toLowerCase());
      if (x.kind === 'external') {
        only(x, ['address', 'kind', 'label'], `authorities[${n}]`);
        return { address, kind: 'external', ...(x.label !== undefined ? { label: shortString(x.label, `authorities[${n}].label`, 64) } : {}) };
      }
      if (x.kind !== 'derived') throw new ParseError('bad-kind', `authorities[${n}].kind must be "derived" or "external"`);
      only(x, ['address', 'kind', 'role', 'path'], `authorities[${n}]`);
      if (x.role !== 'emergency' && x.role !== 'rotating') throw new ParseError('bad-role', `authorities[${n}].role must be "emergency" or "rotating"`);
      const path = shortString(x.path, `authorities[${n}].path`, 128); const der = parsePath(path);
      if (!der) throw new ParseError('bad-path', `authorities[${n}].path is not a fully hardened Bunker path`);
      if (der.role !== (x.role === 'emergency' ? 0 : 1)) throw new ParseError('role-path-mismatch', `authorities[${n}].role disagrees with the role component of its path`);
      return { address, kind: 'derived', role: x.role, path, derivation: der };
    });
  }
  if (o.hints !== undefined) {
    const x = obj(o.hints, 'hints'); only(x, ['highWater', 'observedAtBlock', 'complete'], 'hints');
    d.hints = {};
    if (x.highWater !== undefined) { const h = obj(x.highWater, 'hints.highWater'); only(h, ['rotating', 'emergency'], 'hints.highWater'); d.hints.highWater = { ...(h.rotating !== undefined ? { rotating: index31(h.rotating, 'hints.highWater.rotating') } : {}), ...(h.emergency !== undefined ? { emergency: index31(h.emergency, 'hints.highWater.emergency') } : {}) }; }
    if (x.observedAtBlock !== undefined) { if (typeof x.observedAtBlock !== 'number' || !Number.isSafeInteger(x.observedAtBlock) || x.observedAtBlock < 0) throw new ParseError('bad-number', 'hints.observedAtBlock must be a non-negative integer'); d.hints.observedAtBlock = x.observedAtBlock; }
    if (x.complete !== undefined) { if (typeof x.complete !== 'boolean') throw new ParseError('bad-bool', 'hints.complete must be a boolean'); d.hints.complete = x.complete; }
  }
  if (o.extensions !== undefined) {
    const ext = obj(o.extensions, 'extensions');
    if (JSON.stringify(ext).length > DESCRIPTOR_LIMITS.maxExtensionsBytes) throw new ParseError('extensions-too-large', `extensions exceed ${DESCRIPTOR_LIMITS.maxExtensionsBytes} bytes`);
    // A public descriptor must never carry key material. `extensions` is otherwise opaque and never interpreted, but a key NAME that denotes secret material anywhere inside it
    // (a user pasting the wrong file, or a hostile file) is refused: the content is not trusted to be secret-free merely because our own exporter writes none.
    const SECRET_KEY = /(private.?key|secret|mnemonic|seed|xprv|xpub|chain.?code|keystore|password|passphrase)/i;
    const walk = (v: unknown): void => { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) { if (SECRET_KEY.test(k)) throw new ParseError('secret-material', 'the descriptor contains a field that names secret material: a recovery descriptor must be public information only'); walk(x); } };
    walk(ext);
    d.extensions = ext; // opaque: never interpreted
  }
  // cross-field consistency of derivation metadata (claims must at least agree with each other)
  for (const a of d.authorities ?? []) {
    if (a.kind !== 'derived') continue;
    if (d.chain && a.derivation.chainId !== d.chain.chainId) throw new ParseError('chain-path-mismatch', 'an authority path names a different chain than chain.chainId');
    if (d.derivation && (a.derivation.family !== d.derivation.family || a.derivation.index !== d.derivation.index)) throw new ParseError('derivation-mismatch', 'an authority path disagrees with derivation.family/index');
  }
  // offline counterfactual recomputation
  let counterfactual: CounterfactualStatus = 'absent'; let computedAccount: Address | undefined;
  if (d.counterfactual) {
    if (!d.factory) counterfactual = 'unverifiable-no-factory';
    else if (!d.implementation?.address) counterfactual = 'unverifiable-no-implementation';
    else {
      computedAccount = computeCounterfactualAddress({ factory: d.factory, implementation: d.implementation.address, initialKeys: d.counterfactual.initialKeys, salt: d.counterfactual.salt });
      if (!sameAddress(computedAccount, d.account)) throw new ParseError('counterfactual-mismatch', `the counterfactual data (factory, implementation, initial keys, salt) compute ${computedAccount}, not the descriptor's account ${d.account}: descriptor refused`);
      counterfactual = 'match';
    }
  }
  return { descriptor: d, counterfactual, ...(computedAccount ? { computedAccount } : {}) };
}

/** Online checks of the descriptor's claims at a pinned block. A claim that fails is reported; claims never add trust. */
export async function verifyDescriptorOnChain(reader: ChainReader, d: RecoveryDescriptor, block: bigint): Promise<{ ok: boolean; checks: Check[] }> {
  const checks: Check[] = [];
  const push = (id: string, status: Check['status'], detail: string) => checks.push({ id, status, detail });
  if (d.chain) { try { const id = await reader.chainId(); push('descriptor-chain-id', id === BigInt(d.chain.chainId) ? 'pass' : 'fail', id === BigInt(d.chain.chainId) ? 'chain id matches the descriptor' : `the endpoint is chain ${id}, the descriptor claims ${d.chain.chainId}`); } catch { push('descriptor-chain-id', 'error', 'chain id unreadable'); } }
  if (d.chain?.genesisHash) { try { const g = await reader.getBlock(0n); push('descriptor-genesis', g.hash.toLowerCase() === d.chain.genesisHash ? 'pass' : 'fail', g.hash.toLowerCase() === d.chain.genesisHash ? 'genesis hash matches the descriptor' : `genesis hash ${g.hash} differs from the descriptor's claim`); } catch { push('descriptor-genesis', 'error', 'genesis unreadable'); } }
  if (d.entryPoint) push('descriptor-entrypoint', sameAddress(d.entryPoint, KNOWN.entryPoint) ? 'pass' : 'fail', sameAddress(d.entryPoint, KNOWN.entryPoint) ? 'EntryPoint claim is the canonical v0.9 address' : `the descriptor names EntryPoint ${d.entryPoint}, not the canonical v0.9 address`);
  if (d.factory && d.counterfactual) {
    try {
      const got = decodeAddressWord(await reader.call(d.factory, encodeFactoryGetAddress(d.counterfactual.initialKeys, d.counterfactual.salt), block));
      push('descriptor-counterfactual', got && sameAddress(got, d.account) ? 'pass' : 'fail', got && sameAddress(got, d.account) ? 'factory.getAddress(initialKeys, salt) equals the account' : `factory.getAddress returns ${got ?? 'an invalid value'}, not the account ${d.account}`);
    } catch { push('descriptor-counterfactual', 'error', 'factory.getAddress failed'); }
  }
  if (d.factory && d.implementation?.address) {
    try {
      const got = decodeAddressWord(await reader.call(d.factory, encodeAccountImplementation(), block));
      push('descriptor-implementation', got && sameAddress(got, d.implementation.address) ? 'pass' : 'fail', got && sameAddress(got, d.implementation.address) ? 'ACCOUNT_IMPLEMENTATION equals the claim (a claim only: trust comes from the code hash list)' : `the factory's ACCOUNT_IMPLEMENTATION is ${got ?? 'unreadable'}, not the claimed ${d.implementation.address}`);
    } catch { push('descriptor-implementation', 'error', 'ACCOUNT_IMPLEMENTATION unreadable'); }
  }
  if (d.implementation?.address && d.implementation.codeHash) {
    try { const c = await reader.getCode(d.implementation.address, block); const h = size(c) === 0 ? null : keccak256(c); push('descriptor-code-hash', h && h.toLowerCase() === d.implementation.codeHash ? 'pass' : 'fail', h && h.toLowerCase() === d.implementation.codeHash ? 'the raw code hash claim matches (still not trust)' : 'the raw code hash claim does not match the implementation code'); } catch { push('descriptor-code-hash', 'error', 'implementation code unreadable'); }
  }
  return { ok: !checks.some((c) => c.status === 'fail' || c.status === 'error'), checks };
}

// ---- bunker-expected-addresses/1 (strict re-implementation; oracle: packages/verifier/src/addresslist.ts) ------------------------------------
export const LIST_FORMAT = 'bunker-expected-addresses/1';
export const LIST_SCHEME = "m/44'/60'/family'/9999'/chain'/index'/role'/key'";
export const LIST_LIMITS = { maxBytes: 512 * 1024, maxEntries: 1024 } as const;
export interface ExpectedListEntry { role: 0 | 1; key: number; path: string; address: Address }
export interface ExpectedAddressList { format: typeof LIST_FORMAT; scheme: string; account: Address; chainId: number; family: number; index: number; origin?: { tool?: string; generated?: string; note?: string }; entries: ExpectedListEntry[] }
export function parseExpectedAddresses(input: string | Uint8Array): ExpectedAddressList {
  const text = decodeInput(input, LIST_LIMITS.maxBytes);
  prescan(text, { maxBytes: LIST_LIMITS.maxBytes, maxDepth: 5, maxString: 1024, maxNodes: 20_000 });
  let raw: unknown; try { raw = JSON.parse(text); } catch { throw new ParseError('bad-json', 'not valid JSON'); }
  const o = obj(raw, 'list');
  only(o, ['format', 'scheme', 'account', 'chainId', 'family', 'index', 'origin', 'entries'], 'list');
  if (o.format !== LIST_FORMAT) throw new ParseError('bad-format', `format must be "${LIST_FORMAT}"`);
  if (o.scheme !== LIST_SCHEME) throw new ParseError('bad-scheme', `derivation scheme must be "${LIST_SCHEME}"`);
  const account = strictAddress(o.account, 'account');
  const chainId = index31(o.chainId, 'chainId', 1), family = index31(o.family, 'family'), index = index31(o.index, 'index');
  let origin: ExpectedAddressList['origin'];
  if (o.origin !== undefined) {
    const x = obj(o.origin, 'origin');
    for (const [k, v] of Object.entries(x)) { if (!['tool', 'generated', 'note'].includes(k)) throw new ParseError('unknown-field', `unknown origin field "${k.slice(0, 40)}"`); shortString(v, `origin.${k}`, 500); }
    origin = x as ExpectedAddressList['origin'];
  }
  if (!Array.isArray(o.entries) || o.entries.length < 1 || o.entries.length > LIST_LIMITS.maxEntries) throw new ParseError('bad-entries', `entries must be an array of 1 to ${LIST_LIMITS.maxEntries}`);
  const slots = new Set<string>(), addrs = new Set<string>(); const entries: ExpectedListEntry[] = [];
  o.entries.forEach((e, n) => {
    const x = obj(e, `entry ${n}`); only(x, ['role', 'key', 'path', 'address'], `entry ${n}`);
    if (x.role !== 0 && x.role !== 1) throw new ParseError('bad-role', `entry ${n}: role must be 0 or 1`);
    const key = index31(x.key, `entry ${n}.key`); const address = strictAddress(x.address, `entry ${n}.address`);
    const want = `m/44'/60'/${family}'/9999'/${chainId}'/${index}'/${x.role}'/${key}'`;
    if (x.path !== want) throw new ParseError('path-mismatch', `entry ${n}: path is not ${want}`);
    const slot = `${x.role}/${key}`; if (slots.has(slot)) throw new ParseError('duplicate-slot', `entry ${n}: duplicate role/key`); slots.add(slot);
    if (addrs.has(address)) throw new ParseError('duplicate-address', `entry ${n}: address appears twice`); addrs.add(address);
    entries.push({ role: x.role, key, path: want, address });
  });
  return { format: LIST_FORMAT, scheme: LIST_SCHEME, account, chainId, family, index, ...(origin ? { origin } : {}), entries };
}
/** an expected-address list as descriptor-style derived authority records (claims) */
export const expectedListAuthorities = (l: ExpectedAddressList): DescriptorAuthority[] => l.entries.map((e) => ({ address: e.address, kind: 'derived' as const, role: e.role === 0 ? ('emergency' as const) : ('rotating' as const), path: e.path, derivation: { family: l.family, chainId: l.chainId, index: l.index, role: e.role, key: e.key } }));
