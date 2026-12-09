// Key derivation namespace for Bunker Mode (decision D1, approved 2026-12-06 after both devices signed on a fully hardened
// 7-component path; revised 2026-12-07 (version 2) to sit inside a key family; spec: docs/KEY_DERIVATION.md):
//
//     m / 44' / 60' / family' / 9999' / chainId' / index' / role' / key'
//
// `family` is an off-chain grouping of related credentials derived from one seed (default 0); `9999'` is the PROPOSED, not
// registered, scheme identifier of bunker mode inside a family; `index` is the bunker account index within (family, chain).

// Every component is hardened so that a retired key (whose public key a quantum adversary may later recover)
// reveals nothing about its parents or siblings, even if an ancestor xpub were ever exposed. No Strict-compatible
// weaker profile exists on purpose. chainId must fit one hardened index (< 2^31): larger chain ids are REJECTED
// (explicit error), never split or truncated. Role 0 = emergency sequence, 1 = rotating sequence; the contract
// does not know roles (D3), it is a derivation/usage convention only.
/** Version of this derivation specification. Any change to the path shape, role meaning or index limits MUST bump it
 *  and be recorded in docs/KEY_DERIVATION.md; nothing in the path itself encodes the version (the shape is fixed). */
export const DERIVATION_SPEC_VERSION = 2;
export const HARDENED = 0x8000_0000;
export const MAX_INDEX = 0x7fff_ffff;
export const PURPOSE = 44;
export const COIN_TYPE_ETH = 60;
/** Proposed (not registered) scheme identifier inside a key family. The hardware-diagnostics namespace uses 8888 so it can never collide with this. */
export const BUNKER_SLOT = 9999;
export const DEFAULT_FAMILY = 0;

export const Role = { emergency: 0, rotating: 1 } as const;
export type RoleValue = (typeof Role)[keyof typeof Role];

export interface BunkerKeyId {
  /** key family (off-chain grouping, default 0); never on-chain state */
  family?: number;
  chainId: number | bigint;
  /** bunker account index within (family, chain) */
  index: number;
  role: RoleValue;
  key: number;
}

export class DerivationError extends Error {
  constructor(message: string) { super(message); this.name = 'DerivationError'; }
}

function checked(name: string, v: number | bigint, min: number): number {
  if (typeof v === 'number' && !Number.isInteger(v)) throw new DerivationError(`${name} must be an integer`);
  const n = typeof v === 'bigint' ? v : BigInt(v);
  if (n < BigInt(min)) throw new DerivationError(`${name} must be >= ${min}`);
  if (n > BigInt(MAX_INDEX)) {
    throw new DerivationError(`${name} ${n} does not fit a hardened BIP-32 index (< 2^31)${name === 'chainId' ? '; chain ids >= 2^31 are not supported (decision D1)' : ''}`);
  }
  return Number(n);
}

/** The full BIP-32 path (array of uint32, hardened bit set) for a bunker key. */
export function bunkerPath(id: BunkerKeyId): number[] {
  if (id.role !== Role.emergency && id.role !== Role.rotating) throw new DerivationError('role must be 0 (emergency) or 1 (rotating)');
  return [
    HARDENED + PURPOSE, HARDENED + COIN_TYPE_ETH,
    HARDENED + checked('family', id.family ?? DEFAULT_FAMILY, 0),
    HARDENED + BUNKER_SLOT,
    HARDENED + checked('chainId', id.chainId, 1),
    HARDENED + checked('index', id.index, 0),
    HARDENED + id.role,
    HARDENED + checked('key', id.key, 0),
  ];
}

export function formatPath(path: readonly number[]): string {
  return 'm/' + path.map((p) => (p >= HARDENED ? `${p - HARDENED}'` : String(p))).join('/');
}

export function bunkerPathString(id: BunkerKeyId): string { return formatPath(bunkerPath(id)); }

/** Inverse of bunkerPath; returns null for any path that is not exactly in the bunker namespace. */
export function parseBunkerPath(path: readonly number[]): BunkerKeyId | null {
  if (path.length !== 8) return null;
  if (!path.every((p) => Number.isInteger(p) && p >= HARDENED && p <= 0xffff_ffff)) return null; // fully hardened only
  const [p, c, family, s, chain, index, role, key] = path.map((x) => x - HARDENED) as [number, number, number, number, number, number, number, number];
  if (p !== PURPOSE || c !== COIN_TYPE_ETH || s !== BUNKER_SLOT || chain < 1) return null;
  if (role !== Role.emergency && role !== Role.rotating) return null;
  return { family, chainId: chain, index, role: role as RoleValue, key };
}

/** True if `path` could be mistaken for (or collide with) an ordinary wallet path: guard for UIs that accept custom paths. */
export function isOrdinaryWalletPath(path: readonly number[]): boolean {
  return path.length >= 2 && path[0] === HARDENED + PURPOSE && path[1] === HARDENED + COIN_TYPE_ETH && parseBunkerPath(path) === null;
}

/**
 * Wallet convention (NOT a protocol rule, nothing on-chain depends on it): the factory salt of the default account of a (family, bunker-account index).
 * With the initial key order [rotating key 0, emergency key 0] it makes the account address recomputable from the seed, the factory and the
 * implementation alone, which the recovery tool relies on when the wallet database is gone.
 */
export function accountSaltPreimage(family: number, index: number): string {
  if (!Number.isInteger(family) || family < 0 || family > MAX_INDEX) throw new DerivationError(`family out of range: ${family}`);
  if (!Number.isInteger(index) || index < 0 || index > MAX_INDEX) throw new DerivationError(`index out of range: ${index}`);
  return `bunker-mode/account/v1/family=${family}/index=${index}`;
}
