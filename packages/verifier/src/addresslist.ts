// An EXPECTED-ADDRESS LIST: public path/address associations of the bunker derivation namespace, exported by the independent recovery tool (or any tool the
// user trusts) so that an operation's REPLACEMENT address can be compared with something that did not come from the wallet that built the operation.
//
// What a match means, and does not mean: the replacement address equals an entry of the list the user supplied. It does NOT show that the list is authentic or
// was produced independently of the wallet: the `origin` block is a claim by whoever wrote the file, informational only. The user must obtain the list
// independently (for example run `bunker-recover export-addresses` on another machine, with the device, without the wallet's database).
// Public addresses only: no signature, xpub, chain code or key material exists in this format. Self-contained: imports nothing from @bunker/*.
import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';

export const LIST_FORMAT = 'bunker-expected-addresses/1';
export const LIST_SCHEME = "m/44'/60'/family'/9999'/chain'/index'/role'/key'";
export const MAX_LIST_ENTRIES = 1024;

export interface ListEntry { role: 0 | 1; key: number; path: string; address: Address }
export interface ExpectedList {
  format: typeof LIST_FORMAT; scheme: string; account: Address; chainId: number; family: number; index: number;
  /** a claim by the file's author: informational, NOT proof of origin or authenticity */
  origin?: { tool?: string; generated?: string; note?: string };
  entries: ListEntry[];
}
export class ListError extends Error { constructor(m: string) { super(m); this.name = 'ListError'; } }

const TOP = new Set(['format', 'scheme', 'account', 'chainId', 'family', 'index', 'origin', 'entries']);
const ENTRY = new Set(['role', 'key', 'path', 'address']);
const isUint31 = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < 2 ** 31;
const pathOf = (family: number, chainId: number, index: number, role: number, key: number) => `m/44'/60'/${family}'/9999'/${chainId}'/${index}'/${role}'/${key}'`;

/** Strict validation: any malformed or ambiguous content rejects the WHOLE list (a partly trusted list is not offered). */
export function parseExpectedList(input: unknown): ExpectedList {
  let j: unknown = input;
  if (typeof j === 'string') { try { j = JSON.parse(j); } catch { throw new ListError('not valid JSON'); } }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) throw new ListError('not a JSON object');
  const o = j as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!TOP.has(k)) throw new ListError(`unknown field "${k}"`);
  if (o.format !== LIST_FORMAT) throw new ListError(`format must be "${LIST_FORMAT}"`);
  if (o.scheme !== LIST_SCHEME) throw new ListError(`derivation scheme must be "${LIST_SCHEME}"`);
  if (typeof o.account !== 'string' || !isAddress(o.account)) throw new ListError('account is not an address');
  if (!isUint31(o.chainId) || o.chainId < 1) throw new ListError('chainId is not a positive integer');
  if (!isUint31(o.family)) throw new ListError('family is not a valid index'); if (!isUint31(o.index)) throw new ListError('index is not a valid index');
  let origin: ExpectedList['origin'];
  if (o.origin !== undefined) {
    if (typeof o.origin !== 'object' || o.origin === null || Array.isArray(o.origin)) throw new ListError('origin must be an object');
    const orr = o.origin as Record<string, unknown>;
    for (const [k, v] of Object.entries(orr)) { if (!['tool', 'generated', 'note'].includes(k)) throw new ListError(`unknown origin field "${k}"`); if (typeof v !== 'string' || v.length > 500) throw new ListError(`origin.${k} must be a short string`); }
    origin = orr as ExpectedList['origin'];
  }
  if (!Array.isArray(o.entries) || o.entries.length < 1 || o.entries.length > MAX_LIST_ENTRIES) throw new ListError(`entries must be an array of 1 to ${MAX_LIST_ENTRIES}`);
  const slots = new Set<string>(); const addrs = new Map<string, string>(); const entries: ListEntry[] = [];
  o.entries.forEach((e: unknown, n: number) => {
    if (typeof e !== 'object' || e === null || Array.isArray(e)) throw new ListError(`entry ${n} is not an object`);
    const r = e as Record<string, unknown>;
    for (const k of Object.keys(r)) if (!ENTRY.has(k)) throw new ListError(`entry ${n}: unknown field "${k}"`);
    if (r.role !== 0 && r.role !== 1) throw new ListError(`entry ${n}: role must be 0 (emergency) or 1 (normal)`);
    if (!isUint31(r.key)) throw new ListError(`entry ${n}: key is not a valid index`);
    if (typeof r.address !== 'string' || !isAddress(r.address)) throw new ListError(`entry ${n}: address is not an address`);
    const want = pathOf(o.family as number, o.chainId as number, o.index as number, r.role, r.key);
    if (r.path !== want) throw new ListError(`entry ${n}: path ${String(r.path)} is not the fully hardened path of this list's family/chain/index/role/key (${want})`);
    const slot = `${r.role}/${r.key}`; if (slots.has(slot)) throw new ListError(`entry ${n}: role ${r.role} key ${r.key} appears twice (ambiguous)`);
    slots.add(slot);
    const a = getAddress(r.address); const prev = addrs.get(a); if (prev !== undefined) throw new ListError(`entry ${n}: address ${a} appears at two paths (${prev} and ${slot}): ambiguous`);
    addrs.set(a, slot);
    entries.push({ role: r.role, key: r.key, path: r.path, address: a });
  });
  return { format: LIST_FORMAT, scheme: LIST_SCHEME, account: getAddress(o.account), chainId: o.chainId as number, family: o.family as number, index: o.index as number, ...(origin ? { origin } : {}), entries };
}

export type ListMatch =
  | { status: 'match'; entry: ListEntry }
  | { status: 'not_in_list' }
  | { status: 'rejected'; reason: string };

/** Identity binding first (account and chain id of the operation), then the replacement address against the entries. */
export function matchReplacement(list: ExpectedList, ctx: { account: Address; chainId: number; replacement: Address }): ListMatch {
  if (getAddress(ctx.account) !== list.account) return { status: 'rejected', reason: `the list is for account ${list.account}, the operation's sender is ${getAddress(ctx.account)} (wallet identity mismatch)` };
  if (ctx.chainId !== list.chainId) return { status: 'rejected', reason: `the list is for chain ${list.chainId}, the operation is for chain ${ctx.chainId} (wallet identity mismatch)` };
  const a = getAddress(ctx.replacement);
  const hits = list.entries.filter((e) => e.address === a);
  if (hits.length > 1) return { status: 'rejected', reason: `the address matches ${hits.length} entries (ambiguous)` };
  return hits.length === 1 ? { status: 'match', entry: hits[0]! } : { status: 'not_in_list' };
}
