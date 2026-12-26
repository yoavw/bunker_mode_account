// Path ↔ address associations of the bunker keys, and WHERE each one came from. Public addresses only: nothing here is secret, and nothing here
// authenticates anything. The categories matter because they carry different trust:
//
//   live        derived on the connected device in THIS process. The only source acceptable for a NEW authorisation (the replacement key of an
//               operation, a key added by `keys add`, a recovery replacement): a wrong or tampered address here would authorise someone else's key.
//   recorded    derived live by this wallet at some earlier time and written to the local config. Plain data: anyone who can write the config can
//               change it, and no checksum or hash chain changes that. Good for READ-ONLY use (status, key listing, finding the key that signs: a
//               wrong signing address is caught because the returned signature must recover to it) and never for authorising a new key.
//   journal     the same association, taken from the operation records in the journal (prepared operations name their signer and replacement paths).
//   prederived  addresses derived in advance, in a separate explicit step, for indices that were not in use yet. NOT reserved, NOT authorised, NOT
//               evidence that the key never signed. Used only for read-only association (e.g. recognising a key that was authorised from elsewhere).
//
// A derivation that disagrees with ANY earlier association for the same path is a fail-closed error (different seed, passphrase or device, or a
// damaged/tampered record): AddressMismatch.
import { isAddress, getAddress, type Address } from 'viem';
import { bunkerPathString, parseBunkerPath, type BunkerKeyId } from '@bunker/core';
import type { Ledger } from './exposure.ts';

export type Provenance = 'live' | 'recorded' | 'journal' | 'prederived';
export interface Association { path: string; address: Address; provenance: Provenance }

export class AddressMismatch extends Error {
  constructor(readonly path: string, readonly earlier: Address, readonly live: Address, readonly source: Provenance) {
    super(`the device derived ${live} for ${path}, but the ${({ prederived: 'prepared (pre-derived)', journal: 'journal', recorded: 'locally recorded', live: 'live' } as Record<Provenance, string>)[source]} record says ${earlier}. Refusing: this is a different seed, passphrase or device than the one this wallet was set up with, or the local record is damaged or has been altered. Nothing was changed; run \`bunker keys list --rederive\` to see every difference, and do not authorise anything until it is explained.`);
    this.name = 'AddressMismatch';
  }
}

/** Where prepared addresses live in the config. The identity fields bind them to ONE wallet: they are ignored (and reported) if any differs. */
export interface PrederivedStore {
  scheme: string;
  account: Address; chainId: number; family: number; index: number;
  entries: Record<string, { address: Address; at: number; device?: string }>;
}
export const DERIVATION_SCHEME = "m/44'/60'/family'/9999'/chain'/index'/role'/key'";

export interface WalletIdentity { account: Address; chainId: number; family: number; index: number }

/** The prepared addresses that belong to this wallet. Anything bound to another account/chain/family/index, malformed, or outside this wallet's namespace is dropped and counted. */
export function validPrederived(store: PrederivedStore | undefined, who: WalletIdentity): { entries: Record<string, Address>; dropped: number; reason?: string } {
  if (!store) return { entries: {}, dropped: 0 };
  const bound = store.scheme === DERIVATION_SCHEME && store.account?.toLowerCase() === who.account.toLowerCase() && store.chainId === who.chainId && store.family === who.family && store.index === who.index;
  if (!bound) return { entries: {}, dropped: Object.keys(store.entries ?? {}).length, reason: 'the prepared addresses are bound to a different wallet identity (account, chain, family, index or scheme) and are ignored' };
  const entries: Record<string, Address> = {}; let dropped = 0;
  for (const [path, e] of Object.entries(store.entries ?? {})) {
    const id = pathToId(path);
    if (!id || id.family !== who.family || id.chainId !== who.chainId || id.index !== who.index || !e || typeof e.address !== 'string' || !isAddress(e.address) || bunkerPathString(id) !== path) { dropped++; continue; }
    entries[path] = getAddress(e.address);
  }
  return { entries, dropped };
}
export function pathToId(path: string): BunkerKeyId | null {
  const m = path.match(/^m((?:\/\d+')+)$/); if (!m) return null;
  const comps = m[1]!.slice(1).split('/').map((c) => Number(c.slice(0, -1)) + 0x8000_0000);
  return parseBunkerPath(comps);
}

/** Associations the journal already holds: every prepared operation names its signer and replacement with their key ids. */
export function journalAssociations(l: Ledger): Record<string, Address> {
  const out: Record<string, Address> = {};
  for (const o of l.ops.values()) {
    const p = o.prepared as { signerId?: BunkerKeyId; nextId?: BunkerKeyId };
    for (const [id, a] of [[p.signerId, o.signer], [p.nextId, o.next]] as const) {
      if (!id || !a) continue;
      try { out[bunkerPathString(id)] ??= a; } catch { /* malformed record: ignore */ }
    }
  }
  return out;
}

export class AddressBook {
  private readonly liveMap = new Map<string, Address>();
  constructor(private readonly src: { recorded: Record<string, Address>; journal?: Record<string, Address>; prederived?: Record<string, Address>; /** authorities with NO derivation path (lower-case address → label): external, recovery keys, discovered */ external?: Record<string, string | undefined> }) {}
  /** is this address a known external (path-less) authority? (labelling only; never `controlled`) */
  externalOf(a: Address): { label?: string } | undefined { const e = this.src.external; if (!e || !Object.prototype.hasOwnProperty.call(e, a.toLowerCase())) return undefined; return { label: e[a.toLowerCase()] }; }
  externals(): Record<string, string | undefined> { return { ...this.src.external }; }

  private earlier(path: string): { address: Address; source: Provenance } | undefined {
    const r = this.src.recorded[path]; if (r) return { address: r, source: 'recorded' };
    const j = this.src.journal?.[path]; if (j) return { address: j, source: 'journal' };
    const p = this.src.prederived?.[path]; if (p) return { address: p, source: 'prederived' };
    return undefined;
  }
  /** What is known about a path WITHOUT touching a device, and where it came from. */
  lookup(id: BunkerKeyId): Association | undefined {
    const path = bunkerPathString(id);
    const l = this.liveMap.get(path); if (l) return { path, address: l, provenance: 'live' };
    const e = this.earlier(path); return e ? { path, address: e.address, provenance: e.source } : undefined;
  }
  /**
   * Derive on the device, once per path per process. A second request for the same path in this process returns the first live result (no second
   * device prompt). A result that disagrees with ANY earlier association throws AddressMismatch before anything is recorded.
   */
  async derive(id: BunkerKeyId, device: (id: BunkerKeyId) => Promise<Address>, opts: { record?: boolean } = {}): Promise<Address> {
    const path = bunkerPathString(id);
    const have = this.liveMap.get(path); if (have) return have;
    const a = getAddress(await device(id));
    for (const src of ['recorded', 'journal', 'prederived'] as const) {
      const e = src === 'recorded' ? this.src.recorded[path] : src === 'journal' ? this.src.journal?.[path] : this.src.prederived?.[path];
      if (e && e.toLowerCase() !== a.toLowerCase()) throw new AddressMismatch(path, e, a, src);
    }
    this.liveMap.set(path, a);
    if (opts.record !== false) this.src.recorded[path] = a; // a live derivation becomes a recorded association (the caller persists the config); advance preparation records elsewhere
    return a;
  }
  /** Addresses derived on the device in this process: the only ones that count as "controlled by this wallet, verified now". */
  liveAddresses(): Address[] { return [...this.liveMap.values()]; }
  /** Known associations INCLUDING prepared ones, for labelling only (never for `controlled`). */
  all(): Record<string, Address> { return { ...this.src.prederived, ...this.known() }; }
  /** Every association that was derived by this wallet at some time (live or recorded), for labelling; prepared addresses are separate. */
  known(): Record<string, Address> { return { ...this.src.journal, ...this.src.recorded, ...Object.fromEntries(this.liveMap) }; }
  /** For labelling an address that appears in a call or key list. */
  ofAddress(a: Address): Association | undefined {
    const x = a.toLowerCase();
    for (const [path, v] of this.liveMap) if (v.toLowerCase() === x) return { path, address: v, provenance: 'live' };
    for (const [path, v] of Object.entries(this.src.recorded)) if (v.toLowerCase() === x) return { path, address: v, provenance: 'recorded' };
    for (const [path, v] of Object.entries(this.src.journal ?? {})) if (v.toLowerCase() === x) return { path, address: v, provenance: 'journal' };
    for (const [path, v] of Object.entries(this.src.prederived ?? {})) if (v.toLowerCase() === x) return { path, address: v, provenance: 'prederived' };
    return undefined;
  }
}
